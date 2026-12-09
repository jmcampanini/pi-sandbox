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
import { arr, bool, obj, oneOf, opt, str, union } from "@earendil-works/pi-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Engine, findEngine, inShell, run } from "../../src/engine/index.ts";
import {
	approvedLaunch,
	bashRequest,
	denialText,
	newSession,
	openSandbox,
	readSettings,
	type Settings,
} from "../../src/index.ts";
import {
	type Answer,
	buildStages,
	humanStage,
	type Review,
	resume,
	review,
	type ReviewOf,
	type StageType,
	type Waiting,
} from "../../src/pipeline/index.ts";

const context = BACKGROUND_CONTEXT;
const found = findEngine([process.cwd(), realpathSync(tmpdir())]);
const noSandbox = "problem" in found;

/** How many times each counted stage ran, by its name. */
const ran = new Map<string, number>();

/** A stage type of the host's own: it counts its runs, and passes unless its settings say it approves. */
const countedStage: StageType<{ name: string; approves: boolean }> = {
	type: "counted",
	fields: ["name", "approves"],
	read: ({ name, approves }) => ({ name: String(name), approves: approves === true }),
	build:
		({ name, approves }) =>
		(request) => {
			ran.set(name, (ran.get(name) ?? 0) + 1);
			return approves
				? {
						outcome: "approve",
						access: request.tool === "bash" ? (request.escalation?.access ?? "sandbox") : "full",
						reason: `${name} approved`,
					}
				: { outcome: "pass" };
		},
};
const STAGE_TYPES = [humanStage, countedStage];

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
			access: union([oneOf(["full"]), obj({ network: opt(bool()), write: opt(arr(str())), read: opt(arr(str())) })]),
		}),
	),
});

/** One wait to a key, so a question asked after another gets a key of its own. */
const keyOf = (waiting: ReviewOf<Waiting>): string => `${waiting.state.stage}-${waiting.steps.length}`;

/**
 * A `bash` tool as a pi-durable app would write it on the library: it reviews the call, parks on a signal when a
 * stage asks, and runs the command in the sandbox once the review approves it.
 */
function sandboxedBash(settings: Settings, cwd: string, engine: Engine) {
	return defineTool<typeof parameters, Review, Review>({
		name: "bash",
		description: "Run a shell command in the sandbox",
		parameters,
		async execute(args, api, context) {
			const sandbox = openSandbox(
				settings,
				newSession(),
				{ cwd, home: homedir() },
				{ protected: [], engine: () => engine },
			);
			if ("problem" in sandbox) throw new Error(`Nothing runs: ${sandbox.problem}`);
			const stages = buildStages(settings.stages, STAGE_TYPES, {});

			let reviewed: Review;
			if (api.checkpoint === undefined) {
				const escalation = args.escalation;
				reviewed = await review(
					bashRequest(sandbox, { callId: api.callId, command: args.command, escalation }),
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

			const { launch } = approvedLaunch(sandbox, { ...reviewed, state }, inShell(args.command));
			try {
				const { exitCode } = await run(launch, { cwd, onOutput: (data) => api.output(data) });
				return { isError: exitCode !== 0, details: reviewed };
			} finally {
				launch.cleanUp();
			}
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
		// The default sandbox can write to /tmp, so the folder a call must ask for is made outside it.
		const scratch = join(realpathSync(process.cwd()), ".sandbox");
		mkdirSync(scratch, { recursive: true });
		outside = mkdtempSync(join(scratch, "pi-durable-outside-"));
	});
	afterEach(() => {
		rmSync(project, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
	});

	/** A harness whose model calls `bash` once with `call` and then answers, over storage that outlives the harness. */
	function app(stages: unknown[]) {
		if ("problem" in found) throw new Error(found.problem);
		const settings = readSettings({ stages }, { cwd: project, home: homedir() }, { stageTypes: STAGE_TYPES });
		const results: ToolExecutionResult[] = [];
		const registry = createRegistry();
		registry.install(
			defineExtension({
				name: "sandbox",
				tools: [sandboxedBash(settings, project, found)],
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
		// Storage on disk, opened again for each harness, so a second harness has only what the first one stored.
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
	const HUMAN_IN_THE_MIDDLE = [
		{ id: "before", type: "counted", name: "before" },
		{ type: "human" },
		{ id: "after", type: "counted", name: "after", approves: true },
	];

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
