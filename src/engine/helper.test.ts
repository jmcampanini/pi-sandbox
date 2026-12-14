import { spawn } from "node:child_process";
import { once } from "node:events";
import {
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
import { helperProgram, sandboxFiles } from "./helper.ts";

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

/** Runs the helper's write outside any sandbox, and resolves to what it reported, or to nothing when it wrote. */
async function write(path: string, content: string): Promise<string | undefined> {
	const [program, ...args] = helperProgram("write", path);
	const helper = spawn(program!, args, { cwd: "/", stdio: ["pipe", "ignore", "pipe"], env: { BUN_BE_BUN: "1" } });
	const said: Buffer[] = [];
	helper.stderr.on("data", (part: Buffer) => said.push(part));
	helper.stdin.end(content);
	const [code] = (await once(helper, "close")) as [number];
	return code === 0 ? undefined : Buffer.concat(said).toString("utf8");
}

it("leaves a file as it was when the write is stopped before all of the new content has come", async () => {
	const target = join(scratch(), "notes.txt");
	writeFileSync(target, "old\n");
	const [program, ...args] = helperProgram("write", target);

	const helper = spawn(program!, args, { stdio: ["pipe", "ignore", "ignore"], env: { BUN_BE_BUN: "1" } });
	helper.stdin.write("half of the new");
	await sleep(500);
	helper.kill("SIGKILL");
	await once(helper, "close");

	expect(readFileSync(target, "utf8")).toBe("old\n");
});

it("makes the folders on the way to a new file", async () => {
	const file = join(scratch(), "a/b/notes.txt");

	expect(await write(file, "new\n")).toBeUndefined();
	expect(readFileSync(file, "utf8")).toBe("new\n");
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

		const reported = await write(join(root, ".git", name), "new\n");

		expect(JSON.parse(reported ?? "{}")).toMatchObject({ code: "ELOOP" });
		expect(readFileSync(join(root, "elsewhere/config"), "utf8")).toBe("theirs\n");
	},
);

it("never prepares an unused stream and reports launch failures on first read", async () => {
	const files = sandboxFiles({
		engine: {
			launch() {
				throw new Error("launch failed");
			},
		},
		policy: { paths: [], readOnly: [], network: false },
	});
	await files.stream("/unused").return(undefined);
	await expect(files.stream("/used").next()).rejects.toThrow("launch failed");
});
