import { lstatSync, readFileSync, statSync } from "node:fs";
import { isInside, pinPath, type Place } from "../engine/policy.ts";
import type { TrustedFile } from "./policy.ts";

/** A stage's instruction files, with the ones left out because the project is not trusted and the ones nothing has the name of, or why the stage cannot use them. */
export type TrustedFiles = { files: TrustedFile[]; untrusted: string[]; missing: string[] } | { problem: string };

/** The most one instruction file may hold. A longer one is refused whole, since half an instruction can read as its opposite. */
const FILE_BYTES = 32_000;

/**
 * Reads the instruction files a reviewer trusts. A path nothing has the name of is left out. So is every file
 * of a project the user has not trusted, because what it says would count as the user's own word. A file is the
 * project's when the path as written, or the place it leads to, is inside the project. `projectTrusted` is
 * asked only when a file of the project is there to read. A name that is there and cannot be read, such as a
 * link to nothing, is a problem.
 */
export function readTrustedFiles(paths: readonly string[], where: Place, projectTrusted: () => boolean): TrustedFiles {
	const files: TrustedFile[] = [];
	const untrusted: string[] = [];
	const missing: string[] = [];
	let reading = "the instruction files";

	try {
		const project = pinPath(".", where);
		const ofProject = (path: string): boolean => isInside(path, project.spelled) || isInside(path, project.path);

		for (const path of paths) {
			const pinned = pinPath(path, where);
			reading = pinned.path;
			if (isMissing(pinned.spelled)) {
				missing.push(path);
				continue;
			}
			if ((ofProject(pinned.spelled) || ofProject(pinned.path)) && !projectTrusted()) {
				untrusted.push(path);
				continue;
			}
			const kind = statSync(pinned.path);
			if (!kind.isFile()) return { problem: `${pinned.path} is not a file, so the reviewer cannot read it` };
			if (kind.size > FILE_BYTES) {
				return {
					problem: `${pinned.path} is ${kind.size} bytes, more than the ${FILE_BYTES} a reviewer reads. Shorten it or take it out of the stage's files`,
				};
			}
			files.push({ path: pinned.path, text: readFileSync(pinned.path, "utf8") });
		}
	} catch (error) {
		return {
			problem: `the reviewer cannot read ${reading}: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	return { files, untrusted, missing };
}

/**
 * Whether nothing has this name. A path that cannot be looked at counts as there, so that an untrusted project
 * cannot fail a stage with a broken link: its files are left out before anything follows them.
 */
function isMissing(path: string): boolean {
	try {
		return lstatSync(path, { throwIfNoEntry: false }) === undefined;
	} catch {
		return false;
	}
}
