import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isInside, type PathRule } from "../engine/index.ts";
import { ifExists } from "./paths.ts";

/** Where a checkout keeps its Git metadata. An ordinary checkout has one directory for both. */
export type GitDirs = {
	/** The checkout's own Git directory. */
	gitDir: string;
	/** The Git directory that every checkout of the repository shares. */
	commonDir: string;
};

/** A checkout's Git directories as they were when it was trusted. */
export type GitWorktree = Readonly<GitDirs> & {
	/**
	 * Recheck the layout each time the policy is built. A move hides both directories and their protected files.
	 * For one approved call, pass the reviewed destination as approvedMove to let Git read its config and hooks.
	 * The command still needs a grant for the shared directory. A stale approval or invalid layout throws.
	 */
	rules(options: { mode: "read" | "write"; approvedMove?: GitDirs | undefined }): PathRule[];
	/** The checkout's Git directories now, when they are valid and no longer the pinned ones. */
	moved(): GitDirs | undefined;
};

type Located = GitDirs & { linked: boolean };

const POINTER = "gitdir: ";
const PROTECTED = ["config", "config.worktree", "hooks", "commondir", "gitdir"];

/**
 * Pins the Git directories of an ordinary or a linked checkout, for a project that is trusted. It reads the
 * checkout's `.git`, and for a linked checkout the `commondir` and `gitdir` files it leads to, and runs nothing.
 * Throws unless `project` is a canonical path to a checkout whose files agree with each other.
 */
export function gitWorktree(project: string): GitWorktree {
	const { gitDir, commonDir } = locate(project);
	const pinned = { gitDir, commonDir };
	function current() {
		const now = locate(project);
		if (commonDir !== now.commonDir && (isInside(commonDir, now.commonDir) || isInside(now.commonDir, commonDir)))
			throw new Error("The original and new shared Git directories overlap. Check the checkout layout.");
		return now;
	}
	return {
		...pinned,
		rules({ mode, approvedMove }) {
			if (mode !== "read" && mode !== "write") throw new Error('Git rules take the mode "read" or "write".');
			const now = current();
			if (
				approvedMove !== undefined &&
				(typeof approvedMove?.gitDir !== "string" || typeof approvedMove.commonDir !== "string")
			)
				throw new Error("An approved Git move requires both gitDir and commonDir.");
			if (approvedMove !== undefined && !same(now, approvedMove))
				throw new Error("The Git destination changed again. Review the new destination before executing.");

			const dotGit = join(project, ".git");
			const rules: PathRule[] = now.linked ? [{ path: dotGit, mode: "read", locked: true }] : [];
			if (same(pinned, now)) return [...rules, { path: commonDir, mode }, ...locks(commonDir, "read")];

			for (const path of new Set([commonDir, now.commonDir])) {
				if (now.linked && path === dotGit) continue;
				const deny = ifExists({ path, mode: "deny" });
				if (!deny.length) continue;
				rules.push(...deny);
				if (lstatSync(path).isDirectory())
					rules.push(...locks(path, path === approvedMove?.commonDir ? "read" : "deny"));
			}
			return rules;
		},
		moved() {
			const now = current();
			return same(pinned, now) ? undefined : { gitDir: now.gitDir, commonDir: now.commonDir };
		},
	};
}

function same(left: GitDirs, right: GitDirs): boolean {
	return left.gitDir === right.gitDir && left.commonDir === right.commonDir;
}

function locate(project: string): Located {
	try {
		return read(project);
	} catch (error) {
		const why = error instanceof Error ? error.message : String(error);
		throw new Error(`Cannot use ${project} as a Git checkout: ${why}`, { cause: error });
	}
}

function read(project: string): Located {
	if (typeof project !== "string" || !isAbsolute(project) || realpathSync.native(project) !== project)
		throw new Error("the project must be a normalized absolute path with its links resolved");
	const dotGit = join(project, ".git");
	if (lstatSync(dotGit).isDirectory()) {
		if (lstatSync(join(dotGit, "commondir"), { throwIfNoEntry: false }) !== undefined)
			throw new Error(`${dotGit} borrows another Git directory`);
		lstatSync(join(dotGit, "HEAD"));
		return { gitDir: dotGit, commonDir: dotGit, linked: false };
	}

	const gitDir = placeNamedIn(dotGit, POINTER);
	const shared = join(gitDir, "commondir");
	if (!lstatSync(shared, { throwIfNoEntry: false }))
		throw new Error(`unsupported Git layout, expected a linked worktree with ${shared}`);
	const commonDir = placeNamedIn(shared);
	if (dirname(gitDir) !== join(commonDir, "worktrees"))
		throw new Error(`${gitDir} is not a linked worktree of ${commonDir}`);
	if (placeNamedIn(join(gitDir, "gitdir")) !== dotGit) throw new Error(`${gitDir} belongs to another checkout`);
	lstatSync(join(gitDir, "HEAD"));
	return { gitDir, commonDir, linked: true };
}

/** The place a one-line Git file names, with its links resolved. A relative path starts at the file's folder. */
function placeNamedIn(file: string, prefix = ""): string {
	if (!lstatSync(file).isFile()) throw new Error(`${file} is not a regular file`);
	const text = readFileSync(file, "utf8").replace(/[\r\n]+$/, "");
	const named = text.slice(prefix.length);
	if (!text.startsWith(prefix) || named === "" || named.includes("\0") || named.includes("\n"))
		throw new Error(`${file} names no path`);
	return realpathSync.native(resolve(dirname(file), named));
}

function locks(commonDir: string, mode: "read" | "deny"): PathRule[] {
	const directories = [commonDir];
	const worktrees = join(commonDir, "worktrees");
	const listing = lstatSync(worktrees, { throwIfNoEntry: false });
	if (listing) {
		if (!listing.isDirectory()) throw new Error(`${worktrees} must be a directory with its links resolved.`);
		for (const entry of readdirSync(worktrees, { withFileTypes: true })) {
			if (entry.isDirectory()) directories.push(join(worktrees, entry.name));
		}
	}
	return directories.flatMap((dir) =>
		PROTECTED.flatMap((name) => ifExists({ path: join(dir, name), mode, locked: true })),
	);
}
