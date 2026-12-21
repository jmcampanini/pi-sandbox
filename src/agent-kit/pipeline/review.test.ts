import { type Grant, NO_GRANTS, type Policy } from "../../engine/index.ts";
import { sandbox } from "./sandbox.ts";
import { describe, expect, it } from "vitest";
import {
	type Access,
	type Answer,
	type Json,
	type Outcome,
	type RequestApproval,
	type ReviewContext,
	type ReviewRequest,
	resume,
	review,
	type Stage,
	type Step,
	type Waiting,
} from "./review.ts";

const SANDBOX: Access = { mode: "sandbox", grant: NO_GRANTS };
const HOST: Access = { mode: "host" };
const REQUEST: ReviewRequest = {
	action: { kind: "run", command: "git push", cwd: "/repo" },
	access: SANDBOX,
};
const POLICY: Policy = { network: false, unixSockets: false, paths: [] };
const CONTEXT: ReviewContext = { policy: POLICY };
type Reply = Outcome | RequestApproval;

function stage(
	id: string,
	reply: Reply | ((answer: Answer | undefined) => Reply),
	options: Partial<Stage> = {},
): Stage & { saw: Step[][]; answers: (Answer | undefined)[] } {
	const saw: Step[][] = [];
	const answers: (Answer | undefined)[] = [];
	return {
		id,
		onError: "deny",
		advisory: false,
		review: (_request, steps, _context, answer) => {
			saw.push([...steps]);
			answers.push(answer);
			return typeof reply === "function" ? reply(answer) : reply;
		},
		saw,
		answers,
		...options,
	};
}

const fails = (): Reply => {
	throw new Error("model timed out");
};

/** A stage that requests approval, then approves an approval, passes when unanswered, and denies a denial. */
const asker = (id: string, options: Partial<Stage> = {}) =>
	stage(
		id,
		(answer) => {
			if (answer === undefined) return { outcome: "request-approval" };
			if ("unanswered" in answer) return { outcome: "pass", reason: "Nobody could be asked." };
			return answer.choice === "approve"
				? { outcome: "approve", access: SANDBOX, reason: "the user approved" }
				: { outcome: "deny", reason: answer.text ?? "the user denied" };
		},
		options,
	);

it("rejects ambiguous stage IDs before requesting approval or delivering a saved answer", async () => {
	const first = asker("reviewer");
	const other = asker("reviewer");
	const pending = await waitingAt([first]);
	await expect(review(REQUEST, [first, other], CONTEXT)).rejects.toThrow("unique ID");
	await expect(resume(pending, { choice: "approve" }, [other, first], CONTEXT)).rejects.toThrow("unique ID");
	expect(first.saw).toHaveLength(1);
	expect(other.saw).toHaveLength(0);
});

async function waitingAt(stages: readonly Stage[]): Promise<Waiting> {
	const reviewed = await review(REQUEST, stages, CONTEXT);
	if (reviewed.status !== "waiting")
		throw new Error(`The review is ${reviewed.status}, and the test needs it waiting.`);
	return reviewed;
}

