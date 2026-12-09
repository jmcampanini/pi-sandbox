import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findEngine, inShell } from "./engine.ts";
import { helperProgram, runHelper } from "./helper.ts";
import { type Policy, resolvePolicy } from "./policy.ts";
import { run } from "./run.ts";

const engine = findEngine([process.cwd(), realpathSync(tmpdir())]);

/** A path as one word of a shell command, whatever characters it holds. */
const quoted = (path: string): string => `'${path.replaceAll("'", "'\\''")}'`;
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
		writeFileSync(join(outside, "notes.txt"), "kept outside\n");
	});

	afterEach(() => {
		process.env.PATH = path;
		rmSync(root, { recursive: true, force: true });
	});

	const policy = (extra: { deny?: string[] } = {}): Policy =>
		resolvePolicy(
			{
				network: false,
				protected: [".host"],
				paths: [
					{ path: project, mode: "write" },
					...(extra.deny ?? []).map((denied) => ({ path: denied, mode: "deny" as const })),
				],
			},
			"sandbox",
			{ cwd: project, home: homedir() },
		);

	const sandboxed = async (command: string, under: Policy): Promise<{ exitCode: number; output: string }> => {
		if ("problem" in engine) throw new Error(engine.problem);
		const chunks: Buffer[] = [];
		const launch = engine.launch(inShell(command), under);
		try {
			const { exitCode } = await run(launch, { cwd: project, onOutput: (data) => void chunks.push(data) });
			return { exitCode, output: Buffer.concat(chunks).toString() };
		} finally {
			launch.cleanUp();
		}
	};

	it("lets a program write where the policy says it may, and read but not write anywhere else", async () => {
		const result = await sandboxed(
			`echo made > made.txt && cat ${quoted(join(outside, "notes.txt"))} && echo taken > ${quoted(join(outside, "taken.txt"))}`,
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
		const shown = await sandboxed(`cat ${quoted(join(outside, "notes.txt"))}`, policy());
		const hidden = await sandboxed(`cat ${quoted(join(outside, "notes.txt"))}`, policy({ deny: [outside] }));

		expect(shown).toEqual({ exitCode: 0, output: "kept outside\n" });
		expect(hidden.exitCode).not.toBe(0);
		expect(hidden.output).not.toContain("kept outside");
	});

	it.each([
		["with nothing granted", "sandbox" as const],
		["with the root folder granted for writing", { network: false, write: ["/"], read: [] }],
	])("keeps its own /dev and /proc when the host protects the root folder, %s", async (_name, access) => {
		const ownProc = !("problem" in engine) && engine.proc === "own";
		const under = resolvePolicy({ network: false, protected: ["/"], paths: [] }, access, {
			cwd: project,
			home: homedir(),
		});

		const result = await sandboxed(
			`echo discarded > /dev/null && echo wrote${ownProc ? " && cat /proc/1/comm" : ""}`,
			under,
		);

		expect(result).toEqual({ exitCode: 0, output: ownProc ? "wrote\nbwrap\n" : "wrote\n" });
	});

	it("runs the file helper under the same policy as a command", async () => {
		if ("problem" in engine) throw new Error(engine.problem);
		const inSandbox = (operation: "read" | "write", file: string, input?: Buffer): Promise<Buffer> =>
			runHelper(engine.launch(helperProgram(operation, file), policy()), input);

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
