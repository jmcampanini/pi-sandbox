import { accessAsked, type Outcome, type Request } from "./review.ts";
import type { StageType } from "./stage-types.ts";

function reviewInSandbox(request: Request): Outcome {
	return accessAsked(request) === "sandbox"
		? { outcome: "approve", access: "sandbox", reason: "no additional access needed" }
		: { outcome: "pass" };
}

export const sandboxStage: StageType<null> = {
	type: "sandbox",
	fields: [],
	read: () => null,
	build: () => reviewInSandbox,
};
