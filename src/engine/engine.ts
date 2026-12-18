import { accessSync, constants, lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { type Backend, discoverBackend, RUNTIME } from "./backend.ts";
import { failure, helperProgram } from "./helper.ts";
import {
	type Edit,
	type ExecutionOptions,
	type ExecutionResult,
	type Failure,
	type Limitation,
	type Operation,
	type Preparation,
	Refusal,
} from "./operations.ts";
import {
	applyGrant,
	checkAbsolute,
	compilePolicy,
	type EffectivePolicy,
	type Grant,
	hasGrant,
	matchesFileGrant,
	modeAt,
	NO_GRANTS,
	type Policy,
	validateGrant,
} from "./policy.ts";
import { run, RunStopped } from "./run.ts";

export interface Engine {
	prepare(policy: Policy, operation: Operation, requested: Grant): Promise<Preparation>;
	execute(policy: Policy, operation: Operation, grant: Grant, options?: ExecutionOptions): Promise<ExecutionResult>;
}

function diagnostic(error: unknown, code: Failure["code"], path?: string): Failure {
	if (error instanceof Refusal) return error.reason;
	if (error instanceof RunStopped) return { code: error.why, message: error.message };
	const message = error instanceof Error ? error.message : String(error);
	const reason: Failure = { code, message };
	if (path !== undefined) reason.path = path;
	if (error instanceof Error && "code" in error && typeof error.code === "string") {
		reason.causeCode = error.code;
		switch (error.code) {
			case "ENOENT":
				reason.code = "missing_path";
				break;
			case "edit_ambiguous":
			case "edit_not_found":
			case "invalid_edit":
				reason.code = error.code;
				break;
		}
	}
	return reason;
}

function checkPath(path: string, directory = false): void {
	checkAbsolute(path);
	try {
		if (realpathSync.native(path) !== path) {
			throw new Refusal({ code: "redirected_path", path, message: `Path ${path} must have links resolved.` });
		}
		if (directory && !statSync(path).isDirectory())
			throw new Refusal({ code: "invalid_operation", path, message: `${path} is not a directory.` });
	} catch (error) {
		throw new Refusal(diagnostic(error, "filesystem", path));
	}
}

function fileTarget(operation: Exclude<Operation, { kind: "run" }>, requested: Grant): string {
	const { path, kind } = operation;
	checkAbsolute(path);
	if (!matchesFileGrant(requested, kind, path)) {
		throw new Refusal({
			code: "invalid_grant",
			path,
			message: `${path} needs more access than was approved. Require an exact file grant.`,
		});
	}
	switch (kind) {
		case "write":
			if ("exclusive" in operation || !(operation.content instanceof Uint8Array)) {
				throw new Refusal({
					code: "invalid_operation",
					path,
					message: "A write requires bytes and does not support exclusive creation.",
				});
			}
			if (!lstatSync(path, { throwIfNoEntry: false })) {
				checkPath(dirname(path), true);
				return dirname(path);
			}
			break;
		case "edit":
			if (
				!Array.isArray(operation.edits) ||
				!operation.edits.length ||
				operation.edits.some(
					(edit: Edit) => !edit || typeof edit.oldText !== "string" || typeof edit.newText !== "string",
				)
			) {
				throw new Refusal({
					code: "invalid_edit",
					path,
					message: "Expected at least one edit with oldText and newText.",
				});
			}
			break;
		case "read":
			break;
		default:
			throw new Refusal({ code: "invalid_operation", message: "Unknown file operation." });
	}
	checkPath(path);
	return path;
}

function checkProgram(program: string, policy: EffectivePolicy): void {
	try {
		const path = realpathSync.native(program);
		if (modeAt(policy.permissions, path) === "deny") throw new Error(`The sandbox hides ${path}.`);
		if (!statSync(path).isFile()) throw new Error(`${path} is not a program file.`);
		accessSync(path, constants.X_OK);
	} catch (error) {
		throw new Refusal(diagnostic(error, "unavailable_runtime", program));
	}
}

function checkArgv(argv: readonly string[]): void {
	if (
		!Array.isArray(argv) ||
		typeof argv[0] !== "string" ||
		!argv[0] ||
		argv[0].startsWith("-") ||
		argv.some((arg) => typeof arg !== "string" || arg.includes("\0"))
	) {
		throw new Refusal({ code: "invalid_operation", message: "A program requires a nonempty argv of strings." });
	}
}

function plan(backend: Backend, policy: Policy, operation: Operation, requested: Grant) {
	const base = compilePolicy(policy);
	for (const { path } of base.permissions) checkPath(path);
	validateGrant(requested);

	let argv: string[];
	let grant: Grant;
	if (operation.kind === "run") {
		checkArgv(operation.argv);
		checkPath(operation.cwd, true);
		for (const path of [...requested.read, ...requested.write]) checkPath(path);
		argv = [...operation.argv];
		grant = requested;
	} else {
		const target = fileTarget(operation, requested);
		checkProgram(RUNTIME, base);
		argv = helperProgram(operation.kind, operation.path);
		grant = { ...NO_GRANTS, [operation.kind === "read" ? "read" : "write"]: [target] };
	}

	const { effective, additional } = applyGrant(policy, base, grant);
	if (hasGrant(additional)) backend.launch(argv, base);
	const launch = backend.launch(argv, effective);
	for (const path of grant.write) {
		if (path === RUNTIME || path === launch.file) {
			throw new Refusal({ code: "locked", path, message: `${path} is a locked executable.` });
		}
	}
	if (operation.kind === "run") {
		if (modeAt(effective.permissions, operation.cwd) === "deny") {
			throw new Refusal({
				code: "invalid_operation",
				path: operation.cwd,
				message: `The sandbox hides working directory ${operation.cwd}.`,
			});
		}
		if (operation.argv[0].includes("/")) checkProgram(resolve(operation.cwd, operation.argv[0]), effective);
	} else if (additional.write.length > 0) {
		additional.write = [operation.path];
	}
	return { launch, additional };
}

export async function createEngine(): Promise<Engine> {
	const backend = discoverBackend();
	const limitations: readonly Limitation[] = Object.freeze(
		backend.proc === "inherited" || process.platform === "darwin" ? (["host_process_visibility"] as const) : [],
	);
	return {
		async prepare(policy, operation, requested) {
			try {
				const { additional } = plan(backend, policy, operation, requested);
				return hasGrant(additional)
					? { is: "needs-access", grant: additional, limitations }
					: { is: "ready", limitations };
			} catch (error) {
				return { is: "refused", reason: diagnostic(error, "unsupported_policy") };
			}
		},
		async execute(policy, operation, grant, options = {}) {
			let launch;
			try {
				const prepared = plan(backend, policy, operation, grant);
				if (operation.kind !== "run" && hasGrant(prepared.additional) && !hasGrant(grant)) {
					return {
						is: "refused",
						reason: {
							code: "invalid_grant",
							path: operation.path,
							message: `${operation.path} needs more access than was approved.`,
						},
					};
				}
				launch = prepared.launch;
			} catch (error) {
				return { is: "refused", reason: diagnostic(error, "unsupported_policy") };
			}

			const stdout: Buffer[] = [];
			const stderr: Buffer[] = [];
			try {
				const stdin =
					operation.kind === "write"
						? operation.content
						: operation.kind === "edit"
							? Buffer.from(JSON.stringify(operation.edits))
							: undefined;
				const { exitCode } = await run(launch, {
					cwd: operation.kind === "run" ? operation.cwd : "/",
					env: operation.kind === "run" ? options.env : { BUN_BE_BUN: "1" },
					stdin,
					timeout: options.timeout,
					signal: options.signal,
					onOutput: options.onOutput ?? ((data) => stdout.push(data)),
					onErrorOutput:
						(operation.kind === "run" ? options.onErrorOutput : undefined) ?? ((data) => stderr.push(data)),
				});
				if (exitCode !== 0 && operation.kind !== "run") {
					return {
						is: "failed",
						reason: diagnostic(failure(Buffer.concat(stderr).toString("utf8")), "filesystem", operation.path),
					};
				}
				return { is: "completed", exitCode, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
			} catch (error) {
				return { is: "failed", reason: diagnostic(error, "execution") };
			}
		},
	};
}
