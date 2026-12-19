import { describe, expect, it } from "vitest";
import { EDIT, ESCALATED, PLAIN } from "./fixtures.ts";
import { human, type QuestionLimits } from "./human.ts";
import type { Answer, ReviewRequest, Step } from "./review.ts";

const LIMITS: QuestionLimits = {
	subject: { lines: 10, chars: 600 },
	reason: { lines: 3, chars: 300 },
	note: { lines: 1, chars: 300 },
	notes: 5,
};

const CONTEXT = { policy: { network: false, unixSockets: false, paths: [] } };
const ask = (request: ReviewRequest, steps: Step[] = [], limits?: QuestionLimits) =>
	human({ questionLimits: limits }).review(request, steps, CONTEXT);
const answer = (request: ReviewRequest, given: Answer) => human().review(request, [], CONTEXT, given);

const left = (stage: string, data: number): Step => ({ stage, outcome: { outcome: "pass", data } });

describe("the human stage", () => {
	it("asks with each thing asked on its own line, then the command, the reason, and what earlier stages left", async () => {
		expect(
			await ask(ESCALATED, [{ stage: "classifier", outcome: { outcome: "pass", data: { risk: "low" } } }]),
		).toEqual({
			outcome: "ask",
			question: {
				prompt: "Run this command with the sandbox plus all of this?\n  network\n  write ~/.npm",
				detail: 'npm install\n\nReason: needs the registry\nclassifier: {"risk":"low"}',
				choices: [
					{ id: "approve", label: "Approve" },
					{ id: "deny", label: "Deny" },
				],
				note: { prompt: "Tell the model why (optional)", with: ["deny"] },
			},
		});
	});

	it("puts an earlier stage's opinion or failure in words, and leaves out a stage that left nothing", async () => {
		const asked = await ask(PLAIN, [
			{
				stage: "reviewer",
				outcome: { outcome: "deny", reason: "The rule forbids this host.", data: { risk_level: "low" } },
				advisory: true,
			},
			{ stage: "lint", outcome: { outcome: "pass", reason: "timed out" }, failed: true },
			{ stage: "rules", outcome: { outcome: "pass" } },
		]);

		expect(asked).toMatchObject({
			question: {
				prompt: "Run this command with the default sandbox?",
				detail: "npm install\nreviewer would deny: The rule forbids this host.\nlint: The stage failed: timed out",
			},
		});
	});

	it("holds the whole command, the whole reason, and every note when the host sets no limits", async () => {
		const command = Array.from({ length: 40 }, (_, line) => `echo line-${line + 1}`).join("\n");
		const reason = "r".repeat(400);
		const steps = Array.from({ length: 7 }, (_, index) => left(`stage-${index + 1}`, index + 1));

		const asked = await ask({ ...PLAIN, action: { ...PLAIN.action, command }, reason }, steps);

		expect(asked).toMatchObject({
			question: {
				prompt: "Run this command with the default sandbox?",
				detail: [command, "", `Reason: ${reason}`, ...steps.map((step, index) => `${step.stage}: ${index + 1}`)].join(
					"\n",
				),
			},
		});
	});

	it("cuts the command, the reason, and the notes to the host's limits, and says how much each cut hides", async () => {
		const command = Array.from({ length: 40 }, (_, line) => `echo line-${line + 1}`).join("\n");
		const steps = Array.from({ length: 7 }, (_, index) => left(`stage-${index + 1}`, index + 1));

		const asked = await ask({ ...PLAIN, action: { ...PLAIN.action, command }, reason: "r".repeat(400) }, steps, LIMITS);

		expect(asked).toMatchObject({
			question: {
				detail: [
					...Array.from({ length: 10 }, (_, line) => `echo line-${line + 1}`),
					"… 30 more lines not shown here",
					"",
					`Reason: ${"r".repeat(300)}`,
					"… 100 more characters not shown here",
					"stage-1: 1",
					"stage-2: 2",
					"stage-3: 3",
					"stage-4: 4",
					"stage-5: 5",
					"… 2 more notes from earlier stages not shown here",
				].join("\n"),
			},
		});
	});

	it("shows the target and replacement to the user", async () => {
		expect(await ask(EDIT)).toMatchObject({
			question: {
				prompt: "Edit this file with the sandbox plus write /repo/vendor/retry.js?",
				detail: "/repo/vendor/retry.js\n-delay: 100\n+delay: 250",
			},
		});
	});

	it.each([
		["", "(empty file)"],
		["new text", "new text"],
	] as const)("shows the content of a write %j", async (content, shown) => {
		expect(await ask({ ...PLAIN, action: { kind: "write", path: "/notes", content } })).toMatchObject({
			question: { prompt: `Create or overwrite this file with the default sandbox?`, detail: `/notes\n${shown}` },
		});
	});
	it("names Unix socket access separately", async () => {
		expect(await ask({ ...PLAIN, access: { ...PLAIN.access, unixSockets: true } })).toMatchObject({
			question: { prompt: "Run this command with the sandbox plus Unix sockets?" },
		});
	});
	it("approves with the access that was asked", async () => {
		expect(await answer(ESCALATED, { choice: "approve" })).toEqual({
			outcome: "approve",
			access: ESCALATED.access,
			reason: "approved by user",
		});
	});

	it("denies with the note the user typed", async () => {
		expect(await answer(ESCALATED, { choice: "deny", text: "  Use the lockfile versions.  " })).toEqual({
			outcome: "deny",
			reason: "Use the lockfile versions.",
		});
	});

	it.each([{ choice: "deny", text: "" }, { choice: "deny" }])("denies without a note for %j", async (given) => {
		expect(await answer(ESCALATED, given)).toEqual({
			outcome: "deny",
			reason: "The user denied the request without a note.",
		});
	});

	it("denies when the user dismisses the question", async () => {
		expect(await answer(ESCALATED, { unanswered: "dismissed" })).toEqual({
			outcome: "deny",
			reason: "The user dismissed the question.",
		});
	});

	it("passes when nobody could be asked", async () => {
		expect(await answer(ESCALATED, { unanswered: "nobody" })).toEqual({
			outcome: "pass",
			reason: "Nobody could be asked.",
		});
	});
});