describe("review", () => {
	it("rejects invalid failure settings before a malformed denial can pass to a later stage", async () => {
		const first = stage("first", { outcome: "pass" });
		for (const invalid of [{ onError: "Deny" }, { advisory: "no" }, { review: undefined }]) {
			const reviewer = { ...stage("guard", { outcome: "deny" } as Reply), ...invalid } as Stage;
			await expect(review(REQUEST, [first, reviewer, sandbox()], CONTEXT)).rejects.toThrow("Stage guard requires");
		}
		expect(first.saw).toHaveLength(0);
	});

	it("rejects malformed and contradictory answers before invoking the reviewer", async () => {
		const human = asker("human");
		const pending = await waitingAt([human]);
		for (const bad of [
			null,
			"approve",
			[],
			{},
			{ text: "maybe" },
			{ choice: "yes" },
			{ choice: "approve", text: "go on" },
			{ choice: "approve", unanswered: "nobody" },
			{ choice: "deny", text: 5 },
			{ choice: "deny", text: undefined },
			{ choice: "deny", keep: true },
			{ unanswered: "later" },
			{ unanswered: "dismissed", text: "not now" },
		] as unknown[]) {
			await expect(resume(pending, bad as Answer, [human], CONTEXT)).rejects.toThrow("Invalid review: answer");
		}
		expect(human.answers).toEqual([undefined]);
	});

	it.each<Answer>([
		{ choice: "approve" },
		{ choice: "deny" },
		{ choice: "deny", text: "not now" },
		{ unanswered: "dismissed" },
		{ unanswered: "nobody" },
	])("gives the answer %j to the stage that requested approval", async (answer) => {
		const human = asker("human");
		await resume(await waitingAt([human]), answer, [human], CONTEXT);
		expect(human.answers).toEqual([undefined, answer]);
	});

	it("skips completed stages even when their order changes after a pause", async () => {
		const first = stage("first", { outcome: "pass" });
		const human = asker("human");
		const pending = await waitingAt([first, human]);
		await resume(pending, { unanswered: "nobody" }, [human, first], CONTEXT);
		expect(first.saw).toHaveLength(1);
	});

	it("hands each stage what earlier stages did, in order", async () => {
		const human = stage("human", { outcome: "deny", reason: "too risky" });

		const reviewed = await review(
			REQUEST,
			[
				stage("classifier", { outcome: "pass", data: { risk: "critical" } }),
				stage("quiet", { outcome: "pass" }),
				human,
			],
			CONTEXT,
		);

		const earlier = [
			{ stage: "classifier", outcome: { outcome: "pass", data: { risk: "critical" } } },
			{ stage: "quiet", outcome: { outcome: "pass" } },
		];
		expect(human.saw).toEqual([earlier]);
		expect(reviewed).toEqual({
			request: REQUEST,
			steps: [...earlier, { stage: "human", outcome: { outcome: "deny", reason: "too risky" } }],
			status: "denied",
			by: "human",
			reason: "too risky",
		});
	});

	it("approves with the access the deciding stage gave, and records what that stage left", async () => {
		const verdict = { risk_level: "low" };
		const approval = { outcome: "approve", access: SANDBOX, reason: "fine", data: verdict } as const;

		expect(await review(REQUEST, [stage("model", approval)], CONTEXT)).toEqual({
			request: REQUEST,
			steps: [{ stage: "model", outcome: approval }],
			status: "approved",
			by: "model",
			access: SANDBOX,
			reason: "fine",
		});
	});

	it.each<ReviewRequest["action"]>([
		{ kind: "run", command: "git push", cwd: "/repo" },
		{ kind: "read", path: "/etc/hosts" },
		{ kind: "write", path: "/etc/hosts", content: "+" },
		{ kind: "edit", path: "/etc/hosts", edits: [{ oldText: "a", newText: "b" }] },
	])("reviews a host request for a $kind, which the sandbox stage never approves", async (action) => {
		const request: ReviewRequest = { action, access: HOST };
		const human = stage("human", { outcome: "approve", access: HOST, reason: "ok" });

		const reviewed = await review(request, [sandbox(), human], CONTEXT);

		expect(human.saw).toEqual([[{ stage: "sandbox", outcome: { outcome: "pass" } }]]);
		expect(reviewed).toMatchObject({ request, status: "approved", by: "human", access: HOST });
		expect(JSON.parse(JSON.stringify(reviewed))).toEqual(reviewed);
		expect(await review(request, [sandbox()], CONTEXT)).toMatchObject({ status: "denied", by: "pipeline" });
	});

	it("approves the host for a sandbox request when the deciding stage gave it", async () => {
		const trusted = stage("rules", { outcome: "approve", access: HOST, reason: "matches rule docker" });

		expect(await review(REQUEST, [trusted, sandbox()], CONTEXT)).toMatchObject({
			request: { access: SANDBOX },
			status: "approved",
			by: "rules",
			access: HOST,
		});
	});

	it.each([
		["a bare grant, as an older release took", NO_GRANTS],
		["no access", undefined],
		["a mode alone as text", "host"],
		["an unknown mode", { mode: "root" }],
		["a sandbox with no grant", { mode: "sandbox" }],
		["a host with a grant", { mode: "host", grant: NO_GRANTS }],
		["a grant with a flag missing", { mode: "sandbox", grant: { network: false, read: [], write: [] } }],
		["a grant path that is no string", { mode: "sandbox", grant: { ...NO_GRANTS, read: [7] } }],
	])("rejects %s before asking a reviewer, at the start and when resuming", async (_what, access) => {
		const human = asker("human");
		const pending = await waitingAt([human]);
		const malformed = { ...REQUEST, access } as ReviewRequest;

		await expect(review(malformed, [human], CONTEXT)).rejects.toThrow("Invalid review: review.request.access");
		await expect(resume({ ...pending, request: malformed }, { choice: "approve" }, [human], CONTEXT)).rejects.toThrow(
			"Invalid review: review.request.access",
		);
		expect(human.answers).toEqual([undefined]);
	});

	it.each([
		["a bare grant", NO_GRANTS],
		["an unknown mode", { mode: "root" }],
		["a host with a grant", { mode: "host", grant: NO_GRANTS }],
	])("fails the stage that approves %s, and denies", async (_what, access) => {
		const approval = { outcome: "approve", access, reason: "ok" } as Reply;

		expect(await review(REQUEST, [stage("model", approval)], CONTEXT)).toMatchObject({
			status: "denied",
			by: "model",
			failed: true,
			reason: expect.stringContaining("review.steps.outcome.access"),
		});
	});

	it("gives every stage the context of the call", async () => {
		const seen: unknown[] = [];
		const watcher: Stage<ReviewContext & { session: string }> = {
			id: "watcher",
			onError: "deny",
			advisory: false,
			review: (_request, _steps, context) => {
				seen.push(context);
				return { outcome: "pass" };
			},
		};
		const context = { policy: POLICY, session: "one" };

		const reviewed = await review(REQUEST, [watcher, sandbox()], context);

		expect(seen).toEqual([context]);
		expect(reviewed.status).toBe("approved");
		expect(JSON.stringify(reviewed)).not.toContain("session");
	});

	it("keeps its own copy of the access a request and an approval name", async () => {
		const asked = { network: false, unixSockets: false, read: ["/data"], write: [] as string[] };
		const given = { network: true, unixSockets: false, read: ["/data"], write: [] as string[] };
		const access: Access = { mode: "sandbox", grant: asked };
		const granted: Access = { mode: "sandbox", grant: given };

		const reviewed = await review(
			{ ...REQUEST, access },
			[stage("human", { outcome: "approve", access: granted, reason: "ok" })],
			CONTEXT,
		);
		asked.read.push("/later");
		given.write.push("/later");
		Object.assign(access, HOST);
		Object.assign(granted, HOST);

		const kept = { mode: "sandbox", grant: { network: true, unixSockets: false, read: ["/data"], write: [] } };
		expect(reviewed).toMatchObject({
			request: { access: { mode: "sandbox", grant: { ...kept.grant, network: false } } },
			steps: [{ outcome: { access: kept } }],
			access: kept,
		});

		const host: Access = { mode: "host" };
		const onHost = await review(
			{ ...REQUEST, access: host },
			[stage("human", { outcome: "approve", access: host, reason: "ok" })],
			CONTEXT,
		);
		Object.assign(host, SANDBOX);

		expect(onHost).toEqual({
			request: { ...REQUEST, access: HOST },
			steps: [{ stage: "human", outcome: { outcome: "approve", access: HOST, reason: "ok" } }],
			status: "approved",
			by: "human",
			access: HOST,
			reason: "ok",
		});
	});

	it("is a JSON value in every status", async () => {
		const reviews = await Promise.all([
			review(REQUEST, [sandbox()], CONTEXT),
			review(REQUEST, [], CONTEXT),
			review(REQUEST, [asker("human")], CONTEXT),
		]);
		const stored: Json = reviews;

		expect(reviews.map((reviewed) => reviewed.status)).toEqual(["approved", "denied", "waiting"]);
		expect(JSON.parse(JSON.stringify(stored))).toEqual(reviews);
	});

	it("denies when no stage decides", async () => {
		expect(await review(REQUEST, [stage("rules", { outcome: "pass" })], CONTEXT)).toMatchObject({
			status: "denied",
			by: "pipeline",
			reason: "No reviewer approved the request.",
		});
	});

	it("records an advisory stage's verdict and keeps going", async () => {
		const opinion = { outcome: "deny", reason: "looks risky" } as const;

		const reviewed = await review(
			REQUEST,
			[
				stage("model", opinion, { advisory: true }),
				stage("human", { outcome: "approve", access: SANDBOX, reason: "approved by user" }),
			],
			CONTEXT,
		);

		expect(reviewed.steps[0]).toEqual({ stage: "model", outcome: opinion, advisory: true });
		expect(reviewed).toMatchObject({ status: "approved", by: "human" });
	});

	it("denies when a stage fails, and never reaches the stages after it", async () => {
		const human = stage("human", { outcome: "approve", access: SANDBOX, reason: "ok" });

		expect(await review(REQUEST, [stage("model", fails), human], CONTEXT)).toEqual({
			request: REQUEST,
			steps: [{ stage: "model", outcome: { outcome: "deny", reason: "model timed out" }, failed: true }],
			status: "denied",
			by: "model",
			reason: "The stage failed: model timed out",
			failed: true,
		});
		expect(human.saw).toEqual([]);
	});

	it("names the stages that failed when nobody decided after them", async () => {
		expect(
			await review(REQUEST, [stage("model", fails, { onError: "pass" }), stage("human", { outcome: "pass" })], CONTEXT),
		).toMatchObject({
			steps: [
				{ stage: "model", outcome: { outcome: "pass", reason: "model timed out" }, failed: true },
				{ stage: "human", outcome: { outcome: "pass" } },
			],
			status: "denied",
			by: "pipeline",
			reason: "No reviewer approved the request. The model stage failed: model timed out.",
			failed: true,
		});
	});

	it("records the failure of an advisory stage and keeps going", async () => {
		const reviewed = await review(
			REQUEST,
			[
				stage("model", fails, { advisory: true }),
				stage("human", { outcome: "approve", access: SANDBOX, reason: "ok" }),
			],
			CONTEXT,
		);

		expect(reviewed.steps[0]).toEqual({
			stage: "model",
			outcome: { outcome: "pass", reason: "model timed out" },
			failed: true,
		});
		expect(reviewed).toMatchObject({ status: "approved", by: "human" });
	});
});

