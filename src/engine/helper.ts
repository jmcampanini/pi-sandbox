import { RUNTIME } from "./engine.ts";

type FileOperation = "read" | "write" | "create" | "edit";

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
const failure = (code, text) => Object.assign(new Error(code + ": " + text + ", open '" + path + "'"), { code });
const lf = (text) => text.replace(/\r\n?/g, "\n");
const matchEdits = (text, edits) => {
	if (!Array.isArray(edits) || edits.length === 0) throw failure("EINVAL", "expected at least one edit");
	const matches = edits.map(({ oldText, newText }) => {
		if (!oldText) throw failure("EINVAL", "oldText must not be empty");
		if (!oldText.isWellFormed() || !newText.isWellFormed()) throw failure("EINVAL", "invalid Unicode in edit");
		const needle = lf(oldText);
		const replacement = lf(newText);
		if (needle === replacement) throw failure("EINVAL", "edit makes no change");
		const start = text.indexOf(needle);
		if (start < 0) throw failure("EINVAL", "oldText was not found");
		if (text.indexOf(needle, start + 1) >= 0) throw failure("EINVAL", "oldText is not unique");
		return { start, end: start + needle.length, replacement };
	});
	matches.sort((a, b) => a.start - b.start);
	for (let i = 1; i < matches.length; i++) {
		if (matches[i].start < matches[i - 1].end) throw failure("EINVAL", "edits overlap");
	}
	return matches;
};
const editText = (original, edits) => {
	const bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
	const source = original.slice(bom.length);
	const text = lf(source);
	const matches = matchEdits(text, edits);
	let crlf = source.indexOf("\r\n");
	let extra = 0;
	const offset = (index) => {
		while (crlf !== -1 && crlf - extra < index) {
			extra++;
			crlf = source.indexOf("\r\n", crlf + 2);
		}
		return index + extra;
	};
	let result = bom;
	let endsWithCR = false;
	const append = (part) => {
		if (!part) return;
		if (endsWithCR && part.startsWith("\n")) result += "\n";
		result += part;
		endsWithCR = part.endsWith("\r");
	};
	let cursor = 0;
	for (const { start, end, replacement } of matches) {
		const from = offset(start);
		const to = offset(end);
		append(source.slice(cursor, from));
		const endings = source.slice(from, to).match(/\r\n?|\n/g) ?? [];
		const fallback = endings.at(-1) ?? source.slice(from).match(/\r\n?|\n/)?.[0] ?? source.match(/\r\n?|\n/)?.[0] ?? "\n";
		const lines = replacement.split("\n");
		append(lines[0]);
		for (let i = 1; i < lines.length; i++) {
			append(endings[i - 1] ?? fallback);
			append(lines[i]);
		}
		cursor = to;
	}
	append(source.slice(cursor));
	if (lf(result) === lf(original)) throw failure("EINVAL", "edits make no change");
	return result;
};
const editFile = (descriptor, edits) => {
	const original = fs.readFileSync(descriptor);
	const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(original);
	const updated = Buffer.from(editText(text, edits));
	for (let at = 0; at < updated.length;) {
		at += fs.writeSync(descriptor, updated, at, updated.length - at, at);
	}
	fs.ftruncateSync(descriptor, updated.length);
};
const run = async () => {
	if (operation !== "read") {
		const content = await input();
		const folder = dirname(path);
		const entered = () => {
			process.chdir(folder);
			return process.cwd() === folder;
		};
		let name = basename(path);
		let checked;
		try {
			checked = entered();
		} catch (error) {
			if (error.code === "ENOENT" && operation !== "edit") {
				fs.mkdirSync(folder, { recursive: true });
				checked = entered();
			} else if (error.code === "EPERM" && process.platform === "darwin") {
				// Seatbelt hides the folder and opens only the file, and it checks where the open leads itself.
				name = path;
				checked = true;
			} else throw error;
		}
		if (!checked) {
			const message = "ELOOP: a link now stands on the way to " + path + ", so nothing was written. Check where the path leads before writing again.";
			throw Object.assign(new Error(message), { code: "ELOOP" });
		}
		const { O_RDWR, O_WRONLY, O_CREAT, O_TRUNC, O_EXCL, O_NOFOLLOW } = fs.constants;
		let descriptor;
		try {
			const flags = operation === "edit" ? O_RDWR : O_WRONLY | O_CREAT | (operation === "create" ? O_EXCL : O_TRUNC);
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
	}
	if (operation === "read") {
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
