import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, expect, it } from "vitest";
import { failure, helperProgram } from "./helper.ts";

const folders: string[] = [];
afterEach(() => {
	for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** A new folder by its real path, which is how the helper is given every file it writes. */
function scratch(): string {
	const folder = realpathSync(mkdtempSync(join(tmpdir(), "sandbox-helper-")));
	folders.push(folder);
	return folder;
}

async function mutate(operation: "write" | "edit", path: string, content: string, createFrom?: string): Promise<void> {
	const [program, ...args] = helperProgram(operation, path, createFrom);
	const helper = spawn(program, args, { cwd: "/", stdio: ["pipe", "ignore", "pipe"], env: { BUN_BE_BUN: "1" } });
	const said: Buffer[] = [];
	helper.stderr.on("data", (part: Buffer) => said.push(part));
	helper.stdin.end(content);
	const [code] = (await once(helper, "close")) as [number];
	if (code !== 0) throw failure(Buffer.concat(said).toString("utf8"), path);
}

async function interruptWrite(target: string, createFrom?: string): Promise<void> {
	const [program, ...args] = helperProgram("write", target, createFrom);
	const helper = spawn(program, args, { stdio: ["pipe", "ignore", "ignore"], env: { BUN_BE_BUN: "1" } });
	helper.stdin.write("half of the new");
	await sleep(500);
	helper.kill("SIGKILL");
	await once(helper, "close");
}

it("leaves a file as it was when the write is stopped before all of the new content has come", async () => {
	const target = join(scratch(), "notes.txt");
	writeFileSync(target, "old\n");
	await interruptWrite(target);
	expect(readFileSync(target, "utf8")).toBe("old\n");
});

it("waits for the full content before creating directories", async () => {
	const root = scratch();
	await interruptWrite(join(root, "new/notes.txt"), root);
	expect(existsSync(join(root, "new"))).toBe(false);
});

it("fails without creating missing parent directories", async () => {
	const root = scratch();
	await expect(mutate("write", join(root, "a/b/notes.txt"), "new\n")).rejects.toMatchObject({
		code: "missing_path",
		causeCode: "ENOENT",
	});
	expect(existsSync(join(root, "a"))).toBe(false);
});

it("rejects a nonregular file even if it reaches the write helper", async () => {
	await expect(mutate("write", "/dev/null", "unused")).rejects.toMatchObject({
		code: "invalid_operation",
	});
});

it("creates nothing through a link that took the place of a missing directory", async () => {
	const root = scratch();
	const elsewhere = scratch();
	symlinkSync(elsewhere, join(root, "new"));
	await expect(mutate("write", join(root, "new/nested/file"), "new", root)).rejects.toMatchObject({
		code: "filesystem",
	});
	expect(existsSync(join(elsewhere, "nested"))).toBe(false);
});

it("reports an ambiguous edit and leaves the file intact", async () => {
	const file = join(scratch(), "notes.txt");
	writeFileSync(file, "start aaaa");
	const edits = [
		{ oldText: "start", newText: "changed" },
		{ oldText: "aaa", newText: "b" },
	];
	await expect(mutate("edit", file, JSON.stringify(edits))).rejects.toMatchObject({
		code: "edit_ambiguous",
		editIndex: 1,
		occurrences: 2,
	});
	expect(readFileSync(file, "utf8")).toBe("start aaaa");
});

it("leaves invalid UTF-8 intact when editing", async () => {
	const file = join(scratch(), "binary");
	const bytes = Buffer.from([0xff, 0x61]);
	writeFileSync(file, bytes);
	const edits = [{ oldText: "a", newText: "b" }];
	await expect(mutate("edit", file, JSON.stringify(edits))).rejects.toMatchObject({ code: "invalid_edit" });
	expect(readFileSync(file)).toEqual(bytes);
});

it.each(["config", "missing"])(
	"writes nothing through a folder that became a link, to a file that is %s",
	async (name) => {
		const root = scratch();
		mkdirSync(join(root, ".git"));
		mkdirSync(join(root, "elsewhere"));
		writeFileSync(join(root, "elsewhere/config"), "theirs\n");
		renameSync(join(root, ".git"), join(root, ".git-before"));
		symlinkSync("elsewhere", join(root, ".git"));

		await expect(mutate("write", join(root, ".git", name), "new\n")).rejects.toMatchObject({
			code: "filesystem",
			causeCode: "ELOOP",
		});
		expect(readFileSync(join(root, "elsewhere/config"), "utf8")).toBe("theirs\n");
	},
);