describe("a review that stops to request approval", () => {
	it("waits at the stage that requests approval, having run the stages before it and none after", async () => {
		const before = stage("rules", { outcome: "pass", data: "no rule matched" });
		const after = stage("model", { outcome: "deny", reason: "never reached" });

		const reviewed = await review(REQUEST, [before, asker("human"), after], CONTEXT);

		expect(reviewed).toEqual({
			request: REQUEST,
			steps: [{ stage: "rules", outcome: { outcome: "pass", data: "no rule matched" } }],
			status: "waiting",
			stage: "human",
		});
		expect(after.saw).toEqual([]);
	});

	it("gives the answer to the stage that asked, and ends there when that stage decides", async () => {
		const before = stage("rules", { outcome: "pass" });
		const human = asker("human");
		const after = stage("model", { outcome: "deny", reason: "never reached" });
		const stages = [before, human, after];

		const reviewed = await resume(await waitingAt(stages), { choice: "approve" }, stages, CONTEXT);

		expect(reviewed).toMatchObject({ status: "approved", by: "human", access: SANDBOX, reason: "the user approved" });
		expect(reviewed.steps.map((step) => step.stage)).toEqual(["rules", "human"]);
		expect(human.answers).toEqual([undefined, { choice: "approve" }]);
		expect(before.saw).toHaveLength(1);
		expect(after.saw).toEqual([]);
	});

	it("resumes under the context of the resuming call, not the one the review started under", async () => {
		const policies: Policy[] = [];
		const human: Stage = {
			id: "human",
			onError: "deny",
			advisory: false,
			review: (_request, _steps, { policy }, answer) => {
				policies.push(policy);
				return answer === undefined ? { outcome: "request-approval" } : { outcome: "pass" };
			},
		};
		const later: Policy = { ...POLICY, network: true };

		const waiting = await review(REQUEST, [human], CONTEXT);
		if (waiting.status !== "waiting") throw new Error(waiting.status);
		await resume(waiting, { choice: "approve" }, [human], { policy: later });

		expect(policies).toEqual([POLICY, later]);
	});

	it("lets the stages after decide when the stage that asked passes on its answer", async () => {
		const after = stage("model", { outcome: "approve", access: SANDBOX, reason: "low risk" });
		const stages = [asker("human"), after];

		const reviewed = await resume(await waitingAt(stages), { unanswered: "nobody" }, stages, CONTEXT);

		expect(reviewed).toMatchObject({ status: "approved", by: "model" });
		expect(after.saw).toEqual([[{ stage: "human", outcome: { outcome: "pass", reason: "Nobody could be asked." } }]]);
	});

	it("resumes a waiting review that was stored as JSON and read back", async () => {
		const stages = [stage("rules", { outcome: "pass", data: { matched: [] } }), asker("human")];
		const stored = JSON.stringify(await waitingAt(stages));

		const reviewed = await resume(JSON.parse(stored) as Waiting, { choice: "deny", text: "not now" }, stages, CONTEXT);

		expect(reviewed).toEqual({
			request: REQUEST,
			steps: [
				{ stage: "rules", outcome: { outcome: "pass", data: { matched: [] } } },
				{ stage: "human", outcome: { outcome: "deny", reason: "not now" } },
			],
			status: "denied",
			by: "human",
			reason: "not now",
		});
	});

	it("records an advisory stage's answer as advice, and lets the stages after decide", async () => {
		const after = stage("model", { outcome: "deny", reason: "too risky" });
		const stages = [asker("human", { advisory: true }), after];

		const reviewed = await resume(await waitingAt(stages), { choice: "approve" }, stages, CONTEXT);

		expect(reviewed.steps[0]).toMatchObject({ stage: "human", outcome: { outcome: "approve" }, advisory: true });
		expect(reviewed).toMatchObject({ status: "denied", by: "model" });
	});

	it("rejects a missing waiting stage without replaying any stage", async () => {
		const waiting = await waitingAt([stage("rules", { outcome: "pass" }), asker("human")]);
		const rules = stage("rules", { outcome: "pass" });
		await expect(resume(waiting, { choice: "approve" }, [rules], CONTEXT)).rejects.toThrow(
			"Cannot resume review because stage human is missing.",
		);
		expect(rules.saw).toEqual([]);
	});
});

