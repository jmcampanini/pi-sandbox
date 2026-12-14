import { accessSync, constants, lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { SpecificAccess } from "./access.ts";

/** What a sandboxed command may do with a path: change it, only read it, or neither. */
export type PathMode = "write" | "read" | "deny";

export interface PathRule {
	path: string;
	mode: PathMode;
	locked?: boolean;
}

/** A path somebody named, and the place it led to when it was resolved. */
export interface PinnedPath {
	/** The path as it was named, made absolute, with its links left in. */
	spelled: string;
	/** The same path with every link resolved. */
	path: string;
}

/** A path that stays read-only inside a writable one. */
export interface ProtectedPath {
	path: string;
}

export interface Policy {
	network: boolean;
	paths: readonly PathRule[];
}

/** A place paths are resolved from. */
export interface Place {
	cwd: string;
	home: string;
}

/** What one sandboxed command may reach, as absolute paths with symlinks resolved. */
export interface ResolvedPolicy {
	network: boolean;
	/** One rule to a path. The deepest rule that holds a path decides, and a path no rule holds can only be read. */
	paths: PathRule[];
	/** Paths that stay read-only inside a writable one. No grant short of leaving the sandbox opens them. */
	readOnly: ProtectedPath[];
}

const REACH: Record<PathMode, number> = { deny: 0, read: 1, write: 2 };

export function lockedMode(rules: readonly PathRule[], path: string): PathMode | undefined {
	let limit: PathMode | undefined;
	for (const rule of rules) {
		if (!rule.locked || !isInside(path, rule.path)) continue;
		if (limit === undefined || REACH[rule.mode] < REACH[limit]) limit = rule.mode;
	}
	return limit;
}

/** Keep nested overrides and grants within all ancestor locks. Only the engine needs mount exceptions. */
export function resolvePolicy(base: Policy, access: "sandbox" | SpecificAccess, _where: Place): ResolvedPolicy {
	const readOnly = base.paths.filter((r) => r.locked && r.mode === "read").map(({ path }) => ({ path }));
	const rules = new Map<string, PathRule>();
	const set = (path: string, mode: PathMode, locked?: boolean) => {
		if (!isAbsolute(path) || resolve(path) !== path)
			throw new Error(`Expected a normalized absolute path, got ${path}`);
		const cap = lockedMode(base.paths, path);
		if (cap !== undefined && REACH[cap] < REACH[mode]) mode = cap;
		if (mode === "write" && isProtected(path, readOnly)) mode = "read";
		rules.set(path, { path, mode, ...(locked ? { locked: true } : {}) });
	};

	for (const rule of base.paths) set(rule.path, rule.mode, rule.locked);
	if (access !== "sandbox") {
		for (const mode of ["write", "read"] as const) {
			for (const path of access[mode]) {
				const current = modeAt([...rules.values()], path);
				if (REACH[mode] > REACH[current] || (isInside(path, "/dev") && !rules.has(path)))
					set(path, REACH[current] > REACH[mode] ? current : mode, rules.get(path)?.locked);
			}
		}
	}
	const paths = [...rules.values()].filter(
		({ path }) =>
			!base.paths.some(
				(rule) => rule.locked && rule.mode === "deny" && rule.path !== path && isInside(path, rule.path),
			),
	);
	return { network: base.network || (access !== "sandbox" && access.network), paths, readOnly };
}

/** What the rules let a command do with `path`. */
export function modeAt(rules: readonly PathRule[], path: string): PathMode {
	const holding = rules.filter((rule) => isInside(path, rule.path));
	const mode = shallowFirst(holding).at(-1)?.mode ?? "read";
	const cap = lockedMode(holding, path);
	return cap !== undefined && REACH[cap] < REACH[mode] ? cap : mode;
}

/** Entries in the order a sandbox applies them: one for a path comes after every one for a folder above it. */
export function shallowFirst<T extends { path: string }>(entries: readonly T[]): T[] {
	return entries.toSorted((a, b) => a.path.length - b.path.length);
}

/**
 * A pinned path that no longer leads where it did, because a link at the path or above it is new or points
 * elsewhere. A command can leave such a link in a folder it may write, and a rule resolved again would follow it.
 */
export function redirected(pins: readonly PinnedPath[]): { path: string; to: string } | undefined {
	for (const { spelled, path } of pins) {
		const to = canonical(spelled);
		if (to !== path) return { path: spelled, to };
	}
	return undefined;
}

/** Whether `path` stays read-only whatever is granted. */
export function isProtected(path: string, readOnly: readonly ProtectedPath[]): boolean {
	return readOnly.some((kept) => isInside(path, kept.path));
}

/** Expands a leading `~`, resolves a relative path against `cwd`, and resolves symlinks in the part that exists. */
export function pinPath(path: string, where: Place): PinnedPath {
	const spelled = resolve(where.cwd, path === "~" || path.startsWith("~/") ? join(where.home, path.slice(1)) : path);
	return { spelled, path: canonical(spelled) };
}

/**
 * The first link on the way to `path` that a command could ever replace: one reached through a folder this user
 * owns or can write, where the link or a folder above it can be swapped for another. A link with no such folder
 * above it, such as `/tmp` on macOS, stays what it is. A rule whose path leads through a replaceable link would
 * give its access to wherever a command later points that link.
 */
export function replaceableLink(path: string): string | undefined {
	const pending = path.split(sep).filter((name) => name !== "");
	let folder = "/";
	let swappable = ownedOrWritable(folder);
	for (let followed = 0; pending.length > 0;) {
		const name = pending.shift();
		if (name === undefined || name === ".") continue;
		if (name === "..") {
			folder = dirname(folder);
			continue;
		}

		const next = join(folder, name);
		const stats = lstatSync(next, { throwIfNoEntry: false });
		if (stats === undefined) return undefined;
		if (!stats.isSymbolicLink()) {
			folder = next;
			swappable ||= ownedOrWritable(folder);
			continue;
		}
		if (swappable || ++followed > MOST_LINKS) return next;

		const target = readlinkSync(next);
		if (isAbsolute(target)) folder = "/";
		pending.unshift(...target.split(sep).filter((part) => part !== ""));
	}
	return undefined;
}

/** More links than any real path chains together, so a loop of links ends the walk. */
const MOST_LINKS = 40;

function ownedOrWritable(folder: string): boolean {
	if (statSync(folder).uid === process.getuid?.()) return true;
	try {
		accessSync(folder, constants.W_OK);
		return true;
	} catch {
		return false;
	}
}

export function absolutePath(path: string, where: Place): string {
	return pinPath(path, where).path;
}

export function isInside(path: string, folder: string): boolean {
	return path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);
}

/** Resolves symlinks in the part of the path that exists. Both sandboxes match the real path. */
function canonical(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		const parent = dirname(path);
		return parent === path ? path : join(canonical(parent), basename(path));
	}
}
