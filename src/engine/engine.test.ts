import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findEngine, inShell } from "./engine.ts";
import { helperProgram } from "./helper.ts";
import { type ResolvedPolicy as Policy, resolvePolicy } from "./policy.ts";
import { run } from "./run.ts";

const engine = findEngine([process.cwd(), realpathSync(tmpdir())]);
const noSandbox = "problem" in engine;

it.runIf(process.env.SANDBOX_TESTS === "required")("finds a sandbox where the tests must run in one", () => {
	expect(engine).not.toHaveProperty("problem");
});

it.runIf(Boolean(process.env.SANDBOX_PROC))("gives the sandbox the /proc this machine is expected to allow", () => {
	expect(engine).toHaveProperty("proc", process.env.SANDBOX_PROC);
});

describe.skipIf(noSandbox)("a launch", () => {
	let root: string;
	let project: string;
	let outside: string;
	const path = process.env.PATH;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "sandbox-engine-")));
		project = join(root, "project");
		outside = join(root, "outside");
		mkdirSync(join(project, ".host"), { recursive: true });
		mkdirSync(outside);
		writeFileSync(join(outside, "reader's notes.txt"), "kept outside\n");
	});

	afterEach(() => {
		process.env.PATH = path;
		rmSync(root, { recursive: true, force: true });
	});

	const policy = (extra: { deny?: string[] } = {}): Policy =>
		resolvePolicy(
			{
				network: false,

				paths: [
					{ path: project, mode: "write" },
					{ path: join(project, ".host"), mode: "read", locked: true },
					...(extra.deny ?? []).map((denied) => ({ path: denied, mode: "deny" as const })),
				],
			},
			"sandbox",
		);

	const sandboxed = async (command: string, under: Policy): Promise<{ exitCode: number; output: string }> => {
		if ("problem" in engine) throw new Error(engine.problem);
		const chunks: Buffer[] = [];
		const launch = engine.launch(inShell(command), under);
		const { exitCode } = await run(launch, { cwd: project, onOutput: (data) => void chunks.push(data) });
		return { exitCode, output: Buffer.concat(chunks).toString() };
	};

	it("rejects a policy path redirected after resolution on direct launch", () => {
		if ("problem" in engine) throw new Error(engine.problem);
		const folder = join(project, ".host");
		const resolved = policy();
		rmSync(folder, { recursive: true });
		symlinkSync(outside, folder);
		expect(() => engine.launch(inShell("true"), resolved)).toThrow(folder);
	});

	it("lets a program write where the policy says it may, and read but not write anywhere else", async () => {
		const result = await sandboxed(
			`echo made > made.txt && cat "../outside/reader's notes.txt" && echo taken > ../outside/taken.txt`,
			policy(),
		);

		expect(result.exitCode).not.toBe(0);
		expect(result.output).toContain("kept outside\n");
		expect(readFileSync(join(project, "made.txt"), "utf8")).toBe("made\n");
		expect(() => readFileSync(join(outside, "taken.txt"))).toThrow(/ENOENT/);
	});

	it("keeps a protected folder read-only inside a writable one", async () => {
		const result = await sandboxed("echo changed > .host/settings.json", policy());

		expect(result.exitCode).not.toBe(0);
		expect(() => readFileSync(join(project, ".host/settings.json"))).toThrow(/ENOENT/);
	});

	it("shows a program nothing of a path the policy denies", async () => {
		const command = `cat "../outside/reader's notes.txt"`;
		expect(await sandboxed(command, policy())).toEqual({ exitCode: 0, output: "kept outside\n" });
		const result = await sandboxed(command, policy({ deny: [outside] }));

		expect(result.exitCode).not.toBe(0);
		expect(result.output).not.toContain("kept outside");
	});

	it("runs the file helper under the same policy as a command", async () => {
		if ("problem" in engine) throw new Error(engine.problem);
		const inSandbox = async (operation: "read" | "write", file: string, input?: Buffer): Promise<Buffer> => {
			const out: Buffer[] = [];
			const { exitCode } = await run(engine.launch(helperProgram(operation, file), policy()), {
				cwd: "/",
				env: { BUN_BE_BUN: "1" },
				stdin: input,
				onOutput: (part) => out.push(part),
			});
			if (exitCode !== 0) throw new Error(Buffer.concat(out).toString());
			return Buffer.concat(out);
		};

		await inSandbox("write", join(project, "notes/first.txt"), Buffer.from("first\n"));

		expect((await inSandbox("read", join(project, "notes/first.txt"))).toString()).toBe("first\n");
		await expect(inSandbox("write", join(outside, "taken.txt"), Buffer.from("taken\n"))).rejects.toThrow(
			/EROFS|EACCES|EPERM/,
		);
		expect(() => readFileSync(join(outside, "taken.txt"))).toThrow(/ENOENT/);
	});

	it.runIf(process.platform === "linux")("takes no program's word from PATH for which /proc the sandbox gets", () => {
		const planted = join(root, "planted");
		mkdirSync(planted);
		writeFileSync(
			join(planted, "true"),
			`#!/bin/sh\n[ "$(cat /proc/1/comm)" = bwrap ] || exit 0\necho "bwrap: Can't mount proc on /proc: planted" >&2\nexit 1\n`,
			{ mode: 0o755 },
		);
		process.env.PATH = `${planted}:${path}`;

		expect(findEngine([])).toHaveProperty("proc", "problem" in engine ? undefined : engine.proc);
	});
});
