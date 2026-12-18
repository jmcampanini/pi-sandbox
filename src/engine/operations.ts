import type { Grant } from "./policy.ts";

export type Edit = { oldText: string; newText: string };

export type Operation =
	| { kind: "run"; argv: readonly [string, ...string[]]; cwd: string }
	| { kind: "read"; path: string }
	| { kind: "write"; path: string; content: Uint8Array }
	| { kind: "edit"; path: string; edits: readonly Edit[] };

type Diagnostic = {
	message: string;
	path?: string;
	causeCode?: string;
};

export type Refusal = Diagnostic & {
	code:
		| "invalid_policy"
		| "duplicate_path"
		| "missing_policy_path"
		| "unsupported_policy"
		| "invalid_grant"
		| "denied_path"
		| "redirected_path"
		| "locked";
};

export type EditFailure =
	| { code: "invalid_edit"; editIndex?: number }
	| { code: "edit_not_found"; editIndex: number }
	| { code: "edit_ambiguous"; editIndex: number; occurrences: number }
	| { code: "edit_overlap"; editIndex: number; conflictingIndex: number };

export type Failure = Diagnostic &
	(
		| { code: "invalid_operation" | "missing_path" | "unavailable_runtime" | "filesystem" | "execution" }
		| (EditFailure & { path: string })
	);

export type Limitation = "host_process_visibility" | "best_effort_descendant_cleanup";

export type Problem = { status: "refused"; reason: Refusal } | { status: "failed"; reason: Failure };

export type AccessCheck = { status: "within-policy" } | { status: "needs-grant"; grant: Grant } | Problem;

export type ExecutionOptions = {
	/** The entire command environment. If omitted the command inherits the host environment. */
	env?: NodeJS.ProcessEnv | undefined;
	signal?: AbortSignal | undefined;
	/** A positive duration in seconds. Fractions are allowed. */
	timeoutSeconds?: number | undefined;
	/** Live standard output. Supplying a callback still leaves captured bytes in the result. */
	onOutput?: ((data: Buffer) => void) | undefined;
	/** Live standard error from commands. File helper diagnostics go through the result instead. */
	onErrorOutput?: ((data: Buffer) => void) | undefined;
};

/** Commands retain the first and last 512 KiB of each longer stream. Byte counts include the omitted middle. */
export type Output = {
	stdout: Uint8Array;
	stderr: Uint8Array;
	stdoutBytes: number;
	stderrBytes: number;
	stdoutTruncated: boolean;
	stderrTruncated: boolean;
};

export type ExecutionResult =
	| ({ status: "completed"; exitCode: number } & Output)
	| ({ status: "cancelled" } & Output)
	| ({ status: "timed-out" } & Output)
	| Problem;

export class RefusalError extends Error {
	readonly reason: Refusal;

	constructor(reason: Refusal) {
		super(reason.message);
		this.reason = reason;
	}
}

export class OperationError extends Error {
	readonly reason: Failure;

	constructor(reason: Failure) {
		super(reason.message);
		this.reason = reason;
	}
}
