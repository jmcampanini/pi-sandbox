import { accessSync, constants, lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { type Backend, discoverBackend, RUNTIME } from "./backend.ts";
import { failure, helperProgram } from "./helper.ts";
import {
	type Edit,
	type ExecutionOptions,
	type ExecutionResult,
	type AccessCheck,
	type Limitation,
	type Operation,
	type Problem,
	OperationError,
	RefusalError,
} from "./operations.ts";
import {
	applyGrant,
	ceiling,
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
import { captureOutput } from "./output.ts";
import { run, RunStopped } from "./run.ts";

export interface Engine {
	/** Properties of this host's sandbox that the caller must account for. */
	readonly limitations: readonly Limitation[];
	/** Check a proposed operation and its requested extras without executing it or granting access. */
	checkAccess(policy: Policy, operation: Operation, requested: Grant): Promise<AccessCheck>;
	/** Recheck the current policy, then apply the caller-authorized grant for this invocation. */
	execute(policy: Policy, operation: Operation, grant: Grant, options?: ExecutionOptions): Promise<ExecutionResult>;
}

function diagnostic(error: unknown) {
	const message = error instanceof Error ? error.message : String(error);
	return error instanceof Error && "code" in error && typeof error.code === "string"
		? { message, causeCode: error.code }
		: { message };
}

function problem(error: unknown): Problem {
	if (error instanceof OperationError) return { status: "failed", reason: error.reason };
	if (error instanceof RefusalError) return { status: "refused", reason: error.reason };
	return { status: "refused", reason: { code: "unsupported_policy", ...diagnostic(error) } };
}

function checkPath(path: string, role: "policy" | "grant" | "file" | "directory" | "write"): string {
	try {
		if (role === "write" && !lstatSync(path, { throwIfNoEntry: false })) {
			let parent = dirname(path);
			while (!lstatSync(parent, { throwIfNoEntry: false })) parent = dirname(parent);
			return checkPath(parent, "directory");
		}
		if (realpathSync.native(path) !== path) {
			throw new RefusalError({
				code: "redirected_path",
				path,
				message: `Path ${path} contains a symbolic link or may have changed since review. Resolve the path and review it again.`,
			});
		}
		if (role === "directory" && !statSync(path).isDirectory()) {
			throw new OperationError({ code: "invalid_operation", path, message: `${path} is not a directory.` });
		}
		if (role === "file" && !statSync(path).isFile()) {
			throw new OperationError({ code: "invalid_operation", path, message: `${path} is not a regular file.` });
		}
		return path;
	} catch (error) {
		if (error instanceof RefusalError || error instanceof OperationError) throw error;
		const detail = diagnostic(error);
		const missing = detail.causeCode === "ENOENT";
		if (role === "policy") {
			throw new RefusalError({ code: missing ? "missing_policy_path" : "unsupported_policy", path, ...detail });
		}
		if (role === "grant") throw new RefusalError({ code: "invalid_grant", path, ...detail });
		throw new OperationError({ code: missing ? "missing_path" : "filesystem", path, ...detail });
	}
}

function fileTarget(operation: Exclude<Operation, { kind: "run" }>, requested: Grant): string {
	const { path, kind } = operation;
	checkAbsolute(path, "invalid_operation");
	if (!matchesFileGrant(requested, kind, path)) {
		throw new RefusalError({
			code: "invalid_grant",
			path,
			message: `The grant must contain only ${kind === "read" ? "read" : "write"} access to ${path}.`,
		});
	}
	switch (kind) {
		case "write":
			if ("exclusive" in operation || !(operation.content instanceof Uint8Array)) {
				throw new OperationError({
					code: "invalid_operation",
					path,
					message: "exclusive" in operation ? "Exclusive creation is unsupported." : "A write requires bytes.",
				});
			}
			return checkPath(path, "write");
		case "edit": {
			if (!Array.isArray(operation.edits) || !operation.edits.length) {
				throw new OperationError({ code: "invalid_edit", path, message: "Expected at least one edit." });
			}
			const editIndex = operation.edits.findIndex(
				(edit: Edit) => !edit || typeof edit.oldText !== "string" || typeof edit.newText !== "string",
			);
			if (editIndex >= 0) {
				throw new OperationError({ code: "invalid_edit", path, editIndex, message: "Expected oldText and newText." });
			}
			break;
		}
		case "read":
			break;
		default:
			throw new OperationError({ code: "invalid_operation", message: "Unknown file operation." });
	}
	return checkPath(path, "file");
}

function checkProgram(program: string, policy: EffectivePolicy): void {
	try {
		const path = realpathSync.native(program);
		if (modeAt(policy.permissions, path) === "deny") throw new Error(`The sandbox hides ${path}.`);
		if (!statSync(path).isFile()) throw new Error(`${path} is not a program file.`);
		accessSync(path, constants.X_OK);
	} catch (error) {
		throw new OperationError({ code: "unavailable_runtime", path: program, ...diagnostic(error) });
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
		throw new OperationError({ code: "invalid_operation", message: "A program requires a nonempty argv of strings." });
	}
}

function plan(backend: Backend, policy: Policy, operation: Operation, requested: Grant) {
	const base = compilePolicy(policy);
	for (const { path } of base.permissions) checkPath(path, "policy");
	validateGrant(requested);

	if (!operation || typeof operation !== "object") {
		throw new OperationError({ code: "invalid_operation", message: "Expected an operation." });
	}

	let argv: string[];
	let grant: Grant;
	let createFrom: string | undefined;
	if (operation.kind === "run") {
		checkArgv(operation.argv);
		checkAbsolute(operation.cwd, "invalid_operation");
		checkPath(operation.cwd, "directory");
		for (const path of [...requested.read, ...requested.write]) checkPath(path, "grant");
		argv = [...operation.argv];
		grant = requested;
	} else {
		const target = fileTarget(operation, requested);
		checkProgram(RUNTIME, base);
		if (operation.kind === "write" && target !== operation.path && target !== dirname(operation.path)) {
			createFrom = target;
		}
		argv = helperProgram(operation.kind, operation.path, createFrom);
		grant = { ...NO_GRANTS, [operation.kind === "read" ? "read" : "write"]: [createFrom ? operation.path : target] };
	}

	const { effective, additional } = applyGrant(policy, base, grant, backend.privateMounts);
	if (operation.kind === "write" && createFrom && additional.write.length > 0) {
		const path = dirname(operation.path);
		throw new OperationError({
			code: "missing_path",
			causeCode: "ENOENT",
			path,
			message: `Parent directory ${path} is missing and cannot be created under the current policy.`,
		});
	}
	if (hasGrant(additional)) backend.launch(argv, base);
	const launch = backend.launch(argv, effective);
	for (const path of grant.write) {
		if (path === RUNTIME || path === launch.file) {
			throw new RefusalError({ code: "locked", path, message: `${path} is a locked executable.` });
		}
	}
	if (operation.kind === "run") {
		if (modeAt(effective.permissions, operation.cwd) === "deny") {
			throw new RefusalError({
				code: ceiling(policy.paths, operation.cwd) === "deny" ? "locked" : "denied_path",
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
	const limitations: Limitation[] = [];
	if (backend.proc === "inherited" || process.platform === "darwin") limitations.push("host_process_visibility");
	if (process.platform === "darwin") limitations.push("best_effort_descendant_cleanup");
	return {
		limitations: Object.freeze(limitations),
		async checkAccess(policy, operation, requested) {
			try {
				const { additional } = plan(backend, policy, operation, requested);
				return hasGrant(additional) ? { status: "needs-grant", grant: additional } : { status: "within-policy" };
			} catch (error) {
				return problem(error);
			}
		},
		async execute(policy, operation, grant, options = {}) {
			let launch;
			try {
				const planned = plan(backend, policy, operation, grant);
				if (operation.kind !== "run" && hasGrant(planned.additional) && !hasGrant(grant)) {
					return {
						status: "refused",
						reason: {
							code: "invalid_grant",
							path: operation.path,
							message: `${operation.path} needs more access than was approved.`,
						},
					};
				}
				launch = planned.launch;
			} catch (error) {
				return problem(error);
			}

			const output = captureOutput(options, operation.kind);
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
					timeoutSeconds: options.timeoutSeconds,
					signal: options.signal,
					onOutput: output.onOutput,
					onErrorOutput: output.onErrorOutput,
				});
				const result = output.result();
				if (exitCode !== 0 && operation.kind !== "run") {
					return {
						status: "failed",
						reason: failure(new TextDecoder().decode(result.stderr), operation.path),
					};
				}
				return { status: "completed", exitCode, ...result };
			} catch (error) {
				if (error instanceof RunStopped) {
					return { status: error.why === "timeout" ? "timed-out" : "cancelled", ...output.result() };
				}
				return {
					status: "failed",
					reason: error instanceof OperationError ? error.reason : { code: "execution", ...diagnostic(error) },
				};
			}
		},
	};
}
