import { RUNTIME } from "./backend.ts";
import { applyEdits } from "./edit.ts";
import type { Failure } from "./operations.ts";

type FileOperation = "read" | "write" | "edit";

/**
 * The helper's whole program, handed over as text because a file in the project is one a sandboxed command could
 * rewrite.
 */
const SCRIPT = String.raw`
const fs = require("node:fs");
const { basename, dirname, join, relative, sep } = require("node:path");
const [operation, path, createFrom] = process.argv.slice(-3);
const input = () =>
	new Promise((resolve, reject) => {
		const parts = [];
		process.stdin.on("data", (part) => parts.push(part)).on("end", () => resolve(Buffer.concat(parts))).on("error", reject);
	});
const applyEdits = ${applyEdits.toString()};
const regularFile = (descriptor) => {
	const stats = fs.fstatSync(descriptor);
	if (!stats.isFile()) throw Object.assign(new Error(path + " is not a regular file."), { code: "invalid_operation" });
	return stats;
};
const editFile = (descriptor, edits) => {
	regularFile(descriptor);
	const original = fs.readFileSync(descriptor);
	let text;
	try {
		text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(original);
	} catch {
		throw Object.assign(new Error("file is not valid UTF-8"), { code: "invalid_edit" });
	}
	const updated = Buffer.from(applyEdits(text, edits));
	for (let at = 0; at < updated.length;) {
		at += fs.writeSync(descriptor, updated, at, updated.length - at, at);
	}
	fs.ftruncateSync(descriptor, updated.length);
};
const enter = (expected, name = expected) => {
	process.chdir(name);
	if (process.cwd() !== expected) {
		const message = "ELOOP: a link now stands on the way to " + path + ", so nothing was written. Check where the path leads before writing again.";
		throw Object.assign(new Error(message), { code: "ELOOP" });
	}
};
const run = async () => {
	if (operation !== "read") {
		const content = await input();
		const folder = dirname(path);
		let name = basename(path);
		try {
			if (createFrom) {
				let parent = createFrom;
				enter(parent);
				for (const part of relative(parent, folder).split(sep)) {
					try {
						fs.mkdirSync(part);
					} catch (error) {
						if (error.code !== "EEXIST" || !fs.lstatSync(part).isDirectory()) throw error;
					}
					parent = join(parent, part);
					enter(parent, part);
				}
			} else {
				enter(folder);
			}
		} catch (error) {
			if (createFrom || error.code !== "EPERM" || process.platform !== "darwin") throw error;
			// Seatbelt hides the folder and opens only the file, and it checks where the open leads itself.
			name = path;
		}
		const { O_RDWR, O_WRONLY, O_CREAT, O_TRUNC, O_NOFOLLOW } = fs.constants;
		let descriptor;
		try {
			const flags = operation === "edit" ? O_RDWR : O_WRONLY | O_CREAT | O_TRUNC;
			descriptor = fs.openSync(name, flags | O_NOFOLLOW, 0o666);
		} catch (error) {
			error.message = error.message.replace("'" + name + "'", () => "'" + path + "'");
			throw error;
		}
		try {
			if (operation === "edit") editFile(descriptor, JSON.parse(content.toString("utf8")));
			else fs.writeFileSync(descriptor, content);
		} finally {
			fs.closeSync(descriptor);
		}
	} else {
		const descriptor = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
		const stats = regularFile(descriptor);
		const end = stats.size > 0 ? { end: stats.size - 1 } : {};
		await new Promise((resolve, reject) => {
			fs.createReadStream(null, { fd: descriptor, ...end }).on("error", reject).on("end", resolve).pipe(process.stdout);
		});
	}
};
run().catch((error) => {
	const { code, message, editIndex, conflictingIndex, occurrences } = error;
	process.stderr.write(JSON.stringify({ code, message, editIndex, conflictingIndex, occurrences }));
	process.exitCode = 1;
});
`;

/** The program that does `operation` to `path`. */
export function helperProgram(operation: FileOperation, path: string, createFrom = ""): string[] {
	return [RUNTIME, "-e", SCRIPT, operation, path, operation === "write" ? createFrom : ""];
}

export function failure(said: string, path: string): Failure {
	try {
		const { code, message, editIndex, conflictingIndex, occurrences } = JSON.parse(said) as Record<string, unknown>;
		if (typeof message === "string") {
			if (typeof editIndex === "number") {
				if (code === "edit_not_found" || code === "invalid_edit") return { code, message, path, editIndex };
				if (code === "edit_ambiguous" && typeof occurrences === "number") {
					return { code, message, path, editIndex, occurrences };
				}
				if (code === "edit_overlap" && typeof conflictingIndex === "number") {
					return { code, message, path, editIndex, conflictingIndex };
				}
			}
			if (code === "invalid_edit" || code === "invalid_operation") return { code, message, path };
			if (typeof code === "string") {
				return { code: code === "ENOENT" ? "missing_path" : "filesystem", causeCode: code, message, path };
			}
			return { code: "filesystem", message, path };
		}
	} catch {}
	return {
		code: "execution",
		path,
		message: `The sandbox could not run the file operation. ${said.trim() || "It ended with no message."}`,
	};
}
