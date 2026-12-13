import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	createRegistry,
	defineExtension,
	defineSignal,
	defineTool,
	Harness,
	hook,
	LiveDoc,
	type ToolExecutionResult,
	type SubmissionId,
	type TaskId,
	type ToolSlot,
	ToolTask,
} from "@earendil-works/pi-durable";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import { arr, bool, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Engine, findEngine, resolvePolicy } from "../../src/engine/index.ts";
import {
	additionalAccess,
	execute,
	run,
	denialText,
	human,
	type Stage,
	type Review,
	type ReviewOf,
	type Waiting,
	review,
	resume,
} from "../../src/index.ts";
import { type Answer } from "../../src/pipeline/index.ts";
const context = BACKGROUND_CONTEXT;
const found = findEngine([process.cwd(), realpathSync(tmpdir())]);
const noSandbox = "problem" in found;

/** How many times each counted stage ran, by its name. */
const ran = new Map<string, number>();

function counted(id: string, approves = false): Stage {
	return {
		id,
		onError: "deny",
		advisory: false,
		review(request) {
			ran.set(id, (ran.get(id) ?? 0) + 1);
			return approves ? { outcome: "approve", access: request.access, reason: id + " approved" } : { outcome: "pass" };
		},
	};
}
/** What whoever shows the question sends back. */
const Answered = defineSignal({
	name: "sandbox.answered",
	version: 1,
	schema: obj({ choice: opt(str()), text: opt(str()), unanswered: opt(oneOf(["dismissed", "nobody"])) }),
});

const parameters = obj({
	command: str(),
	escalation: opt(
		obj({
			reason: str(),
			access: obj({ network: opt(bool()), write: opt(arr(str())), read: opt(arr(str())) }),
		}),
	),
});

/** One wait to a key, so a question asked after another gets a key of its own. */
const keyOf = (waiting: ReviewOf<Waiting>): string => `${waiting.state.stage}-${waiting.steps.length}`;

/**
 * A `bash` tool as a pi-durable app would write it on the library: it reviews the call, parks on a signal when a
 * stage asks, and runs the command in the sandbox once the review approves it.
 */
function sandboxedBash(stages: Stage[], cwd: string, engine: Engine) {
	return defineTool<typeof parameters, Review, Review>({
		name: "bash",
		description: "Run a shell command in the sandbox",
		parameters,
		async execute(args, api, context) {
			const policy = { network: false, paths: [{ path: cwd, mode: "write" as const }] };
			const where = { cwd, home: homedir() };
			let reviewed: Review;
			if (api.checkpoint === undefined) {
				const asked = args.escalation?.access;
				const access = additionalAccess(
					resolvePolicy(policy, "sandbox", where),
					{ read: asked?.read ?? [], write: asked?.write ?? [], network: asked?.network ?? false },
					engine,
				);
				reviewed = await review(
					{
						id: api.callId,
						action: { kind: "run", command: args.command, cwd },
						access,
						...(args.escalation ? { reason: args.escalation.reason } : {}),
					},
					stages,
				);
			} else {
				const { state } = api.checkpoint;
				if (state.is !== "waiting") throw new Error("The call parked on a review that was not waiting.");
				const waiting = { ...api.checkpoint, state };
				const signal = await api.readSignal(Answered, keyOf(waiting), context);
				reviewed = await resume(
					waiting,
					signal?.kind === "value" ? answerOf(signal.value) : { unanswered: "nobody" },
					stages,
				);
			}

			const { state } = reviewed;
			if (state.is === "waiting") {
				await api.details(reviewed, context);
				return { kind: "sleep", checkpoint: reviewed, signals: [Answered.key(keyOf({ ...reviewed, state }))] };
			}
			if (state.is === "denied") {
				return {
					output: [{ type: "text", text: denialText({ ...reviewed, state }) }],
					isError: true,
					details: reviewed,
				};
			}

			const { exitCode } = await execute(policy, { ...reviewed, state }, run(args.command, { cwd }), {
				engine,
				onOutput: (data) => api.output(data),
			});
			return { isError: exitCode !== 0, details: reviewed };
		},
	});
}

function answerOf(value: { choice?: string; text?: string; unanswered?: "dismissed" | "nobody" }): Answer {
	if (value.unanswered !== undefined) return { unanswered: value.unanswered };
	return {
		...(value.choice === undefined ? {} : { choice: value.choice }),
		...(value.text === undefined ? {} : { text: value.text }),
	};
}

