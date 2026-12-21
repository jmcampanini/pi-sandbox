import { accessSync, constants, lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { failure, helperProgram, RUNTIME } from "./helper.ts";
import {
	diagnostic,
	type Edit,
	type ExecutionOptions,
	type ExecutionResult,
	type Failed,
	type Operation,
	OperationError,
	type Problem,
} from "./operations.ts";
import { captureOutput } from "./output.ts";
import { checkCanonical, invalidAbsolute, RedirectedPathError } from "./paths.ts";
import { type Launch, run, RunStopped } from "./run.ts";

function failed(error: unknown): Failed {
	if (error instanceof OperationError) return { status: "failed", reason: error.reason };
	return { status: "failed", reason: { code: "execution", ...diagnostic(error) } };
}

export function problem(error: unknown): Problem {
	if (error instanceof RedirectedPathError) return { status: "refused", reason: error.reason };
	return failed(error);
}

function checkPath(path: string, role: "file" | "directory" | "write"): string {
	const invalid = invalidAbsolute(path);
	if (invalid) throw new OperationError({ code: "invalid_operation", ...invalid });
	try {
		if (role === "write" && !lstatSync(path, { throwIfNoEntry: false })) {
			let parent = dirname(path);
			while (!lstatSync(parent, { throwIfNoEntry: false })) parent = dirname(parent);
			return checkPath(parent, "directory");
		}
		checkCanonical(path);
		if (role === "directory" && !statSync(path).isDirectory()) {
			throw new OperationError({ code: "invalid_operation", path, message: `${path} is not a directory.` });
		}
		if (role !== "directory" && !statSync(path).isFile()) {
			throw new OperationError({ code: "invalid_operation", path, message: `${path} is not a regular file.` });
		}
		return path;
	} catch (error) {
		if (error instanceof RedirectedPathError || error instanceof OperationError) throw error;
		const detail = diagnostic(error);
		throw new OperationError({ code: detail.causeCode === "ENOENT" ? "missing_path" : "filesystem", path, ...detail });
	}
}

function fileTarget(operation: Exclude<Operation, { kind: "run" }>): string {
	const { path, kind } = operation;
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

function checkProgram(program: string): string {
	try {
		const path = realpathSync.native(program);
		if (!statSync(path).isFile()) throw new Error(`${path} is not a program file.`);
		accessSync(path, constants.X_OK);
		return path;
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

interface Prepared {
	argv: [string, ...string[]];
	program?: string | undefined;
	target: string;
	createFrom?: string | undefined;
}

export function prepareOperation(operation: Operation): Prepared {
	if (!operation || typeof operation !== "object") {
		throw new OperationError({ code: "invalid_operation", message: "Expected an operation." });
	}
	if (operation.kind === "run") {
		checkArgv(operation.argv);
		const target = checkPath(operation.cwd, "directory");
		const [program] = operation.argv;
		return {
			argv: [...operation.argv],
			target,
			program: program.includes("/") ? checkProgram(resolve(operation.cwd, program)) : undefined,
		};
	}
	const target = fileTarget(operation);
	const createFrom =
		operation.kind === "write" && target !== operation.path && target !== dirname(operation.path) ? target : undefined;
	return {
		argv: helperProgram(operation.kind, operation.path, createFrom),
		program: checkProgram(RUNTIME),
		target,
		createFrom,
	};
}

export async function executeOperation(
	operation: Operation,
	launch: Launch,
	options: ExecutionOptions = {},
): Promise<ExecutionResult> {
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
		return failed(error);
	}
}
