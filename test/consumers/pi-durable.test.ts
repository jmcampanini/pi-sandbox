import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	createRegistry,
	defineExtension,
	defineSignal,
	defineTask,
	Harness,
	type TaskId,
} from "@earendil-works/pi-durable";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import { obj, oneOf } from "@earendil-works/pi-schema";
import {
	APPROVE,
	DENY,
	NO_GRANTS,
	checkAccess,
	execute,
	human,
	parseReview,
	resume,
	review,
	sandbox,
	type Policy,
	type ReviewRequest,
	type Waiting,
} from "@jmcampanini/pi-sandbox/agent-kit";
import { expect, test } from "vitest";
import { engine, workspace } from "./fixture.ts";

const answer = defineSignal({ name: "answer", version: 1, schema: obj({ choice: oneOf([APPROVE, DENY]) }) });
type Checkpoint = { phase: "ask" } | { phase: "resume"; record: Waiting };

async function open(directory: string, policy: Policy) {
	const stages = [sandbox(), human()];
	const save = defineTask<ReviewRequest, Checkpoint, string>({
		name: "save",
		version: 1,
		initial: () => ({ phase: "ask" }),
		phases: {
			async ask(task, runtime, context) {
				const { action, access } = task.input;
				const check = await checkAccess(policy, action, access);
				if (check.status !== "needs-grant") throw new Error(check.status);
				const record = await review({ ...task.input, access: check.access }, stages, { policy });
				if (record.status !== "waiting") throw new Error(record.status);
				return runtime.commit(
					() => ({
						status: "sleeping",
						signals: [answer.key(String(task.id))],
						checkpoint: { phase: "resume", record },
					}),
					context,
				);
			},
			async resume(task, runtime, context) {
				const saved = parseReview(task.state.checkpoint.record);
				if (saved.status !== "waiting") throw new Error(saved.status);
				const signal = await runtime.readSignal(answer, String(task.id), context);
				if (signal?.kind !== "value") throw new Error("No answer");
				const record = await resume(saved, signal.value, stages, { policy });
				if (record.status !== "approved") throw new Error(record.status);
				const run = await execute(policy, record);
				const result = run.status === "refused" ? run.reason.code : run.status;
				return runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result } }), context);
			},
		},
		abort: (_task, runtime, context) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
	});
	const registry = createRegistry();
	registry.install(defineExtension({ name: "notes", tasks: [save] }));
	const storage = await openNodeJsonlStorage(directory, ctx);
	const harness = await Harness.open(storage, { registry, models: createModels() }, ctx);
	harness.resume();
	return { harness, save };
}

test.skipIf(!engine)(
	"pi-durable restores waiting reviews and execution respects locks added during the pause",
	async () => {
		const cwd = workspace();
		const directory = join(cwd, "session");
		const policy: Policy = { network: false, unixSockets: false, paths: [] };
		const note = join(cwd, "note");
		const locked = join(cwd, "locked");
		writeFileSync(locked, "original");
		const { harness, save } = await open(directory, policy);
		const pending = new Map<TaskId<string>, string>();
		try {
			const root = await harness.root(ctx);
			for (const [path, expected] of [
				[note, "completed"],
				[locked, "locked"],
			] as const) {
				const request: ReviewRequest = {
					action: { kind: "write", path, content: "approved" },
					access: { mode: "sandbox", grant: { ...NO_GRANTS, write: [path] } },
				};
				const id = await root.commit(
					(tx) => tx.createTask(save, request satisfies JsonValue, { ownership: { kind: "conversation" } }),
					ctx,
				);
				await expect.poll(async () => (await harness.getTask(id, ctx))?.state).toMatchObject({ status: "sleeping" });
				pending.set(id, expected);
			}
			expect(existsSync(note)).toBe(false);
			expect(readFileSync(locked, "utf8")).toBe("original");
		} finally {
			await harness.close(ctx);
		}
		const { harness: restored } = await open(directory, {
			...policy,
			paths: [{ path: locked, mode: "read", locked: true }],
		});
		try {
			for (const [id, expected] of pending) {
				expect(await restored.signal(id, answer, String(id), { choice: APPROVE }, ctx)).toBe("delivered");
				expect((await restored.waitForTask(id, ctx)).state.outcome).toEqual({
					status: "completed",
					result: expected,
				});
			}
			expect(readFileSync(note, "utf8")).toBe("approved");
			expect(readFileSync(locked, "utf8")).toBe("original");
		} finally {
			await restored.close(ctx);
		}
	},
);
