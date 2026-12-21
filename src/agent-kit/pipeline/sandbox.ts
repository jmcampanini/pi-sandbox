import { hasGrant } from "../../engine/index.ts";
import { stage, type StageOptions, type Stage } from "./review.ts";
export function sandbox(options: StageOptions = {}): Stage {
	return stage("sandbox", options, ({ access }) =>
		access.mode === "sandbox" && !hasGrant(access.grant)
			? { outcome: "approve", access, reason: "no additional access needed" }
			: { outcome: "pass" },
	);
}
