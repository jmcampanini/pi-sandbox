import { stage, type Stage, type StageOptions } from "./review.ts";

export const APPROVE = "approve";
export const DENY = "deny";

/** Requests a person's approval, then approves or denies as they answered. Passes when nobody could be asked. */
export function human(options: StageOptions = {}): Stage {
	return stage("human", options, (request, _steps, _context, answer) => {
		if (answer === undefined) return { outcome: "request-approval" };
		if ("unanswered" in answer) {
			return answer.unanswered === "nobody"
				? { outcome: "pass", reason: "Nobody could be asked." }
				: { outcome: "deny", reason: "The user dismissed the request." };
		}
		if (answer.choice === APPROVE) return { outcome: "approve", access: request.access, reason: "approved by user" };
		return { outcome: "deny", reason: answer.text?.trim() || "The user denied the request without a note." };
	});
}
