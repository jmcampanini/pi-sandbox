import { describe, expect, it } from "vitest";
import { NO_GRANTS } from "../../engine/index.ts";
import { human } from "./human.ts";
import { parseReview } from "./parse.ts";
import { type Access, resume, review, type Review, type ReviewRequest, type Stage } from "./review.ts";
import { sandbox } from "./sandbox.ts";

const CONTEXT = { policy: { network: false, unixSockets: false, paths: [] } };
const SANDBOX: Access = { mode: "sandbox", grant: NO_GRANTS };
const HOST: Access = { mode: "host" };
const WRITE: ReviewRequest = {
	action: { kind: "write", path: "/repo/notes", content: "text" },
	access: { mode: "sandbox", grant: { ...NO_GRANTS, write: ["/repo/notes"] } },
	reason: "keeps the notes",
};
const classifier: Stage = {
	id: "classifier",
	onError: "pass",
	advisory: true,
	review: () => ({ outcome: "deny", reason: "looks risky", data: { risk: [1, null, { level: "high" }] } }),
};
const broken: Stage = {
	id: "broken",
	onError: "pass",
	advisory: false,
	review: () => {
		throw new Error("timed out");
	},
};
const approvesHost: Stage = { ...broken, review: () => ({ outcome: "approve", access: HOST, reason: "ok" }) };
const stages = [classifier, broken, human()];

async function waiting() {
	const reviewed = await review(WRITE, stages, CONTEXT);
	if (reviewed.status !== "waiting") throw new Error(reviewed.status);
	return reviewed;
}

const MISSING = Symbol("missing");

/** A waiting review as storage returns it, with the value at a dotted path replaced or removed. */
async function changed(path: string, value: unknown): Promise<unknown> {
	const record: unknown = JSON.parse(JSON.stringify(await waiting()));
	const keys = path.split(".");
	const last = keys.pop()!;
	const holder = keys.reduce((at, key) => at[key] as Record<string, unknown>, record as Record<string, unknown>);
	if (value === MISSING) delete holder[last];
	else holder[last] = value;
	return record;
}

