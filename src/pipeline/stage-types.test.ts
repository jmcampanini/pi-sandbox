import { describe, expect, it } from "vitest";
import { ESCALATED, PLAIN } from "./fixtures.ts";
import { humanStage } from "./human.ts";
import { rulesStage } from "./rules.ts";
import { sandboxByDefaultStage } from "./sandbox-by-default.ts";
import { buildStages, type ReadContext, readStages, type StageType } from "./stage-types.ts";
import { string } from "./values.ts";

const TYPES = [sandboxByDefaultStage, rulesStage, humanStage];
const CONTEXT: ReadContext = { at: "sandbox.stages", path: (written) => ({ path: `/resolved/${written}` }) };

describe("readStages", () => {
	it("gives a stage its type as its id when it names none, and the defaults for what it leaves out", () => {
		expect(
			readStages([{ type: "sandbox-by-default" }, { id: "ask-me", type: "human", onError: "pass" }], TYPES, CONTEXT),
		).toEqual([
			{ id: "sandbox-by-default", type: "sandbox-by-default", onError: "deny", advisory: false, own: null },
			{ id: "ask-me", type: "human", onError: "pass", advisory: false, own: null },
		]);
	});

	it("has a rules stage resolve the paths its rules grant", () => {
		const [stage] = readStages(
			[{ type: "rules", rules: [{ words: ["npm", "ci"], outcome: "approve", access: { write: ["~/.npm"] } }] }],
			TYPES,
			CONTEXT,
		);

		expect(stage?.own).toEqual([
			{ words: ["npm", "ci"], outcome: "approve", access: { network: false, write: ["/resolved/~/.npm"], read: [] } },
		]);
	});

	it.each([
		[[], "sandbox.stages is empty, so nothing could ever be approved; list at least one stage"],
		[
			[{ type: "human" }, { type: "human" }],
			'sandbox.stages has two stages with the id "human"; give one of them an id of its own',
		],
		[[{ type: "slack" }], 'sandbox.stages[0].type must be "sandbox-by-default", "rules", or "human"'],
		[[{ type: "human", rules: [] }], 'sandbox.stages[0].rules belongs only on a "rules" stage'],
		[[{ type: "human", contextOnly: true }], "sandbox.stages[0].contextOnly is now called advisory; rename it"],
		[
			[{ type: "human", retries: 2 }],
			"sandbox.stages[0].retries is not a setting; the settings here are id, type, onError, advisory, rules",
		],
		[[{ type: "human", advisory: "yes" }], "sandbox.stages[0].advisory must be true or false, written without quotes"],
		[
			[{ type: "rules", rules: [{ words: ["rm"], outcome: "refuse" }] }],
			'sandbox.stages[0].rules[0].outcome must be "approve", "deny", or "helper"',
		],
	])("refuses %j", (raw, message) => {
		expect(() => readStages(raw, TYPES, CONTEXT)).toThrow(new Error(message));
	});
});

describe("buildStages", () => {
	it("builds each stage from its type, in the order the settings list them", async () => {
		const stages = buildStages(
			readStages(
				[
					{ id: "deny-force", type: "rules", rules: [{ words: ["git", "push", "--force"], outcome: "deny" }] },
					{ type: "sandbox-by-default" },
				],
				TYPES,
				CONTEXT,
			),
			TYPES,
			{},
		);

		expect(stages.map(({ id, onError, advisory }) => ({ id, onError, advisory }))).toEqual([
			{ id: "deny-force", onError: "deny", advisory: false },
			{ id: "sandbox-by-default", onError: "deny", advisory: false },
		]);
		expect(await stages[0]?.review({ ...PLAIN, command: "git push --force" }, [])).toMatchObject({ outcome: "deny" });
		expect(await stages[1]?.review(PLAIN, [])).toMatchObject({ outcome: "approve", access: "sandbox" });
	});

	it("reads and builds a stage type the host adds, with what the host gives it for the call", async () => {
		const quota: StageType<{ team: string }, { spent: (team: string) => number }> = {
			type: "quota",
			fields: ["team"],
			read: (fields, { at }) => ({ team: string(fields.team, `${at}.team`) }),
			build:
				({ team }, call) =>
				() =>
					call.spent(team) < 10 ? { outcome: "pass" } : { outcome: "deny", reason: `${team} has no escalations left` },
		};
		const types = [...TYPES, quota];
		const settings = readStages([{ type: "quota", team: "web" }], types, CONTEXT);

		const [stage] = buildStages(settings, types, { spent: () => 10 });

		expect(await stage?.review(ESCALATED, [])).toEqual({ outcome: "deny", reason: "web has no escalations left" });
		expect(() => readStages([{ type: "quota", team: 7 }], types, CONTEXT)).toThrow(
			new Error("sandbox.stages[0].team must be a string"),
		);
	});
});
