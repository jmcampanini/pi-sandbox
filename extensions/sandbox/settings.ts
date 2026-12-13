import { isRecord } from "../../src/engine/access.ts";
import {
	type Policy,
	type PathMode,
	type PathRule,
	type PinnedPath,
	pinPath,
	type Place,
	replaceableLink,
} from "../../src/engine/policy.ts";
import { model, type ModelSettings, type ReviewerHost } from "../../src/model-reviewer/index.ts";
import { human, rules, sandbox, type Rule, type Stage, type HumanCall } from "../../src/pipeline/index.ts";
import { readModel } from "./read-model.ts";
import { readRule } from "./read-rule.ts";
import { array, boolean, object, optional, string, strings } from "./values.ts";

type StageSettings = Pick<Stage, "id" | "onError" | "advisory"> &
	({ type: "sandbox" | "human" } | ({ type: "model" } & ModelSettings) | { type: "rules"; rules: Rule[] });
export type PathReader = (written: string, at: string) => PathEntry["target"];

function readStages(raw: unknown, path: PathReader): StageSettings[] {
	const ids = new Set<string>();
	const stages = array(raw, "sandbox.stages");
	if (!stages.length)
		throw new Error("sandbox.stages is empty, so nothing could ever be approved; list at least one stage");
	return stages.map((value, index) => {
		const at = `sandbox.stages[${index}]`;
		const s = object(value, at, ["type", "id", "onError", "advisory", "rules", "model", "content"]);
		const { type, id = type, onError = "deny" } = s;
		if (type !== "model" && type !== "sandbox" && type !== "human" && type !== "rules")
			throw new Error(`${at}.type must be "rules", "sandbox", "human", or "model"`);
		if (typeof id !== "string" || !id) throw new Error(`${at}.id must be a non-empty string`);
		if (ids.has(id))
			throw new Error(`sandbox.stages has two stages with the id "${id}"; give one of them an id of its own`);
		ids.add(id);
		if (onError !== "deny" && onError !== "pass") throw new Error(`${at}.onError must be "deny" or "pass"`);
		for (const key of ["rules", "model", "content"]) {
			const owner = key === "rules" ? "rules" : "model";
			if (s[key] !== undefined && owner !== type) throw new Error(`${at}.${key} belongs only on a "${owner}" stage`);
		}
		const common: Pick<Stage, "id" | "onError" | "advisory"> = {
			id,
			onError,
			advisory: optional(s.advisory, at + ".advisory", boolean) ?? false,
		};
		if (type === "model")
			return {
				...common,
				type,
				model: readModel(s.model, at + ".model"),
				content: optional(s.content, at + ".content", strings) ?? [],
			};
		if (type === "rules")
			return {
				...common,
				type,
				rules: (optional(s.rules, at + ".rules", array) ?? []).map((rule, i) =>
					readRule(rule, `${at}.rules[${i}]`, path),
				),
			};
		return { ...common, type };
	});
}

export function stagesFor(settings: Settings, policy: Policy, host: ReviewerHost & HumanCall): Stage[] {
	return settings.stages.map((s) => {
		switch (s.type) {
			case "sandbox":
				return sandbox(s);
			case "human":
				return human({ ...s, questionLimits: host.questionLimits });
			case "rules":
				return rules({ ...s, policy });
			case "model":
				return model({ ...s, host });
		}
	});
}

export interface Settings {
	/** Whether a sandboxed command reaches the network without asking. */
	network: boolean;
	/** What a sandboxed command may do with each path the defaults and the user name. One rule to a path, each absolute. */
	paths: PathRule[];
	/** The same rules as they were written, for showing to the user. A default the user's own entry replaces is left out. */
	entries: PathEntry[];
	/** Every path these settings name, with the place it led to when they were read. */
	pins: PinnedPath[];
	/** The review pipeline, in order. */
	stages: StageSettings[];
}

/** One `paths` entry as it was written. */
export interface PathEntry {
	spelling: string;
	mode: PathMode;
	locked?: boolean;
	builtIn: boolean;
	/** Where the entry leads, or the variable it names that is not set, in which case the entry does nothing. */
	target: { path: string } | { unset: string };
}

/** The pipeline a host gets when its settings name none. */
const DEFAULT_STAGES = [{ type: "sandbox" }, { type: "human" }];

/** The paths a sandbox has rules for before the user adds any, as the settings would spell them. */
function defaultPaths(): Record<string, PathMode> {
	return {
		".": "write",
		"/tmp": "write",
		$TMPDIR: "write",
	};
}

/** Pins a path as written, unless it names a variable that is not set. */
type Pin = (path: string) => PinnedPath | { unset: string };

/** Resolves a path the user wrote in the setting `at`, which must not lead through a link a command could replace. */
type Written = (path: string, at: string) => PathEntry["target"];

