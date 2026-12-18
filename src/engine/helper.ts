import { RUNTIME } from "./backend.ts";
import { applyEdits } from "./edit.ts";

type FileOperation = "read" | "write" | "edit";

/**
 * The helper's whole program, handed over as text because a file in the project is one a sandboxed command could
 * rewrite.
 */
const SCRIPT = String.raw`
const fs = require("node:fs");
const { basename, dirname } = require("node:path");
const [operation, path] = process.argv.slice(-2);
const input = () =>
	new Promise((resolve, reject) => {
		const parts = [];
		process.stdin.on("data", (part) => parts.push(part)).on("end", () => resolve(Buffer.concat(parts))).on("error", reject);
	});
const applyEdits = ${applyEdits.toString()};
const editFile = (descriptor, edits) => {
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
const run = async () => {
	if (operation !== "read") {
		const content = await input();
		const folder = dirname(path);
		let name = basename(path);
		try {
			process.chdir(folder);
			if (process.cwd() !== folder) {
				const message = "ELOOP: a link now stands on the way to " + path + ", so nothing was written. Check where the path leads before writing again.";
				throw Object.assign(new Error(message), { code: "ELOOP" });
			}
		} catch (error) {
			if (error.code !== "EPERM" || process.platform !== "darwin") throw error;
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
		const descriptor = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
		const stats = fs.fstatSync(descriptor);
		const end = stats.isFile() && stats.size > 0 ? { end: stats.size - 1 } : {};
		await new Promise((resolve, reject) => {
			fs.createReadStream(null, { fd: descriptor, ...end }).on("error", reject).on("end", resolve).pipe(process.stdout);
		});
	}
};
run().catch((error) => {
	process.stderr.write(JSON.stringify({ code: error.code, message: error.message }));
	process.exitCode = 1;
});
`;

/** The program that does `operation` to `path`. */
export function helperProgram(operation: FileOperation, path: string): string[] {
	return [RUNTIME, "-e", SCRIPT, operation, path];
}

/** The error the helper reported, with its code, as a file operation in this process would have thrown it. */
export function failure(said: string): Error {
	try {
		const { code, message } = JSON.parse(said) as { code?: unknown; message?: unknown };
		if (typeof message === "string") return Object.assign(new Error(message), typeof code === "string" ? { code } : {});
	} catch {}
	return new Error(`The sandbox could not run the file operation. ${said.trim() || "It ended with no message."}`);
}
