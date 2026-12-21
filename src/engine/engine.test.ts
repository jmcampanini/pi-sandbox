import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createEngine, type Engine, NO_GRANTS, type Operation, type Policy } from "./index.ts";

let engine: Engine;
let unavailable = false;
try {
	engine = await createEngine();
} catch (error) {
	if (process.env.SANDBOX_TESTS === "required" || process.env.SANDBOX_PROC) throw error;
	unavailable = true;
}

describe.skipIf(unavailable)("sandbox execution", () => {
	let root: string;
	let project: string;
	let outside: string;
	let policy: Policy;
	const path = process.env.PATH;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "sandbox-engine-")));
		project = join(root, "project");
		outside = join(root, "outside");
		mkdirSync(join(project, ".host"), { recursive: true });
		mkdirSync(outside);
		writeFileSync(join(outside, "reader's notes.txt"), "kept outside\n");
		policy = {
			network: false,
			unixSockets: false,
			paths: [
				{ path: project, mode: "write" },
				{ path: join(project, ".host"), mode: "read", locked: true },
			],
		};
	});

	afterEach(() => {
		process.env.PATH = path;
		rmSync(root, { recursive: true, force: true });
	});

	const command = (script: string): Operation => ({ kind: "run", argv: ["/bin/sh", "-c", script], cwd: project });

	it("revalidates paths after checking access", async () => {
		const folder = join(project, ".host");
		const op = command("touch started");
		expect(await engine.checkAccess(policy, op, NO_GRANTS)).toMatchObject({ status: "within-policy" });
		rmSync(folder, { recursive: true });
		symlinkSync(outside, folder);
		expect(await engine.execute(policy, op, NO_GRANTS)).toMatchObject({
			status: "refused",
			reason: {
				code: "redirected_path",
				path: folder,
				message: `Path ${folder} contains a symbolic link or may have changed since review. Resolve the path and review it again.`,
			},
		});
		expect(existsSync(join(project, "started"))).toBe(false);
	});

	it.each([true, false])(
		"refuses a hidden working directory until explicitly accessible (locked %s)",
		async (locked) => {
			const hidden: Policy = { ...policy, paths: [{ path: project, mode: "deny", locked }] };
			const op = command("pwd");
			const refusal = { status: "refused", reason: { code: locked ? "locked" : "denied_path", path: project } };
			expect(await engine.checkAccess(hidden, op, NO_GRANTS)).toMatchObject(refusal);
			expect(await engine.execute(hidden, op, NO_GRANTS)).toMatchObject(refusal);
			const grant = { ...NO_GRANTS, read: [project] };
			expect(await engine.checkAccess(hidden, op, grant)).toMatchObject(
				locked ? refusal : { status: "needs-grant", grant },
			);
		},
	);

	it("distinguishes a command failure from refusal, preserving both streams", async () => {
		const op = command(
			`echo made > made.txt && cat "../outside/reader's notes.txt" && echo taken > ../outside/taken.txt`,
		);
		const result = await engine.execute(policy, op, NO_GRANTS);
		if (result.status !== "completed") throw Error(JSON.stringify(result));
		expect(result.exitCode).not.toBe(0);
		expect(result.stdout.toString()).toBe("kept outside\n");
		expect(result.stderr.toString()).toContain("taken.txt");
		expect(readFileSync(join(project, "made.txt"), "utf8")).toBe("made\n");
		expect(existsSync(join(outside, "taken.txt"))).toBe(false);
	});

	it("streams both complete command outputs and keeps the first and last 512 KiB of each", async () => {
		const head = Buffer.alloc(524288, 0x41);
		const tail = Buffer.alloc(524288, 0x42);
		const full = Buffer.concat([head, Buffer.alloc(700001, 0x43), tail]);
		writeFileSync(join(project, "large"), full);
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		const result = await engine.execute(policy, command("cat large; printf x >&2; cat large >&2"), NO_GRANTS, {
			onOutput: (chunk) => stdout.push(chunk),
			onErrorOutput: (chunk) => stderr.push(chunk),
		});
		expect(Buffer.concat(stdout).equals(full)).toBe(true);
		expect(Buffer.concat(stderr).equals(Buffer.concat([Buffer.from("x"), full]))).toBe(true);
		expect(result).toMatchObject({
			status: "completed",
			exitCode: 0,
			stdoutBytes: 1748577,
			stderrBytes: 1748578,
			stdoutTruncated: true,
			stderrTruncated: true,
		});
		if (result.status !== "completed") throw Error(result.status);
		expect(Buffer.concat([head, tail]).equals(result.stdout)).toBe(true);
		expect(Buffer.concat([Buffer.from("x"), head.subarray(1), tail]).equals(result.stderr)).toBe(true);
	});

	it("keeps every byte through the exact command output limit, including a partially filled tail", async () => {
		const full = Buffer.concat([Buffer.alloc(524288, 65), Buffer.alloc(524288, 66)]);
		const partial = Buffer.concat([Buffer.alloc(524288, 67), Buffer.of(0xff)]);
		writeFileSync(join(project, "full"), full);
		writeFileSync(join(project, "partial"), partial);
		const result = await engine.execute(policy, command("cat full; cat partial >&2"), NO_GRANTS);
		expect(result).toMatchObject({
			status: "completed",
			exitCode: 0,
			stdoutBytes: 1_048_576,
			stderrBytes: 524_289,
			stdoutTruncated: false,
			stderrTruncated: false,
		});
		if (result.status !== "completed") throw Error(result.status);
		expect(full.equals(result.stdout)).toBe(true);
		expect(partial.equals(result.stderr)).toBe(true);
	});

	it("rejects nonregular inputs before starting a file read", async () => {
		const op = { kind: "read", path: "/dev/null" } as const;
		const failure = { status: "failed", reason: { code: "invalid_operation", path: op.path } };
		expect(await engine.checkAccess(policy, op, NO_GRANTS)).toMatchObject(failure);
		expect(await engine.execute(policy, op, NO_GRANTS)).toMatchObject(failure);
	});

	it.runIf(process.platform === "linux" && existsSync("/dev/shm"))(
		"requires a grant to read a host file beneath the private dev mount",
		async () => {
			const dir = mkdtempSync("/dev/shm/sandbox-");
			try {
				const path = join(dir, "note");
				writeFileSync(path, "visible");
				const op = { kind: "run", cwd: project, argv: ["/bin/cat", path] } as const;
				const grant = { ...NO_GRANTS, read: [path] };
				expect(await engine.checkAccess(policy, op, grant)).toEqual({ status: "needs-grant", grant });
				expect(await engine.execute(policy, op, grant)).toMatchObject({
					status: "completed",
					exitCode: 0,
					stdout: Buffer.from("visible"),
				});
				expect(await engine.execute(policy, { kind: "read", path }, NO_GRANTS)).toMatchObject({
					status: "refused",
					reason: { code: "invalid_grant" },
				});
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	it.runIf(process.platform === "linux")("reads the sandbox's proc files without mounting host entries", async () => {
		const path = "/proc/version";
		const op = { kind: "read", path } as const;
		expect(await engine.checkAccess(policy, op, NO_GRANTS)).toEqual({ status: "within-policy" });
		const result = await engine.execute(policy, op, NO_GRANTS);
		if (result.status !== "completed") throw new Error(result.status);
		expect(Buffer.from(result.stdout).toString()).toContain("Linux");
		const grant = { ...NO_GRANTS, read: [path] };
		expect(await engine.checkAccess(policy, command("cat /proc/version"), grant)).toEqual({ status: "within-policy" });
	});

	it("returns the entire file when streaming a large read", async () => {
		const path = join(project, "large");
		const content = Buffer.alloc(1_048_577, 0xff);
		writeFileSync(path, content);
		const chunks: Buffer[] = [];
		const result = await engine.execute(policy, { kind: "read", path }, NO_GRANTS, {
			onOutput: (chunk) => chunks.push(chunk),
		});
		expect(result).toMatchObject({ status: "completed", stdoutBytes: 1_048_577, stdoutTruncated: false });
		if (result.status !== "completed") throw Error(result.status);
		expect(content.equals(result.stdout)).toBe(true);
		expect(content.equals(Buffer.concat(chunks))).toBe(true);
	});

	it.each(["timed-out", "cancelled"] as const)("keeps partial output when %s", async (status) => {
		const controller = new AbortController();
		const result = await engine.execute(policy, command("printf partial; sleep 60"), NO_GRANTS, {
			signal: controller.signal,
			timeoutSeconds: 0.75,
			onOutput: () => {
				if (status === "cancelled") controller.abort();
			},
		});
		expect(result).toEqual({
			status,
			stdout: Buffer.from("partial"),
			stdoutBytes: 7,
			stdoutTruncated: false,
			stderr: Buffer.alloc(0),
			stderrBytes: 0,
			stderrTruncated: false,
		});
	});

	it("starts nothing for a call already cancelled or given an invalid timeout", async () => {
		const op = command("touch unexpected");
		const cancelled = await engine.execute(policy, op, NO_GRANTS, { signal: AbortSignal.abort() });
		expect(cancelled).toMatchObject({ status: "cancelled", stdoutBytes: 0, stderrBytes: 0 });
		for (const timeoutSeconds of [0, -1, NaN, Infinity, 2_147_484]) {
			const result = await engine.execute(policy, op, NO_GRANTS, { timeoutSeconds });
			expect(result).toMatchObject({ status: "failed", reason: { code: "invalid_operation" } });
		}
		expect(existsSync(join(project, "unexpected"))).toBe(false);
	});

	it("distinguishes missing inputs from missing policy paths before and during execution", async () => {
		const path = join(project, "gone");
		for (const [operation, code] of [
			[{ kind: "read", path }, "missing_path"],
			[{ kind: "run", argv: [path], cwd: project }, "unavailable_runtime"],
		] as const) {
			const failed = { status: "failed", reason: { code, path, causeCode: "ENOENT" } };
			expect(await engine.checkAccess(policy, operation, NO_GRANTS)).toMatchObject(failed);
			expect(await engine.execute(policy, operation, NO_GRANTS)).toMatchObject(failed);
		}
	});

	it("keeps a protected folder read-only inside a writable one", async () => {
		const result = await engine.execute(policy, command("echo changed > .host/settings.json"), NO_GRANTS);
		if (result.status !== "completed") throw Error(JSON.stringify(result));
		expect(result.exitCode).not.toBe(0);
		expect(existsSync(join(project, ".host/settings.json"))).toBe(false);
	});

	it("applies the current policy without retaining a previous grant", async () => {
		const op = command(`cat "../outside/reader's notes.txt"`);
		const hidden: Policy = { ...policy, paths: [...policy.paths, { path: outside, mode: "deny" }] };
		const grant = { ...NO_GRANTS, read: [outside] };
		expect(await engine.checkAccess(hidden, op, grant)).toMatchObject({ status: "needs-grant", grant });
		expect(await engine.execute(hidden, op, grant)).toMatchObject({
			status: "completed",
			exitCode: 0,
			stdout: Buffer.from("kept outside\n"),
		});
		const result = await engine.execute(hidden, op, NO_GRANTS);
		if (result.status !== "completed") throw Error(JSON.stringify(result));
		expect(result.exitCode).not.toBe(0);
		expect(result.stdout.byteLength).toBe(0);
		expect(await engine.checkAccess(policy, op, grant)).toMatchObject({ status: "within-policy" });
	});

	it("reopens one descendant of a hidden folder up to its ancestor's read lock", async () => {
		const hidden = join(project, "private");
		const shared = join(hidden, "shared");
		mkdirSync(shared, { recursive: true });
		writeFileSync(join(shared, "note"), "visible");
		writeFileSync(join(hidden, "other"), "secret");
		const limited: Policy = {
			...policy,
			paths: [
				{ path: project, mode: "read", locked: true },
				{ path: hidden, mode: "deny" },
				{ path: shared, mode: "write" },
			],
		};
		const op = command("cat private/shared/note && ! cat private/other && ! echo changed > private/shared/note");
		expect(await engine.execute(limited, op, NO_GRANTS)).toMatchObject({
			status: "completed",
			exitCode: 0,
			stdout: Buffer.from("visible"),
		});
		expect(readFileSync(join(shared, "note"), "utf8")).toBe("visible");
	});

	it("loads a Node script in a reopened project without listing home or reading a sibling", async () => {
		const home = join(root, "home");
		const cwd = join(home, "code", "project");
		mkdirSync(cwd, { recursive: true });
		writeFileSync(join(home, "sibling"), "secret");
		const script = join(cwd, "app.cjs");
		writeFileSync(script, 'process.stdout.write(require("node:fs").readFileSync("item"))');
		writeFileSync(join(cwd, "item"), "visible");
		const hidden: Policy = {
			...policy,
			paths: [
				{ path: home, mode: "deny" },
				{ path: cwd, mode: "write" },
			],
		};
		const run = (argv: [string, ...string[]]) =>
			engine.execute(hidden, { kind: "run", cwd, argv }, NO_GRANTS, { env: { HOME: home } });
		expect(await run([process.execPath, script])).toMatchObject({
			status: "completed",
			exitCode: 0,
			stdout: Buffer.from("visible"),
		});
		for (const result of [await run(["/bin/ls", "-A", home]), await run(["/bin/cat", join(home, "sibling")])]) {
			if (result.status !== "completed") throw Error(JSON.stringify(result));
			expect(result.exitCode).not.toBe(0);
			expect(result.stdout.byteLength).toBe(0);
			expect(result.stderr.byteLength).toBeGreaterThan(0);
		}
	});

	it("retains the exact file approval when creating a new binary file", async () => {
		const target = join(outside, "binary");
		const content = Uint8Array.of(0, 255, 254, 0, 45, 128);
		const write = { kind: "write", path: target, content } as const;
		const grant = { ...NO_GRANTS, write: [target] };
		expect(await engine.checkAccess(policy, write, NO_GRANTS)).toMatchObject({ status: "needs-grant", grant });
		for (const invalid of [
			NO_GRANTS,
			{ ...grant, network: true },
			{ ...grant, unixSockets: true },
			{ ...grant, write: [outside] },
		]) {
			expect(await engine.execute(policy, write, invalid)).toMatchObject({
				status: "refused",
				reason: { code: "invalid_grant" },
			});
			expect(existsSync(target)).toBe(false);
		}
		expect(await engine.execute(policy, write, grant)).toMatchObject({ status: "completed", exitCode: 0 });
		expect(await engine.execute(policy, { kind: "read", path: target }, NO_GRANTS)).toMatchObject({
			status: "completed",
			stdout: Buffer.from(content),
		});
		expect(await engine.execute(policy, { ...write, content: Uint8Array.of(13) }, grant)).toMatchObject({
			status: "completed",
			exitCode: 0,
		});
		expect(readFileSync(target)).toEqual(Buffer.of(13));
	});

	it("creates missing parents only on execution under an already writable folder", async () => {
		const folder = join(project, "new");
		const write = { kind: "write", path: join(folder, "nested", "file"), content: Buffer.from("yes") } as const;
		expect(await engine.checkAccess(policy, write, NO_GRANTS)).toEqual({ status: "within-policy" });
		expect(existsSync(folder)).toBe(false);
		expect(await engine.execute(policy, write, NO_GRANTS, { signal: AbortSignal.abort() })).toMatchObject({
			status: "cancelled",
		});
		expect(existsSync(folder)).toBe(false);
		expect(await engine.execute(policy, write, NO_GRANTS)).toMatchObject({ status: "completed", exitCode: 0 });
		expect(readFileSync(write.path, "utf8")).toBe("yes");
	});

	it("allows concurrent writes to different files under the same new directories", async () => {
		const paths = ["one", "two", "three"].map((name) => join(project, "new", "nested", name));
		const results = await Promise.all(
			paths.map((path, i) =>
				engine.execute(policy, { kind: "write", path, content: Buffer.from(String(i)) }, NO_GRANTS),
			),
		);
		for (const result of results) expect(result).toMatchObject({ status: "completed", exitCode: 0 });
		expect(paths.map((path) => readFileSync(path, "utf8"))).toEqual(["0", "1", "2"]);
	});

	it("cannot turn an exact file approval into permission to recreate its missing parents", async () => {
		const folder = join(outside, "missing", "nested");
		mkdirSync(folder, { recursive: true });
		const write = { kind: "write", path: join(folder, "new"), content: Buffer.from("no") } as const;
		const grant = { ...NO_GRANTS, write: [write.path] };
		expect(await engine.checkAccess(policy, write, NO_GRANTS)).toEqual({ status: "needs-grant", grant });
		rmSync(join(outside, "missing"), { recursive: true });
		const failed = { status: "failed", reason: { code: "missing_path", path: folder, causeCode: "ENOENT" } };
		expect(await engine.checkAccess(policy, write, NO_GRANTS)).toMatchObject(failed);
		expect(await engine.execute(policy, write, grant)).toMatchObject(failed);
		expect(existsSync(join(outside, "missing"))).toBe(false);
	});

	it.each([true, false])("respects a nearer read-only folder with missing parents (locked %s)", async (locked) => {
		const nested: Policy = {
			...policy,
			paths: [
				{ path: project, mode: "write" },
				{ path: join(project, ".host"), mode: "read", locked },
			],
		};
		const folder = join(project, ".host", "missing");
		const write = { kind: "write", path: join(folder, "new"), content: Buffer.from("no") } as const;
		const problem = locked
			? { status: "refused", reason: { code: "locked", path: write.path } }
			: { status: "failed", reason: { code: "missing_path", path: folder } };
		expect(await engine.checkAccess(nested, write, NO_GRANTS)).toMatchObject(problem);
		expect(await engine.execute(nested, write, { ...NO_GRANTS, write: [write.path] })).toMatchObject(problem);
		expect(existsSync(folder)).toBe(false);
	});

	it("rechecks the nearest existing ancestor before creating directories", async () => {
		const folder = join(project, "new");
		const write = { kind: "write", path: join(folder, "nested", "file"), content: Buffer.from("no") } as const;
		expect(await engine.checkAccess(policy, write, NO_GRANTS)).toEqual({ status: "within-policy" });
		symlinkSync(project, folder);
		expect(await engine.execute(policy, write, NO_GRANTS)).toMatchObject({
			status: "refused",
			reason: { code: "redirected_path", path: folder },
		});
		expect(existsSync(join(project, "nested"))).toBe(false);
		rmSync(folder);
		writeFileSync(folder, "keep");
		expect(await engine.execute(policy, write, NO_GRANTS)).toMatchObject({ status: "failed" });
		expect(readFileSync(folder, "utf8")).toBe("keep");
	});

	it("fails on obsolete exclusive writes", async () => {
		const exclusive = {
			kind: "write",
			path: join(project, "existing"),
			content: Buffer.from("no"),
			exclusive: true,
		} as const;
		writeFileSync(exclusive.path, "keep");
		expect(await engine.execute(policy, exclusive, NO_GRANTS)).toMatchObject({
			status: "failed",
			reason: { code: "invalid_operation" },
		});
		expect(readFileSync(exclusive.path, "utf8")).toBe("keep");
	});

	it("reports edit match failures without writing or sending diagnostics as content", async () => {
		const file = join(project, "notes");
		writeFileSync(file, "twice twice");
		const chunks: Buffer[] = [];
		for (const [oldText, detail] of [
			["twice", { code: "edit_ambiguous", occurrences: 2 }],
			["missing", { code: "edit_not_found" }],
			["wice t", { code: "edit_overlap", conflictingIndex: 0 }],
		] as const) {
			const op = {
				kind: "edit",
				path: file,
				edits: [
					{ oldText: "twice ", newText: "first " },
					{ oldText, newText: "once" },
				],
			} as const;
			const result = await engine.execute(policy, op, NO_GRANTS, {
				onOutput: (chunk) => chunks.push(chunk),
				onErrorOutput: (chunk) => chunks.push(chunk),
			});
			expect(result).toMatchObject({ status: "failed", reason: { ...detail, path: file, editIndex: 1 } });
		}
		const malformed: unknown = { kind: "edit", path: file, edits: [null] };
		expect(await engine.checkAccess(policy, malformed as Operation, NO_GRANTS)).toMatchObject({
			status: "failed",
			reason: { code: "invalid_edit", editIndex: 0, path: file },
		});
		expect(chunks).toEqual([]);
		expect(readFileSync(file, "utf8")).toBe("twice twice");
	});

	it("fails only file operations when the policy hides the file helper", async () => {
		const runtime = realpathSync(process.execPath);
		const hidden: Policy = { ...policy, paths: [...policy.paths, { path: runtime, mode: "deny" }] };
		const op = { kind: "read", path: join(outside, "reader's notes.txt") } as const;
		expect(await engine.checkAccess(hidden, op, NO_GRANTS)).toMatchObject({
			status: "failed",
			reason: { code: "unavailable_runtime", path: runtime },
		});
		expect(await engine.execute(hidden, command("true"), NO_GRANTS)).toMatchObject({
			status: "completed",
			exitCode: 0,
		});
	});

	it("refuses to start with a missing rule even beneath a locked deny", async () => {
		const missing = join(outside, "absent");
		const bad: Policy = {
			...policy,
			paths: [
				{ path: outside, mode: "deny", locked: true },
				{ path: missing, mode: "read" },
			],
		};
		expect(await engine.checkAccess(bad, command("true"), NO_GRANTS)).toMatchObject({
			status: "refused",
			reason: { code: "missing_policy_path", path: missing, causeCode: "ENOENT" },
		});
	});

	it("refuses direct command grants beyond a lock, even beneath a granted parent", async () => {
		const locked = join(project, ".host");
		const grant = { ...NO_GRANTS, write: [project, locked] };
		expect(await engine.checkAccess(policy, command("true"), grant)).toMatchObject({
			status: "refused",
			reason: { code: "locked", path: locked },
		});
		expect(await engine.execute(policy, command("touch started"), grant)).toMatchObject({
			status: "refused",
			reason: { code: "locked", path: locked },
		});
		expect(existsSync(join(project, "started"))).toBe(false);
	});

	it.runIf(Boolean(process.env.SANDBOX_PROC) || process.platform === "darwin")(
		"reports the limitations of the discovered sandbox once",
		async () => {
			const limitations =
				process.platform === "darwin"
					? ["host_process_visibility", "best_effort_descendant_cleanup"]
					: process.env.SANDBOX_PROC === "inherited"
						? ["host_process_visibility"]
						: [];
			expect(engine.limitations).toEqual(limitations);
			expect(Object.isFrozen(engine.limitations)).toBe(true);
			expect(await engine.checkAccess(policy, command("true"), NO_GRANTS)).toEqual({ status: "within-policy" });
		},
	);

	it.runIf(process.platform === "linux")(
		"takes no program's word from PATH for which /proc the sandbox gets",
		async () => {
			const planted = join(root, "planted");
			mkdirSync(planted);
			writeFileSync(
				join(planted, "true"),
				`#!/bin/sh\n[ "$(cat /proc/1/comm)" = bwrap ] || exit 0\necho "bwrap: Can't mount proc on /proc: planted" >&2\nexit 1\n`,
				{ mode: 0o755 },
			);
			process.env.PATH = `${planted}:${path}`;
			const second = await createEngine();
			expect(second.limitations).toEqual(engine.limitations);
		},
	);
});
