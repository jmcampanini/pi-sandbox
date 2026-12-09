import {
	accessSync,
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readFileSync,
	statSync,
	existsSync,
} from "node:fs";
import { dirname } from "node:path";

/**
 * Why Pi loaded nothing from one of its settings files, when that is so. Pi warns once at startup and goes on
 * without the file, which drops the file's deny rules along with everything else in it.
 */
export function settingsFileProblem(paths: readonly string[]): string | undefined {
	for (const path of paths) {
		const why = whyPiSkips(path);
		if (why !== undefined) return `Pi cannot load ${path}, so it uses nothing in it (${why})`;
	}
	return undefined;
}

function whyPiSkips(path: string): string | undefined {
	if (!existsSync(path)) return undefined;
	try {
		// Pi locks a settings file before it reads it. The lock is a folder Pi makes next to the file, so their
		// folder must be writable, and nothing but a folder may already have the lock's name.
		accessSync(dirname(path), constants.W_OK);
		const lock = lstatSync(`${path}.lock`, { throwIfNoEntry: false });
		if (lock !== undefined && !lock.isDirectory()) return `${path}.lock is in the way of Pi's lock`;

		const text = readWithoutWaiting(path);
		if (text === "") return undefined;
		const parsed: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
		return typeof parsed === "object" && parsed !== null ? undefined : "it does not hold a JSON object";
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/** Reads a file as Pi would, but without waiting on a pipe nobody writes to. */
function readWithoutWaiting(path: string): string {
	const descriptor = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		const kind = fstatSync(descriptor);
		if (kind.isFile()) return readFileSync(descriptor, "utf8");
		// A settings file linked to /dev/null is switched off, and Pi reads it as empty.
		if (kind.isCharacterDevice() && kind.rdev === statSync("/dev/null").rdev) return "";
		throw new Error("it is not a regular file");
	} finally {
		closeSync(descriptor);
	}
}