describe("parseReview", () => {
	it.each([
		[{ outcome: "ask", question: { prompt: "Why?", choices: [] } }, "review.steps.outcome.outcome"],
		[{ outcome: "request-approval", question: { prompt: "Why?" } }, "review.steps.outcome.question"],
		[{ outcome: "deny" }, "review.steps.outcome.reason"],
		[{ outcome: "approve", access: SANDBOX }, "review.steps.outcome.reason"],
		[{ outcome: "approve", access: NO_GRANTS, reason: "ok" }, "review.steps.outcome.access.mode"],
	] as const)("turns an invalid stage reply into a restorable failure (%j)", async (reply, field) => {
		const malformed = { ...broken, onError: "deny" as const, review: () => reply } as unknown as Stage;
		const result = await review(WRITE, [malformed], CONTEXT);
		expect(result).toMatchObject({ status: "denied", failed: true, reason: expect.stringContaining(field) });
		expect(parseReview(JSON.parse(JSON.stringify(result)))).toEqual(result);
	});

	it("rejects blank or repeated stage IDs", async () => {
		for (const [path, value] of [
			["stage", ""],
			["stage", "broken"],
			["steps.1.stage", "classifier"],
		] as const) {
			const record = await changed(path, value);
			expect(() => parseReview(record)).toThrow("unique");
		}
	});

	it("keeps the request and the finished steps of a waiting review, and no question", async () => {
		expect(parseReview(JSON.parse(JSON.stringify(await waiting())))).toEqual({
			request: WRITE,
			steps: [
				{
					stage: "classifier",
					outcome: { outcome: "deny", reason: "looks risky", data: { risk: [1, null, { level: "high" }] } },
					advisory: true,
				},
				{ stage: "broken", outcome: { outcome: "pass", reason: "timed out" }, failed: true },
			],
			status: "waiting",
			stage: "human",
		});
	});

	it("stores the edits presented for review independently of the harness's objects and extra fields", async () => {
		const edit = { oldText: "before", newText: "after", line: 3 };
		const action = { kind: "edit" as const, path: "/repo/notes", edits: [edit], callId: "42" };
		const pending = await review({ action, access: SANDBOX }, [human()], CONTEXT);
		edit.newText = "changed";
		action.path = "/repo/other";
		const saved = parseReview(JSON.parse(JSON.stringify(pending)));
		expect(saved.request.action).toEqual({
			kind: "edit",
			path: "/repo/notes",
			edits: [{ oldText: "before", newText: "after" }],
		});
	});

	it("rejects an exclusive write before recording an ordinary overwrite", async () => {
		const action = { kind: "write" as const, path: "/repo/notes", content: "new", exclusive: true };
		await expect(review({ action, access: SANDBOX }, [sandbox()], CONTEXT)).rejects.toThrow("Exclusive");
	});

	it("reads back every status a review reaches, with every kind of action", async () => {
		const pending = await waiting();
		const reviews: Review[] = [
			pending,
			await resume(pending, { choice: "approve" }, stages, CONTEXT),
			await resume(pending, { choice: "deny", text: "not now" }, stages, CONTEXT),
			await review({ action: { kind: "read", path: "/repo/notes" }, access: SANDBOX }, [broken], CONTEXT),
			await review({ action: { kind: "run", command: "ls", cwd: "/repo" }, access: SANDBOX }, [sandbox()], CONTEXT),
			await review(
				{ action: { kind: "edit", path: "/repo/notes", edits: [{ oldText: "a", newText: "b" }] }, access: SANDBOX },
				[sandbox()],
				CONTEXT,
			),
			await review({ ...WRITE, access: HOST }, stages, CONTEXT),
			await review({ ...WRITE, access: HOST }, [approvesHost], CONTEXT),
		];

		expect(reviews.map((reviewed) => reviewed.status)).toEqual([
			"waiting",
			"approved",
			"denied",
			"denied",
			"approved",
			"approved",
			"waiting",
			"approved",
		]);
		for (const reviewed of reviews) expect(parseReview(JSON.parse(JSON.stringify(reviewed)))).toEqual(reviewed);
	});

	it.each([
		["an unknown status", "status", "expired", "review.status must be one of approved, denied, waiting."],
		["the state an older release nested", "state", { is: "waiting" }, "review.state is an unexpected field."],
		["a request ID", "request.id", "call-1", "review.request.id is an unexpected field."],
		["an exclusive write", "request.action.exclusive", true, "review.request.action.exclusive is an unexpected field."],
		[
			"an unknown action",
			"request.action.kind",
			"delete",
			"review.request.action.kind must be one of run, read, write, edit.",
		],
		["a write with no content", "request.action.content", MISSING, "review.request.action.content is missing."],
		[
			"an edit that is no pair of texts",
			"request.action",
			{ kind: "edit", path: "/repo/notes", edits: [{ oldText: "a" }] },
			"review.request.action.edits.0.newText is missing.",
		],
		[
			"a grant with no socket flag",
			"request.access.grant.unixSockets",
			MISSING,
			"review.request.access.grant.unixSockets is missing.",
		],
		[
			"a grant flag that is no boolean",
			"request.access.grant.network",
			"yes",
			"review.request.access.grant.network must be a boolean.",
		],
		[
			"a grant path that is no string",
			"request.access.grant.read",
			[1],
			"review.request.access.grant.read.0 must be a string.",
		],
		[
			"the bare grant an older release stored",
			"request.access",
			{ ...NO_GRANTS, write: ["/repo/notes"] },
			"review.request.access.mode must be one of sandbox, host.",
		],
		["an unknown mode", "request.access.mode", "root", "review.request.access.mode must be one of sandbox, host."],
		["a sandbox with no grant", "request.access.grant", MISSING, "review.request.access.grant is missing."],
		[
			"a host with a grant",
			"request.access",
			{ mode: "host", grant: NO_GRANTS },
			"review.request.access.grant is an unexpected field.",
		],
		[
			"an approval of a bare grant",
			"steps.0.outcome",
			{ outcome: "approve", access: NO_GRANTS, reason: "ok" },
			"review.steps.0.outcome.access.mode must be one of sandbox, host.",
		],
		["a reason that is no string", "request.reason", null, "review.request.reason must be a string."],
		["steps that are no list", "steps", {}, "review.steps must be an array."],
		[
			"an unknown outcome",
			"steps.0.outcome.outcome",
			"ask",
			"review.steps.0.outcome.outcome must be one of approve, deny, pass.",
		],
		[
			"an approval with no access",
			"steps.0.outcome",
			{ outcome: "approve", reason: "ok" },
			"review.steps.0.outcome.access is missing.",
		],
		["a failure flag that is not true", "steps.1.failed", false, "review.steps.1.failed must be true."],
		[
			"data that JSON cannot hold",
			"steps.0.outcome.data",
			{ at: new Date(0) },
			"review.steps.0.outcome.data.at must be JSON.",
		],
		["a number JSON cannot hold", "steps.0.outcome.data", [Number.NaN], "review.steps.0.outcome.data.0 must be JSON."],
		["a missing stage", "stage", MISSING, "review.stage is missing."],
		[
			"the question an older release stored",
			"question",
			{ prompt: "Run this command?", choices: [{ id: "approve", label: "Approve" }] },
			"review.question is an unexpected field.",
		],
		["a field of another status", "access", SANDBOX, "review.access is an unexpected field."],
	])("rejects %s", async (_what, path, value, problem) => {
		const record = await changed(path, value);

		expect(() => parseReview(record)).toThrow(`Invalid review: ${problem}`);
	});

	it.each([["approved"], [null], [[]], [7]])("rejects %j, which is no review at all", (value) => {
		expect(() => parseReview(value)).toThrow("Invalid review: review.status must be one of approved, denied, waiting.");
	});

	it("rejects data that holds itself", async () => {
		const data: Record<string, unknown> = {};
		data.self = data;

		const record = await changed("steps.0.outcome.data", data);

		expect(() => parseReview(record)).toThrow("Invalid review: review.steps.0.outcome.data.self must be JSON.");
	});

	it("rejects an approval that is missing what an execution needs", async () => {
		const pending = await waiting();
		const approved: unknown = JSON.parse(JSON.stringify(await resume(pending, { choice: "approve" }, stages, CONTEXT)));
		const record = approved as { access?: unknown };
		delete record.access;

		expect(() => parseReview(approved)).toThrow("Invalid review: review.access is missing.");

		record.access = { ...NO_GRANTS, write: ["/repo/notes"] };

		expect(() => parseReview(approved)).toThrow("Invalid review: review.access.mode must be one of sandbox, host.");
	});
});
