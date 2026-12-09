import { isRecord } from "./engine/access.ts";
import {
	type PathMode,
	type PathRule,
	type PinnedPath,
	pinPath,
	type Place,
	replaceableLink,
} from "./engine/policy.ts";
import { modelStage, type ReviewerHost } from "./model-reviewer/model.ts";
import { type HumanCall, humanStage } from "./pipeline/human.ts";
import type { Stage } from "./pipeline/review.ts";
import { rulesStage } from "./pipeline/rules.ts";
import { sandboxByDefaultStage } from "./pipeline/sandbox-by-default.ts";
import { type AnyStageType, buildStages, readStages, type StageSettings } from "./pipeline/stage-types.ts";
import { boolean, object, optional } from "./pipeline/values.ts";

/** What the built-in stage types need from the host for one tool call. */
export type BuiltInCall = ReviewerHost & HumanCall;

/** The stage types every host has. A host adds its own after these. */
export const STAGE_TYPES: readonly AnyStageType<BuiltInCall>[] = [
	rulesStage,
	sandboxByDefaultStage,
	humanStage,
	modelStage,
];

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
	builtIn: boolean;
	/** Where the entry leads, or the variable it names that is not set, in which case the entry does nothing. */
	target: { path: string } | { unset: string };
}

/** The pipeline a host gets when its settings name none. */
const DEFAULT_STAGES = [{ type: "sandbox-by-default" }, { type: "human" }];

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
	/** The stage types settings may name. A host that adds its own lists them after `STAGE_TYPES`. */
	stageTypes?: readonly AnyStageType[];
	/** Where `$NAME` in a path is looked up. */
	env?: NodeJS.ProcessEnv;
}

/**
 * Reads a host's `sandbox` settings, as the object they were written as. A missing field keeps its default. A
 * field that is present and wrong throws, because a rule that is silently dropped or widened changes what runs
 * without a sandbox.
 */
export function readSettings(raw: unknown, where: Place, options: ReadOptions = {}): Settings {
	const { stageTypes = STAGE_TYPES, env = process.env } = options;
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
	const stages = readStages(section.stages ?? DEFAULT_STAGES, stageTypes, { at: "sandbox.stages", path: written });

	const entries = readPaths(section.paths, pin, written);
	const modes = new Map<string, PathMode>();
	for (const { mode, target } of entries) if ("path" in target) modes.set(target.path, mode);
	return {
		network: optional(section.network, "sandbox.network", boolean) ?? false,
		paths: [...modes].map(([path, mode]) => ({ path, mode })),
		entries,
		pins,
		stages,
	};
}

/**
 * The default entries, then the user's. A host that merges several settings files does so key by key before this
 * reads them, so one path spelled two ways with different access can only be reported, never ordered. Nobody can respell
 * a default, so a default that leads through a replaceable link holds only once the user names the place it
 * leads to.
 */
function readPaths(raw: unknown, pin: Pin, written: Written): PathEntry[] {
	if (raw !== undefined && !isRecord(raw)) throw new Error("sandbox.paths must be an object");

	const own: PathEntry[] = [];
	const spelled = new Map<string, { spelling: string; mode: PathMode }>();
	for (const [spelling, mode] of Object.entries(raw ?? {})) {
		const at = `sandbox.paths[${JSON.stringify(spelling)}]`;
		if (mode !== "write" && mode !== "read" && mode !== "deny") {
			throw new Error(`${at} must be "write", "read", or "deny", and it is ${JSON.stringify(mode)}`);
		}
		const target = written(spelling, at);
		own.push({ spelling, mode, builtIn: false, target });
		if ("unset" in target) continue;
		const { path } = target;
		const other = spelled.get(path);
		if (other !== undefined && other.mode !== mode) {
			throw new Error(
				`sandbox.paths[${JSON.stringify(other.spelling)}] and ${at} are both ${path}, with different access; keep one`,
			);
		}
		spelled.set(path, { spelling, mode });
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

/** The pipeline `settings` describe, for one tool call. `stageTypes` are the ones the settings were read with. */
export function stagesFor<Call extends BuiltInCall>(
	settings: Settings,
	call: Call,
	stageTypes: readonly AnyStageType<NoInfer<Call>>[] = STAGE_TYPES,
): Stage[] {
	return buildStages(settings.stages, stageTypes, call);
}