/** `path` with each `$NAME` and `${NAME}` replaced from `env`, or the first variable it names that is not set or is empty. */
function expandVariables(path: string, env: NodeJS.ProcessEnv): PathEntry["target"] {
	let unset: string | undefined;
	const expanded = path.replace(/\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g, (_, braced: string, bare: string) => {
		const name = braced ?? bare;
		const value = Object.hasOwn(env, name) ? env[name] : undefined;
		if (!value) unset ??= name;
		return value ?? "";
	});
	return unset === undefined ? { path: expanded } : { unset };
}

export interface ReadOptions {
	/** Where `$NAME` in a path is looked up. */
	env?: NodeJS.ProcessEnv;
}

/**
 * Reads a host's `sandbox` settings, as the object they were written as. A missing field keeps its default. A
 * field that is present and wrong throws, because a rule that is silently dropped or widened changes what runs
 * without a sandbox.
 */
export function readSettings(raw: unknown, where: Place, options: ReadOptions = {}): Settings {
	const { env = process.env } = options;
	const pins: PinnedPath[] = [];
	const pin: Pin = (path) => {
		const expanded = expandVariables(path, env);
		if ("unset" in expanded) return expanded;
		const tildeFromValue = !path.startsWith("~") && expanded.path.startsWith("~");
		const pinned = pinPath(tildeFromValue ? `./${expanded.path}` : expanded.path, where);
		pins.push(pinned);
		return pinned;
	};
	const written: Written = (path, at) => {
		const pinned = pin(path);
		if ("unset" in pinned) return pinned;
		const link = replaceableLink(pinned.spelled);
		if (link !== undefined) {
			throw new Error(
				`${at} leads through the link ${link}, which a command could point somewhere else to move this access; ${
					pinned.path === pinned.spelled ? "write the path without the link" : `name ${pinned.path} instead`
				}`,
			);
		}
		return { path: pinned.path };
	};

	const section = raw === undefined ? {} : object(raw, "sandbox", ["enabled", "network", "paths", "stages"]);
	if (section.enabled !== undefined) boolean(section.enabled, "sandbox.enabled");
	const stages = readStages(section.stages === undefined ? DEFAULT_STAGES : section.stages, written);

	const entries = readPaths(section.paths, pin, written);
	const modes = new Map<string, PathRule>();
	for (const { mode, target, locked } of entries)
		if ("path" in target) modes.set(target.path, { path: target.path, mode, ...(locked ? { locked: true } : {}) });
	return {
		network: optional(section.network, "sandbox.network", boolean) ?? false,
		paths: [...modes.values()],
		entries,
		pins,
		stages,
	};
}

function readPaths(raw: unknown, pin: Pin, written: Written): PathEntry[] {
	const own: PathEntry[] = [];
	const spelled = new Map<string, PathEntry>();
	for (const [i, value] of (optional(raw, "sandbox.paths", array) ?? []).entries()) {
		const at = `sandbox.paths[${i}]`;
		const entry = object(value, at, ["path", "mode", "locked"]);
		const spelling = string(entry.path, at + ".path");
		if (!spelling) throw new Error(at + ".path must not be empty");
		const { mode } = entry;
		if (mode !== "write" && mode !== "read" && mode !== "deny")
			throw new Error(`${at}.mode must be "write", "read", or "deny", and it is ${JSON.stringify(mode)}`);
		const locked = optional(entry.locked, at + ".locked", boolean);
		const target = written(spelling, at + ".path");
		const record: PathEntry = { spelling, mode, builtIn: false, target, ...(locked ? { locked: true } : {}) };
		own.push(record);
		if ("unset" in target) continue;
		const other = spelled.get(target.path);
		if (other && (other.mode !== mode || other.locked !== record.locked))
			throw new Error(`sandbox.paths contains conflicting entries for ${target.path}; keep one`);
		spelled.set(target.path, record);
	}
	const defaults: PathEntry[] = [];
	for (const [spelling, mode] of Object.entries(defaultPaths())) {
		const pinned = pin(spelling);
		if ("unset" in pinned) {
			defaults.push({ spelling, mode, builtIn: true, target: pinned });
			continue;
		}
		if (spelled.has(pinned.path)) continue;
		const link = replaceableLink(pinned.spelled);
		if (link !== undefined) {
			const broken = replaceableLink(pinned.path);
			if (broken !== undefined) {
				throw new Error(
					`the built-in entry for ${spelling} leads through the link ${broken}, which points at nothing; repair the link or remove it`,
				);
			}
			throw new Error(
				`the built-in entry for ${spelling} leads through the link ${link}, which a command could point somewhere else; add an entry for ${pinned.path} to sandbox.paths to say that this is the place it means`,
			);
		}
		defaults.push({ spelling, mode, builtIn: true, target: { path: pinned.path } });
	}
	return [...defaults, ...own];
}

/**
 * Whether a host's `sandbox` settings leave the sandbox on. Only `"enabled": false` switches it off, so a misspelled
 * key or a value of another kind leaves it on, where `readSettings` reports it.
 */
export function sandboxEnabled(raw: unknown): boolean {
	return !(isRecord(raw) && raw.enabled === false);
}
