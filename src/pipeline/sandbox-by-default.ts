import type { Outcome, Request } from "./review.ts";
import type { StageType } from "./stage-types.ts";

/** Approves a command nobody escalated, to run in the default sandbox, and passes on every request for more. */
export function reviewByDefault(request: Request): Outcome {
	return request.tool === "bash" && request.escalation === null
		? { outcome: "approve", access: "sandbox", reason: "no escalation asked" }
		: { outcome: "pass" };
}

export const sandboxByDefaultStage: StageType<null> = {
	type: "sandbox-by-default",
	fields: [],
	read: () => null,
	build: () => reviewByDefault,
};