it.each<["edit" | "read" | "write", Grant]>([
	["edit", { network: false, unixSockets: true, read: [], write: ["/file"] }],
	["edit", { network: false, unixSockets: false, read: ["/file"], write: [] }],
	["read", { network: true, unixSockets: false, read: ["/file"], write: [] }],
	["read", { network: false, unixSockets: false, read: [], write: ["/file"] }],
	["write", { network: false, unixSockets: false, read: [], write: ["/other"] }],
	["write", { network: false, unixSockets: false, read: ["/other"], write: ["/file"] }],
])("rejects a mismatched %s escalation before asking a reviewer", async (kind, access) => {
	const human = asker("human");
	const request: ReviewRequest = {
		action:
			kind === "edit"
				? { kind, path: "/file", edits: [{ oldText: "a", newText: "b" }] }
				: { kind, path: "/file", content: "+" },
		access: { mode: "sandbox", grant: access },
	};
	await expect(review(request, [human], CONTEXT)).rejects.toThrow("access");
	expect(human.saw).toEqual([]);
});

it("requires review for Unix sockets alone even after a JSON round trip", async () => {
	const plain = JSON.parse(JSON.stringify(REQUEST)) as ReviewRequest;
	expect((await review(plain, [sandbox()], CONTEXT)).status).toBe("approved");
	const sockets: ReviewRequest = { ...plain, access: { mode: "sandbox", grant: { ...NO_GRANTS, unixSockets: true } } };
	expect((await review(sockets, [sandbox()], CONTEXT)).status).toBe("denied");
});