describe.skipIf(noSandbox)("the library inside a pi-durable harness", () => {
	let project: string;
	let outside: string;

	beforeEach(() => {
		ran.clear();
		project = realpathSync(mkdtempSync(join(tmpdir(), "sandbox-pi-durable-")));
		const scratch = join(realpathSync(process.cwd()), ".sandbox");
		mkdirSync(scratch, { recursive: true });
		outside = mkdtempSync(join(scratch, "pi-durable-outside-"));
	});
	afterEach(() => {
		rmSync(project, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
	});

	/** A harness whose model calls `bash` once with `call` and then answers, over storage that outlives the harness. */
	function app(stages: Stage[]) {
		if ("problem" in found) throw new Error(found.problem);
		const results: ToolExecutionResult[] = [];
		const registry = createRegistry();
		registry.install(
			defineExtension({
				name: "sandbox",
				tools: [sandboxedBash(stages, project, found)],
				hooks: [
					hook(ToolTask, {
						afterTool: (_call, result) => {
							results.push(result);
							return undefined;
						},
					}),
				],
			}),
		);

		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		const stored = join(project, ".harness");
		const open = async () => Harness.open(await openNodeJsonlStorage(stored, context), { models, registry }, context);

		return {
			results,
			open,
			/** Sends a prompt that the model answers by calling `bash` with `call`. */
			send: async (harness: Harness, call: Parameters<typeof fauxToolCall>[1]): Promise<SubmissionId> => {
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("bash", call)], { stopReason: "toolUse" }),
					fauxAssistantMessage([fauxText("Done.")]),
				]);
				const model = faux.getModel();
				const conversation = await harness.root(context, {
					agent: { model: { provider: model.provider, modelId: model.id } },
				});
				return (await conversation.submit({ type: "input", content: "run it" }, context)).id;
			},
			/** Resolves once the prompt is answered. */
			settled: async (harness: Harness, submission: SubmissionId) =>
				(await harness.submission(submission, context))?.wait(context),
			/** The tool call once it is parked, as a host showing the conversation reads it. */
			parked: async (harness: Harness): Promise<ToolSlot & { taskId: TaskId }> => {
				const conversation = await harness.root(context);
				for (let tries = 0; tries < 200; tries++) {
					const slot = await conversation.commit(
						async (tx) => JSON.stringify((await tx.doc(LiveDoc, conversation.id)).tools?.[0] ?? null),
						context,
					);
					const read = JSON.parse(slot) as ToolSlot | null;
					if (read?.status === "sleeping" && read.taskId !== undefined) return { ...read, taskId: read.taskId };
					await sleep(20);
				}
				throw new Error("The call never parked.");
			},
		};
	}

	const escalated = () => ({
		command: `echo ran > ${join(outside, "ran.txt")} && cat ${join(outside, "ran.txt")}`,
		escalation: { reason: "the folder is outside the project", access: { write: [outside] } },
	});
	const HUMAN_IN_THE_MIDDLE = [counted("before"), human(), counted("after", true)];
	it("parks a call at a human stage in the middle, keeps the question across a restart, and runs the command once it is approved", async () => {
		const test = app(HUMAN_IN_THE_MIDDLE);
		const first = await test.open();
		const submission = await test.send(first, escalated());

		const parked = await test.parked(first);
		expect(parked).toMatchObject({
			name: "bash",
			status: "sleeping",
			details: {
				steps: [{ stage: "before", outcome: { outcome: "pass" } }],
				state: {
					is: "waiting",
					stage: "human",
					question: {
						prompt: `Run this command with the sandbox plus write ${outside}?`,
						choices: [
							{ id: "approve", label: "Approve" },
							{ id: "deny", label: "Deny" },
						],
					},
				},
			},
		});
		await first.close(context);

		const second = await test.open();
		const stillParked = await test.parked(second);
		expect(stillParked.taskId).toBe(parked.taskId);
		await second.signal(stillParked.taskId, Answered, "human-1", { choice: "approve" }, context);
		const settled = await test.settled(second, submission);
		await second.close(context);

		expect(settled?.status).toBe("done");
		expect(readFileSync(join(outside, "ran.txt"), "utf8")).toBe("ran\n");
		expect(test.results).toMatchObject([
			{ isError: false, details: { state: { is: "approved", by: "human", access: { write: [outside] } } } },
		]);
		expect(Object.fromEntries(ran)).toEqual({ before: 1 });
	});

	it("lets the stage after the human one decide when nobody answered", async () => {
		const test = app(HUMAN_IN_THE_MIDDLE);
		const harness = await test.open();
		const submission = await test.send(harness, escalated());

		const parked = await test.parked(harness);
		await harness.signal(parked.taskId, Answered, "human-1", { unanswered: "nobody" }, context);
		await test.settled(harness, submission);
		await harness.close(context);

		expect(test.results).toMatchObject([{ isError: false, details: { state: { is: "approved", by: "after" } } }]);
		expect(readFileSync(join(outside, "ran.txt"), "utf8")).toBe("ran\n");
		expect(Object.fromEntries(ran)).toEqual({ before: 1, after: 1 });
	});

	it("gives the model the note of a denial, and runs nothing", async () => {
		const test = app(HUMAN_IN_THE_MIDDLE);
		const harness = await test.open();
		const submission = await test.send(harness, escalated());

		const parked = await test.parked(harness);
		await harness.signal(parked.taskId, Answered, "human-1", { choice: "deny", text: "Not in that folder." }, context);
		await test.settled(harness, submission);
		await harness.close(context);

		expect(test.results).toMatchObject([
			{
				isError: true,
				output: [{ type: "text", text: expect.stringMatching(/^Denied by human\. Not in that folder\.\n/) }],
			},
		]);
		expect(() => readFileSync(join(outside, "ran.txt"))).toThrow(/ENOENT/);
		expect(Object.fromEntries(ran)).toEqual({ before: 1 });
	});
});
