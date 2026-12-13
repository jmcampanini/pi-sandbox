import { stage, type StageOptions, type Stage } from "./review.ts";
export function sandbox(options: StageOptions = {}): Stage {
	return stage("sandbox", options, (request) =>
		request.access === "sandbox"
			? { outcome: "approve", access: "sandbox", reason: "no additional access needed" }
			: { outcome: "pass" },
	);
}
