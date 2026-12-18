import { NO_GRANTS, type Policy } from "../../engine/index.ts";
import { sandbox } from "./sandbox.ts";
import { describe, expect, it } from "vitest";
import {
	type Answer,
	type Ask,
	type Json,
	type Outcome,
	type ReviewContext,
	type ReviewRequest,
	resume,
	review,
	type Stage,
	type Step,
	type Waiting,
} from "./review.ts";

const REQUEST: ReviewRequest = {
	action: { kind: "run", command: "git push", cwd: "/repo" },
	access: NO_GRANTS,
};
const POLICY: Policy = { network: false, unixSockets: false, paths: [] };
const CONTEXT: ReviewContext = { policy: POLICY };
type Reply = Outcome | Ask;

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

const QUESTION = {
	prompt: "Run this command?",
	choices: [
		{ id: "yes", label: "Yes" },
		{ id: "no", label: "No" },
	],
};

/** A stage that asks, then approves a yes, passes when nobody answered, and denies anything else. */
const asker = (id: string, options: Partial<Stage> = {}) =>
	stage(
		id,
		(answer) => {
			if (answer === undefined) return { outcome: "ask", question: QUESTION };
			if ("unanswered" in answer) return { outcome: "pass", reason: "Nobody could be asked." };
			return answer.choice === "yes"
				? { outcome: "approve", access: NO_GRANTS, reason: "the user said yes" }
				: { outcome: "deny", reason: answer.text ?? "the user said no" };
		},
		options,
	);

