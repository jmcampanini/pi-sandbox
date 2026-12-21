import { describe, expect, it } from "vitest";
import { ESCALATED } from "./fixtures.ts";
import { human } from "./human.ts";
import type { Answer, Step } from "./review.ts";

const CONTEXT = { policy: { network: false, unixSockets: false, paths: [] } };
const answer = (given: Answer) => human().review(ESCALATED, [], CONTEXT, given);

describe("the human stage", () => {
	it("requests approval and nothing else, whatever earlier stages left", async () => {
		const steps: Step[] = [{ stage: "classifier", outcome: { outcome: "pass", data: { risk: "low" } } }];

		expect(await human().review(ESCALATED, steps, CONTEXT)).toEqual({ outcome: "request-approval" });
	});

	it("approves with the access that was asked", async () => {
		expect(await answer({ choice: "approve" })).toEqual({
			outcome: "approve",
			access: ESCALATED.access,
			reason: "approved by user",
		});
	});

	it("approves the host when the host was asked, and nothing less", async () => {
		const request = { ...ESCALATED, access: { mode: "host" } } as const;

		expect(await human().review(request, [], CONTEXT, { choice: "approve" })).toEqual({
			outcome: "approve",
			access: { mode: "host" },
			reason: "approved by user",
		});
	});

	it("denies with the note the user typed", async () => {
		expect(await answer({ choice: "deny", text: "  Use the lockfile versions.  " })).toEqual({
			outcome: "deny",
			reason: "Use the lockfile versions.",
		});
	});

	it.each<Answer>([{ choice: "deny", text: "" }, { choice: "deny" }])("denies without a note for %j", async (given) => {
		expect(await answer(given)).toEqual({
			outcome: "deny",
			reason: "The user denied the request without a note.",
		});
	});

	it("denies when the user dismisses the request", async () => {
		expect(await answer({ unanswered: "dismissed" })).toEqual({
			outcome: "deny",
			reason: "The user dismissed the request.",
		});
	});

	it("passes when nobody could be asked", async () => {
		expect(await answer({ unanswered: "nobody" })).toEqual({
			outcome: "pass",
			reason: "Nobody could be asked.",
		});
	});
});
