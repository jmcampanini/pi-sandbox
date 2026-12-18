import type { Grant } from "./policy.ts";

export type Edit = { oldText: string; newText: string };

export type Operation =
	| { kind: "run"; argv: readonly [string, ...string[]]; cwd: string }
	| { kind: "read"; path: string }
	| { kind: "write"; path: string; content: Uint8Array }
	| { kind: "edit"; path: string; edits: readonly Edit[] };

export type Failure = {
	code:
		| "invalid_policy"
		| "duplicate_path"
		| "invalid_operation"
		| "invalid_grant"
		| "missing_path"
		| "redirected_path"
		| "locked"
		| "unsupported_policy"
		| "unavailable_runtime"
		| "edit_not_found"
		| "edit_ambiguous"
		| "invalid_edit"
		| "filesystem"
		| "execution"
		| "timeout"
		| "cancelled";
	message: string;
	path?: string;
	causeCode?: string;
};

export type Limitation = "host_process_visibility";

export type Preparation =
	| { is: "ready"; limitations: readonly Limitation[] }
	| { is: "needs-access"; grant: Grant; limitations: readonly Limitation[] }
	| { is: "refused"; reason: Failure };

export type ExecutionOptions = {
	env?: NodeJS.ProcessEnv | undefined;
	signal?: AbortSignal | undefined;
	timeout?: number | undefined;
	onOutput?: ((data: Buffer) => void) | undefined;
	onErrorOutput?: ((data: Buffer) => void) | undefined;
};

export type ExecutionResult =
	| { is: "completed"; exitCode: number; stdout: Uint8Array; stderr: Uint8Array }
	| { is: "refused" | "failed"; reason: Failure };

export class Refusal extends Error {
	readonly reason: Failure;

	constructor(reason: Failure) {
		super(reason.message);
		this.reason = reason;
	}
}
