import { accessSync, constants, lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { PathRule } from "../engine/index.ts";

/** A path somebody named, and the place it led to when it was resolved. */
export interface PinnedPath {
	/** The path as it was named, made absolute, with its links left in. */
	spelled: string;
	/** The same path with every link resolved. */
	path: string;
}

/** A place paths are resolved from. */
export interface Place {
	cwd: string;
	home: string;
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

const MODES = ["deny", "read", "write"];

/**
 * A rule for a path that may not be there, looked at again on every call: the rule at the place its path leads to,
 * or no rule when nothing is at the path. Nothing else is skipped. A malformed rule, a path below a file, a path
 * that cannot be looked at, and a path through a link that is broken or that a command could replace all throw,
 * whatever the mode, because a rule that followed such a link would move with it.
 */
export function ifExists(rule: PathRule): PathRule[] {
	if (typeof rule !== "object" || rule === null) throw new Error("Expected a path rule.");
	const { path, mode, locked } = rule;
	if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0") || resolve(path) !== path)
		throw new Error(`Expected a normalized absolute path, got ${String(path)}`);
	if (!MODES.includes(mode) || (locked !== undefined && typeof locked !== "boolean") || (mode === "write" && locked))
		throw new Error(`Invalid path rule for ${path}.`);
	const link = replaceableLink(path);
	if (link !== undefined)
		throw new Error(`${path} leads through ${link}, a link a command could replace. Name the place it leads to.`);

	let existing = path;
	while (lstatSync(existing, { throwIfNoEntry: false }) === undefined) existing = dirname(existing);
	const target = realpathSync.native(existing);
	return existing === path ? [{ ...rule, path: target }] : [];
}

export function absolutePath(path: string, where: Place): string {
	return pinPath(path, where).path;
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