it("rejects ambiguous stage IDs before asking or delivering a saved answer", async () => {
	const first = asker("reviewer");
	const other = asker("reviewer");
	const pending = await waitingAt([first]);
	await expect(review(REQUEST, [first, other], CONTEXT)).rejects.toThrow("unique ID");
	await expect(resume(pending, { choice: "yes" }, [other, first], CONTEXT)).rejects.toThrow("unique ID");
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
		for (const bad of [null, "yes", { choice: "yes", unanswered: "nobody" }, { choice: "no", text: 5 }] as unknown[]) {
			await expect(resume(pending, bad as Answer, [human], CONTEXT)).rejects.toThrow(/answer/);
		}
		expect(human.answers).toEqual([undefined]);
	});

	it("never passes an unlisted or missing choice to the reviewer", async () => {
		const human = asker("human");
		const waiting = await waitingAt([human]);
		for (const answer of [{ choice: "typo" }, {}, { text: "maybe" }]) {
			await expect(resume(waiting, answer, [human], CONTEXT)).rejects.toThrow("choices offered");
		}
		expect(human.answers).toEqual([undefined]);
	});

	it("accepts text for questions without choices", async () => {
		const text = stage("text", (answer) =>
			answer === undefined ? { outcome: "ask", question: { prompt: "Why?", choices: [] } } : { outcome: "pass" },
		);
		const pending = await waitingAt([text]);
		await expect(resume(pending, { choice: "approve" }, [text], CONTEXT)).rejects.toThrow("text answer");
		await resume(pending, { text: "details" }, [text], CONTEXT);
		expect(text.answers).toEqual([undefined, { text: "details" }]);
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
		const approval = { outcome: "approve", access: NO_GRANTS, reason: "fine", data: verdict } as const;

		expect(await review(REQUEST, [stage("model", approval)], CONTEXT)).toEqual({
			request: REQUEST,
			steps: [{ stage: "model", outcome: approval }],
			status: "approved",
			by: "model",
			access: NO_GRANTS,
			reason: "fine",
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
		const access = { network: false, unixSockets: false, read: ["/data"], write: [] as string[] };
		const granted = { network: true, unixSockets: false, read: ["/data"], write: [] as string[] };

		const reviewed = await review(
			{ ...REQUEST, access },
			[stage("human", { outcome: "approve", access: granted, reason: "ok" })],
			CONTEXT,
		);
		access.read.push("/later");
		granted.write.push("/later");

		expect(reviewed).toMatchObject({
			request: { access: { read: ["/data"], write: [] } },
			steps: [{ outcome: { access: { network: true, read: ["/data"], write: [] } } }],
			access: { network: true, read: ["/data"], write: [] },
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
				stage("human", { outcome: "approve", access: NO_GRANTS, reason: "approved by user" }),
			],
			CONTEXT,
		);

		expect(reviewed.steps[0]).toEqual({ stage: "model", outcome: opinion, advisory: true });
		expect(reviewed).toMatchObject({ status: "approved", by: "human" });
	});

	it("denies when a stage fails, and never reaches the stages after it", async () => {
		const human = stage("human", { outcome: "approve", access: NO_GRANTS, reason: "ok" });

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
				stage("human", { outcome: "approve", access: NO_GRANTS, reason: "ok" }),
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

describe("a review that stops at a question", () => {
	it("waits at the stage that asks, having run the stages before it and none after", async () => {
		const before = stage("rules", { outcome: "pass", data: "no rule matched" });
		const after = stage("model", { outcome: "deny", reason: "never reached" });

		const reviewed = await review(REQUEST, [before, asker("human"), after], CONTEXT);

		expect(reviewed).toEqual({
			request: REQUEST,
			steps: [{ stage: "rules", outcome: { outcome: "pass", data: "no rule matched" } }],
			status: "waiting",
			stage: "human",
			question: QUESTION,
		});
		expect(after.saw).toEqual([]);
	});

	it("gives the answer to the stage that asked, and ends there when that stage decides", async () => {
		const before = stage("rules", { outcome: "pass" });
		const human = asker("human");
		const after = stage("model", { outcome: "deny", reason: "never reached" });
		const stages = [before, human, after];

		const reviewed = await resume(await waitingAt(stages), { choice: "yes" }, stages, CONTEXT);

		expect(reviewed).toMatchObject({ status: "approved", by: "human", access: NO_GRANTS, reason: "the user said yes" });
		expect(reviewed.steps.map((step) => step.stage)).toEqual(["rules", "human"]);
		expect(human.answers).toEqual([undefined, { choice: "yes" }]);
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
				return answer === undefined ? { outcome: "ask", question: QUESTION } : { outcome: "pass" };
			},
		};
		const later: Policy = { ...POLICY, network: true };

		const waiting = await review(REQUEST, [human], CONTEXT);
		if (waiting.status !== "waiting") throw new Error(waiting.status);
		await resume(waiting, { choice: "yes" }, [human], { policy: later });

		expect(policies).toEqual([POLICY, later]);
	});

	it("lets the stages after decide when the stage that asked passes on its answer", async () => {
		const after = stage("model", { outcome: "approve", access: NO_GRANTS, reason: "low risk" });
		const stages = [asker("human"), after];

		const reviewed = await resume(await waitingAt(stages), { unanswered: "nobody" }, stages, CONTEXT);

		expect(reviewed).toMatchObject({ status: "approved", by: "model" });
		expect(after.saw).toEqual([[{ stage: "human", outcome: { outcome: "pass", reason: "Nobody could be asked." } }]]);
	});

	it("resumes a waiting review that was stored as JSON and read back", async () => {
		const stages = [stage("rules", { outcome: "pass", data: { matched: [] } }), asker("human")];
		const stored = JSON.stringify(await waitingAt(stages));

		const reviewed = await resume(JSON.parse(stored) as Waiting, { choice: "no", text: "not now" }, stages, CONTEXT);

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

		const reviewed = await resume(await waitingAt(stages), { choice: "yes" }, stages, CONTEXT);

		expect(reviewed.steps[0]).toMatchObject({ stage: "human", outcome: { outcome: "approve" }, advisory: true });
		expect(reviewed).toMatchObject({ status: "denied", by: "model" });
	});

	it("rejects a missing waiting stage without replaying any stage", async () => {
		const waiting = await waitingAt([stage("rules", { outcome: "pass" }), asker("human")]);
		const rules = stage("rules", { outcome: "pass" });
		await expect(resume(waiting, { choice: "yes" }, [rules], CONTEXT)).rejects.toThrow(
			"Cannot resume review because stage human is missing.",
		);
		expect(rules.saw).toEqual([]);
	});
});

it.each([
	["edit", { network: false, unixSockets: true, read: [], write: ["/file"] }],
	["edit", { network: false, unixSockets: false, read: ["/file"], write: [] }],
	["read", { network: true, unixSockets: false, read: ["/file"], write: [] }],
	["read", { network: false, unixSockets: false, read: [], write: ["/file"] }],
	["write", { network: false, unixSockets: false, read: [], write: ["/other"] }],
	["write", { network: false, unixSockets: false, read: ["/other"], write: ["/file"] }],
] as const)("rejects a mismatched %s escalation before asking a reviewer", async (kind, access) => {
	const human = asker("human");
	const request: ReviewRequest = {
		action:
			kind === "edit"
				? { kind, path: "/file", edits: [{ oldText: "a", newText: "b" }] }
				: { kind, path: "/file", content: "+" },
		access,
	};
	await expect(review(request, [human], CONTEXT)).rejects.toThrow("access");
	expect(human.saw).toEqual([]);
});

it("requires review for Unix sockets alone even after a JSON round trip", async () => {
	const plain = JSON.parse(JSON.stringify(REQUEST)) as ReviewRequest;
	expect((await review(plain, [sandbox()], CONTEXT)).status).toBe("approved");
	const sockets = { ...plain, access: { ...NO_GRANTS, unixSockets: true } };
	expect((await review(sockets, [sandbox()], CONTEXT)).status).toBe("denied");
});
