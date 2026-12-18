import { hasGrant } from "../../engine/index.ts";
import { stage, type StageOptions, type Stage } from "./review.ts";
export function sandbox(options: StageOptions = {}): Stage {
	return stage("sandbox", options, (request) =>
		!hasGrant(request.access)
			? { outcome: "approve", access: request.access, reason: "no additional access needed" }
			: { outcome: "pass" },
	);
}
