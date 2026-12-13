import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readSettings, sandboxEnabled } from "./settings.ts";

describe("readSettings", () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "sandbox-settings-where-")));
	const home = join(root, "home");
	const cwd = join(root, "project");
	const read = (settings: Record<string, unknown>, env: NodeJS.ProcessEnv = {}) =>
		readSettings(settings.sandbox, { cwd, home }, { env });

	const builtIn = (spelling: string, target: { path: string } | { unset: string }) => ({
		spelling,
		mode: "write",
		builtIn: true,
		target,
	});
	const DEFAULTS = {
		network: false,
		paths: [
			{ path: cwd, mode: "write" },
			{ path: realpathSync("/tmp"), mode: "write" },
		],
		entries: [
			builtIn(".", { path: cwd }),
			builtIn("/tmp", { path: realpathSync("/tmp") }),
			builtIn("$TMPDIR", { unset: "TMPDIR" }),
		],
		pins: [
			{ spelled: cwd, path: cwd },
			{ spelled: "/tmp", path: realpathSync("/tmp") },
		],
		stages: [
			{ id: "sandbox", type: "sandbox", onError: "deny", advisory: false },
			{ id: "human", type: "human", onError: "deny", advisory: false },
		],
	};

	beforeAll(() => {
		mkdirSync(cwd);
		mkdirSync(home);
		mkdirSync(join(root, "elsewhere"));
		symlinkSync(join(root, "elsewhere"), join(cwd, "linked"));
		symlinkSync(join(root, "elsewhere"), join(home, ".cache"));
	});
	afterAll(() => {
		rmSync(root, { recursive: true });
	});

	it("returns the defaults when there is no sandbox section: the folder and the temp folders writable, and nothing hidden", () => {
		expect(read({})).toEqual(DEFAULTS);
	});

	it("takes the switch without changing anything else", () => {
		expect(read({ sandbox: { enabled: false } })).toEqual(DEFAULTS);
	});

	it("rejects the old sandbox name, reviewer files, implicit access and full access", () => {
		for (const entry of [
			{ type: "sandbox-by-default" },
			{ type: "model", model: "test/id", files: [] },
			{ type: "rules", rules: [{ words: ["ls"], outcome: "approve" }] },
			{ type: "rules", rules: [{ words: ["ls"], outcome: "approve", access: "full" }] },
		]) {
			expect(() => read({ sandbox: { stages: [entry] } })).toThrow(/sandbox\.stages/);
		}
	});
	it("reads explicit model content and keeps slashes inside the model id", () => {
		expect(
			read({ sandbox: { stages: [{ type: "model", model: "openrouter/openai/model", content: ["rule"] }] } }).stages,
		).toEqual([
			{
				type: "model",
				id: "model",
				model: { provider: "openrouter", id: "openai/model" },
				onError: "deny",
				advisory: false,
				content: ["rule"],
			},
		]);
	});
	it("adds the paths the user names to the defaults, and lets one change a default however it is spelled", () => {
		const settings = read({
			sandbox: {
				paths: [
					{ path: "~/.npm", mode: "write" },
					{ path: "../shared", mode: "write" },
					{ path: realpathSync("/tmp"), mode: "read" },
					{ path: "~/.kube", mode: "deny" },
					{ path: join(home, ".kube"), mode: "deny" },
				],
			},
		});

		expect(settings.paths).toEqual([
			{ path: cwd, mode: "write" },
			{ path: join(home, ".npm"), mode: "write" },
			{ path: join(root, "shared"), mode: "write" },
			{ path: realpathSync("/tmp"), mode: "read" },
			{ path: join(home, ".kube"), mode: "deny" },
		]);
		expect(settings.entries.map((entry) => entry.spelling)).toEqual([
			".",
			"$TMPDIR",
			"~/.npm",
			"../shared",
			realpathSync("/tmp"),
			"~/.kube",
			join(home, ".kube"),
		]);
	});

	it("takes a folder written with a trailing slash as the folder", () => {
		expect(read({ sandbox: { paths: [{ path: "~/.npm/", mode: "write" }] } }).paths.at(-1)).toEqual({
			path: join(home, ".npm"),
			mode: "write",
		});
	});

	it("fills in the variables a path names, in a paths entry and in the paths a rule grants", () => {
		const env = { TMPDIR: join(root, "temp"), XDG_CACHE_HOME: join(home, "caches"), NAME: "pip" };
		const settings = read(
			{
				sandbox: {
					paths: [
						{ path: "$XDG_CACHE_HOME/${NAME}", mode: "write" },
						{ path: "$5 bills", mode: "read" },
					],
					stages: [
						{
							id: "mine",
							type: "rules",
							rules: [
								{
									words: ["pip"],
									outcome: "approve",
									access: { network: true, write: ["${XDG_CACHE_HOME}/wheels"], read: ["$XDG_CACHE_HOME"] },
								},
							],
						},
					],
				},
			},
			env,
		);

		expect(settings.paths).toEqual([
			{ path: cwd, mode: "write" },
			{ path: realpathSync("/tmp"), mode: "write" },
			{ path: join(root, "temp"), mode: "write" },
			{ path: join(home, "caches/pip"), mode: "write" },
			{ path: join(cwd, "$5 bills"), mode: "read" },
		]);
		expect(settings.stages[0]).toMatchObject({
			rules: [{ access: { write: [join(home, "caches/wheels")], read: [join(home, "caches")] } }],
		});
	});

	it("gives nothing for a path that names a variable which is not set or is empty, and keeps the entry to show", () => {
		const settings = read(
			{
				sandbox: {
					paths: [
						{ path: "$XDG_CACHE_HOME/pip", mode: "write" },
						{ path: "$EMPTY", mode: "deny" },
						{ path: "$constructor", mode: "read" },
					],
					stages: [
						{
							id: "mine",
							type: "rules",
							rules: [
								{ words: ["pip"], outcome: "approve", access: { network: false, write: ["$NOWHERE"], read: [] } },
							],
						},
					],
				},
			},
			{ EMPTY: "" },
		);

		expect(settings.paths).toEqual(DEFAULTS.paths);
		expect(settings.entries.slice(3)).toEqual([
			{ spelling: "$XDG_CACHE_HOME/pip", mode: "write", builtIn: false, target: { unset: "XDG_CACHE_HOME" } },
			{ spelling: "$EMPTY", mode: "deny", builtIn: false, target: { unset: "EMPTY" } },
			{ spelling: "$constructor", mode: "read", builtIn: false, target: { unset: "constructor" } },
		]);
		expect(settings.stages[0]).toMatchObject({ rules: [{ access: { write: [], read: [] } }] });
	});

	it("takes a ~ that a variable's value starts with as a name, so that it never opens the home folder", () => {
		expect(read({}, { TMPDIR: "~" }).paths.at(-1)).toEqual({ path: join(cwd, "~"), mode: "write" });
		expect(read({ sandbox: { paths: [{ path: "~/$NAME", mode: "deny" }] } }, { NAME: "~" }).paths.at(-1)).toEqual({
			path: join(home, "~"),
			mode: "deny",
		});
	});

	it("takes a built-in entry that leads through a replaceable link only once the user names the place it leads to", () => {
		mkdirSync(join(root, "real-temp"));
		symlinkSync(join(root, "real-temp"), join(home, "temp"));
		const env = { TMPDIR: join(home, "temp") };

		expect(() => read({}, env)).toThrow(
			`the built-in entry for $TMPDIR leads through the link ${join(home, "temp")}, which a command could point somewhere else; add an entry for ${join(root, "real-temp")} to sandbox.paths to say that this is the place it means`,
		);

		const vouched = read({ sandbox: { paths: [{ path: join(root, "real-temp"), mode: "write" }] } }, env);
		expect(vouched.paths.at(-1)).toEqual({ path: join(root, "real-temp"), mode: "write" });
	});

	it("asks for a built-in entry's link to be repaired when it points at nothing, since there is no place to name", () => {
		symlinkSync(join(root, "nowhere"), join(home, "broken-temp"));

		expect(() => read({}, { TMPDIR: join(home, "broken-temp") })).toThrow(
			`the built-in entry for $TMPDIR leads through the link ${join(home, "broken-temp")}, which points at nothing; repair the link or remove it`,
		);

		mkdirSync(join(root, "real-var"));
		symlinkSync(join(root, "real-var"), join(home, "var"));
		symlinkSync(join(root, "nowhere"), join(root, "real-var/temp"));

		expect(() => read({}, { TMPDIR: join(home, "var/temp") })).toThrow(
			`the built-in entry for $TMPDIR leads through the link ${join(root, "real-var/temp")}, which points at nothing; repair the link or remove it`,
		);
	});

	it("reads stages, fills in what a stage or rule leaves out, with its type as the id it leaves out, and makes the paths a rule grants absolute", () => {
		const settings = read({
			sandbox: {
				stages: [
					{
						id: "my-rules",
						type: "rules",
						rules: [
							{ words: ["gh", "pr", "view"], outcome: "approve", access: { network: true } },
							{ words: ["npm", "ci"], outcome: "approve", access: { write: ["~/.npm"], read: ["../tokens"] } },
							{ words: ["git", "push"], outcome: "approve", access: "sandbox" },
							{ words: ["git", "push", "--force"], outcome: "deny", reason: "Use --force-with-lease." },
							{ words: ["rm", "-rf", "/"], outcome: "deny" },
							{ words: ["head"], outcome: "helper" },
						],
					},
					{ type: "sandbox" },
					{ id: "ask-me", type: "human", onError: "pass", advisory: true },
				],
			},
		});

		expect(settings.stages).toEqual([
			{
				id: "my-rules",
				type: "rules",
				onError: "deny",
				advisory: false,
				rules: [
					{ words: ["gh", "pr", "view"], outcome: "approve", access: { network: true, write: [], read: [] } },
					{
						words: ["npm", "ci"],
						outcome: "approve",
						access: { network: false, write: [join(home, ".npm")], read: [join(root, "tokens")] },
					},
					{ words: ["git", "push"], outcome: "approve", access: "sandbox" },
					{ words: ["git", "push", "--force"], outcome: "deny", reason: "Use --force-with-lease." },
					{ words: ["rm", "-rf", "/"], outcome: "deny" },
					{ words: ["head"], outcome: "helper" },
				],
			},
			{ id: "sandbox", type: "sandbox", onError: "deny", advisory: false },
			{ id: "ask-me", type: "human", onError: "pass", advisory: true },
		]);
	});

	const stage = (rule: unknown) => ({ sandbox: { stages: [{ id: "r", type: "rules", rules: [rule] }] } });

	it.each([
		["a section that is not an object", { sandbox: "on" }, "sandbox must be an object"],
		["a mistyped setting", { sandbox: { network: "yes" } }, "sandbox.network must be true or false"],
		["old map syntax", { sandbox: { paths: { ".": "read" } } }, "sandbox.paths must be an array"],
		[
			"a path that leads through a link a command could replace",
			{ sandbox: { paths: [{ path: "~/.cache/pip", mode: "write" }] } },
			`sandbox.paths[0].path leads through the link ${join(home, ".cache")}, which a command could point somewhere else to move this access; name ${join(root, "elsewhere/pip")} instead`,
		],
		[
			"a rule's path that leads through a link a command could replace",
			stage({ words: ["ls"], outcome: "approve", access: { write: ["linked"] } }),
			`sandbox.stages[0].rules[0].access leads through the link ${join(cwd, "linked")}, which a command could point somewhere else`,
		],
		[
			"a path with an access that is none of the three",
			{ sandbox: { paths: [{ path: "~/.npm", mode: "rw" }] } },
			'sandbox.paths[0].mode must be "write", "read", or "deny", and it is "rw"',
		],
		[
			"one path spelled two ways with different access",
			{
				sandbox: {
					paths: [
						{ path: "~/.npm", mode: "write" },
						{ path: join(home, ".npm"), mode: "deny" },
					],
				},
			},
			`sandbox.paths contains conflicting entries for ${join(home, ".npm")}; keep one`,
		],
		[
			"a switch that is not true or false",
			{ sandbox: { enabled: "false" } },
			"sandbox.enabled must be true or false, written without quotes",
		],
		[
			"an unknown stage type",
			{ sandbox: { stages: [{ id: "a", type: "robot" }] } },
			'sandbox.stages[0].type must be "rules", "sandbox", "human", or "model"',
		],
		[
			"a model stage that names no model",
			{ sandbox: { stages: [{ id: "a", type: "model" }] } },
			'sandbox.stages[0].model must name the model that reviews, written provider/id, such as "openai/codex-auto-review"',
		],
		[
			"a model named without its provider",
			{ sandbox: { stages: [{ id: "a", type: "model", model: "codex-auto-review" }] } },
			"sandbox.stages[0].model must name the model that reviews, written provider/id",
		],
		[
			"a model on another kind of stage",
			{ sandbox: { stages: [{ id: "a", type: "human", model: "openai/gpt-6-luna" }] } },
			'sandbox.stages[0].model belongs only on a "model" stage',
		],
		[
			"instruction files on another kind of stage",
			{ sandbox: { stages: [{ id: "a", type: "rules", files: ["AGENTS.md"] }] } },
			"sandbox.stages[0].files is not a setting",
		],
		[
			"rules of the user's own that are not a list of strings",
			{ sandbox: { stages: [{ id: "a", type: "model", model: "openai/gpt-6-luna", content: "be careful" }] } },
			"sandbox.stages[0].content must be an array of strings",
		],
		["a stage with an empty id", { sandbox: { stages: [{ id: "", type: "human" }] } }, "sandbox.stages[0].id must be"],
		[
			"a stage that only advises, under the name the setting used to have",
			{ sandbox: { stages: [{ type: "human", contextOnly: true }] } },
			"sandbox.stages[0].contextOnly is not a setting",
		],
		[
			"two stages with one id",
			{
				sandbox: {
					stages: [
						{ id: "a", type: "human" },
						{ id: "a", type: "sandbox" },
					],
				},
			},
			'two stages with the id "a"',
		],
		[
			"rules on another kind of stage",
			{ sandbox: { stages: [{ id: "a", type: "human", rules: [] }] } },
			"rules belongs only",
		],
		[
			"rules set to null",
			{ sandbox: { stages: [{ id: "a", type: "rules", rules: null }] } },
			"sandbox.stages[0].rules must be an array",
		],
		[
			"onError set to null",
			{ sandbox: { stages: [{ id: "a", type: "human", onError: null }] } },
			"sandbox.stages[0].onError must be",
		],
		["an empty list of stages", { sandbox: { stages: [] } }, "sandbox.stages is empty"],
		[
			"a rule with an unknown outcome and an access",
			stage({ words: ["ls"], outcome: "allow", access: "full" }),
			"rules[0].outcome must be",
		],
		["a rule with no words", stage({ words: [], outcome: "deny" }), "rules[0].words must be"],
		["a rule with words as a string", stage({ words: "git push", outcome: "deny" }), "rules[0].words must be"],
		[
			"a rule with a misspelled key",
			stage({ words: ["ls"], outcome: "approve", acess: "sandbox" }),
			"rules[0].acess is not a setting",
		],
		[
			"an access with a misspelled key",
			stage({ words: ["ls"], outcome: "approve", access: { netwrok: true } }),
			"rules[0].access must be",
		],
		[
			"access on a deny rule",
			stage({ words: ["ls"], outcome: "deny", access: "full" }),
			"rules[0].access belongs only",
		],
		[
			"a reason on an approve rule",
			stage({ words: ["ls"], outcome: "approve", reason: "ok" }),
			"rules[0].reason belongs only",
		],
	])("rejects %s", (_name, settings, message) => {
		expect(() => read(settings)).toThrow(message);
	});
});

describe("sandboxEnabled", () => {
	it.each([
		["no enabled key", { sandbox: {} }],
		["enabled true", { sandbox: { enabled: true } }],
		["a section that is not an object", { sandbox: false }],
	])("is on with %s", (_name, settings) => {
		expect(sandboxEnabled(settings.sandbox)).toBe(true);
	});
});
