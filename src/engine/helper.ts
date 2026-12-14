import { type ChildProcess, spawn } from "node:child_process";
import type { Launch, Engine } from "./engine.ts";
import type { ResolvedPolicy } from "./policy.ts";
import { RUNTIME } from "./engine.ts";

/**
 * One thing the helper does to one path. `resolve` puts out the file the path leads to, `read` puts out its bytes,
 * and `write` takes the new content on its input and makes the folders on the way to the file.
 */
export type FileOperation = "resolve" | "access-read" | "read" | "write" | "create";

/**
 * The helper's whole program, handed over as text because a file in the project is one a sandboxed command could
 * rewrite.
 *
 * `resolve` follows the path from inside the sandbox, so what the sandbox hides is not there to follow. What does
 * not exist yet, or what the sandbox will not show, keeps its name under the folder above it. A name that is not
 * UTF-8 is refused, since as text it would name another file.
 *
 * `write` is given a file `resolve` found. It makes the file's folder its working directory and checks that the
 * kernel names it as that folder, so a link put on the way during a review gets nothing written through it. It then
 * opens the file there by name without following a link, once all of the new content has come.
 */
const SCRIPT = `
const fs = require("node:fs");
const { basename, dirname, join } = require("node:path");
const [operation, path] = process.argv.slice(-2);
const input = () =>
	new Promise((resolve, reject) => {
		const parts = [];
		process.stdin.on("data", (part) => parts.push(part)).on("end", () => resolve(Buffer.concat(parts))).on("error", reject);
	});
const failure = (code, text) => Object.assign(new Error(code + ": " + text + ", open '" + path + "'"), { code });
const fileAt = (path) => {
	try {
		fs.statSync(path);
		const bytes = fs.realpathSync.native(path, "buffer");
		const text = bytes.toString("utf8");
		if (!Buffer.from(text, "utf8").equals(bytes)) throw failure("EILSEQ", "a name on the way is not valid UTF-8");
		return text;
	} catch (error) {
		if (error.code !== "ENOENT" && error.code !== "EPERM") throw error;
	}
	const name = basename(path);
	if (name === "." || name === ".." || path.endsWith("/")) throw failure("ENOENT", "no such file or directory");
	return join(fileAt(dirname(path)), name);
};
const run = async () => {
	if (operation === "resolve") process.stdout.write(fileAt(path));
	if (operation === "access-read") fs.accessSync(path, fs.constants.R_OK);
	if (operation === "write" || operation === "create") {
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
			if (error.code === "ENOENT") {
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
		const { O_WRONLY, O_CREAT, O_TRUNC, O_EXCL, O_NOFOLLOW } = fs.constants;
		let descriptor;
		try {
			descriptor = fs.openSync(name, O_WRONLY | O_CREAT | (operation === "create" ? O_EXCL : O_TRUNC) | O_NOFOLLOW, 0o666);
		} catch (error) {
			error.message = error.message.replace("'" + name + "'", () => "'" + path + "'");
			throw error;
		}
		fs.writeFileSync(descriptor, content);
		fs.closeSync(descriptor);
	}
	if (operation === "read") {
		const descriptor = fs.openSync(path, "r");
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

/** Read-only operations used to resolve targets, match edits and stream a reviewed file. */
export function sandboxFiles({ engine, policy }: { engine: Engine; policy: ResolvedPolicy }) {
	return {
		inspect(operation: Exclude<FileOperation, "write" | "create">, path: string, signal?: AbortSignal) {
			return runHelper(engine.launch(helperProgram(operation, path), policy), undefined, signal);
		},
		async *stream(path: string, signal?: AbortSignal) {
			yield* streamHelper(engine.launch(helperProgram("read", path), policy), signal);
		},
	};
}

interface Running {
	child: ChildProcess;
	/** Resolves when the helper did its work, and rejects with its error otherwise. */
	done: Promise<void>;
}

/**
 * Starts a helper with `BUN_BE_BUN`, which a standalone Bun program needs to run a script, as its whole environment:
 * a variable can make the runtime load other code first. Cancelling `signal` kills the helper.
 */
function start(launch: Launch, signal: AbortSignal | undefined): Running {
	let child: ChildProcess;
	try {
		child = spawn(launch.file, launch.args, {
			cwd: "/",
			env: { BUN_BE_BUN: "1" },
			stdio: ["pipe", "pipe", "pipe", ...launch.inputs.map(() => "pipe" as const)],
			killSignal: "SIGKILL",
			...(signal === undefined ? {} : { signal }),
		});
	} catch (error) {
		launch.cleanUp();
		throw error;
	}
	launch.inputs.forEach((input, index) => {
		const pipe = child.stdio[3 + index];
		if (pipe && "end" in pipe) pipe.on("error", () => {}).end(input);
	});
	child.stdin?.on("error", () => {});

	const said: Buffer[] = [];
	child.stderr?.on("data", (part: Buffer) => said.push(part));
	const done = new Promise<void>((resolve, reject) => {
		child.once("error", reject);
		child.once("close", (code) => {
			if (code === 0) resolve();
			else reject(failure(Buffer.concat(said).toString("utf8")));
		});
	}).finally(() => launch.cleanUp());
	done.catch(() => {});
	return { child, done };
}

/** The error the helper reported, with its code, as a file operation in this process would have thrown it. */
export function failure(said: string): Error {
	try {
		const { code, message } = JSON.parse(said) as { code?: unknown; message?: unknown };
		if (typeof message === "string") return Object.assign(new Error(message), typeof code === "string" ? { code } : {});
	} catch {}
	return new Error(`The sandbox could not run the file operation. ${said.trim() || "It ended with no message."}`);
}

/** Runs a helper to its end, giving it `input`, and resolves to what it put out. */
export async function runHelper(launch: Launch, input?: Buffer, signal?: AbortSignal): Promise<Buffer> {
	const { child, done } = start(launch, signal);
	const out: Buffer[] = [];
	child.stdout?.on("data", (part: Buffer) => out.push(part));
	child.stdin?.end(input);
	await done;
	return Buffer.concat(out);
}

/** Runs a helper and gives what it puts out as it comes. Leaving the loop early stops the helper. */
async function* streamHelper(launch: Launch, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
	const { child, done } = start(launch, signal);
	child.stdin?.end();
	try {
		for await (const part of child.stdout ?? []) yield part as Uint8Array;
		await done;
	} finally {
		child.kill("SIGKILL");
	}
}
