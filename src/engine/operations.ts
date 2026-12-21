import type { Diagnostic, ExecutionResult as Result, Failed, RedirectedPath } from "../execution/operations.ts";
import type { Grant } from "./policy.ts";

export type Refusal = Diagnostic & {
	code:
		| "invalid_policy"
		| "duplicate_path"
		| "missing_policy_path"
		| "unsupported_policy"
		| "invalid_grant"
		| "denied_path"
		| RedirectedPath["code"]
		| "locked";
};

export type Limitation = "host_process_visibility" | "best_effort_descendant_cleanup";

type Refused = { status: "refused"; reason: Refusal };

export type Problem = Refused | Failed;
export type ExecutionResult = Result | Refused;

export type AccessCheck = { status: "within-policy" } | { status: "needs-grant"; grant: Grant } | Problem;

export class RefusalError extends Error {
	readonly reason: Refusal;

	constructor(reason: Refusal) {
		super(reason.message);
		this.reason = reason;
	}
}
