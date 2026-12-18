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

	it("revalidates paths after preparation", async () => {
		const folder = join(project, ".host");
		const op = command("touch started");
		expect(await engine.prepare(policy, op, NO_GRANTS)).toMatchObject({ is: "ready" });
		rmSync(folder, { recursive: true });
		symlinkSync(outside, folder);
		expect(await engine.execute(policy, op, NO_GRANTS)).toMatchObject({
			is: "refused",
			reason: { code: "redirected_path", path: folder },
		});
		expect(existsSync(join(project, "started"))).toBe(false);
	});

	it("distinguishes a command failure from refusal, preserving both streams", async () => {
		const op = command(
			`echo made > made.txt && cat "../outside/reader's notes.txt" && echo taken > ../outside/taken.txt`,
		);
		const result = await engine.execute(policy, op, NO_GRANTS);
		if (result.is !== "completed") throw Error(result.reason.message);
		expect(result.exitCode).not.toBe(0);
		expect(result.stdout.toString()).toBe("kept outside\n");
		expect(result.stderr.toString()).toContain("taken.txt");
		expect(readFileSync(join(project, "made.txt"), "utf8")).toBe("made\n");
		expect(existsSync(join(outside, "taken.txt"))).toBe(false);
	});

	it("keeps a protected folder read-only inside a writable one", async () => {
		const result = await engine.execute(policy, command("echo changed > .host/settings.json"), NO_GRANTS);
		if (result.is !== "completed") throw Error(result.reason.message);
		expect(result.exitCode).not.toBe(0);
		expect(existsSync(join(project, ".host/settings.json"))).toBe(false);
	});

	it("applies the current policy without retaining a previous grant", async () => {
		const op = command(`cat "../outside/reader's notes.txt"`);
		const hidden: Policy = { ...policy, paths: [...policy.paths, { path: outside, mode: "deny" }] };
		const grant = { ...NO_GRANTS, read: [outside] };
		expect(await engine.prepare(hidden, op, grant)).toMatchObject({ is: "needs-access", grant });
		expect(await engine.execute(hidden, op, grant)).toMatchObject({
			is: "completed",
			exitCode: 0,
			stdout: Buffer.from("kept outside\n"),
		});
		const result = await engine.execute(hidden, op, NO_GRANTS);
		if (result.is !== "completed") throw Error(result.reason.message);
		expect(result.exitCode).not.toBe(0);
		expect(result.stdout.byteLength).toBe(0);
		expect(await engine.prepare(policy, op, grant)).toMatchObject({ is: "ready" });
	});

	it("retains the exact file approval when creating a new binary file", async () => {
		const target = join(outside, "binary");
		const content = Uint8Array.of(0, 255, 254, 0, 45, 128);
		const write = { kind: "write", path: target, content } as const;
		const grant = { ...NO_GRANTS, write: [target] };
		expect(await engine.prepare(policy, write, NO_GRANTS)).toMatchObject({ is: "needs-access", grant });
		for (const invalid of [
			NO_GRANTS,
			{ ...grant, network: true },
			{ ...grant, unixSockets: true },
			{ ...grant, write: [outside] },
		]) {
			expect(await engine.execute(policy, write, invalid)).toMatchObject({
				is: "refused",
				reason: { code: "invalid_grant" },
			});
			expect(existsSync(target)).toBe(false);
		}
		expect(await engine.execute(policy, write, grant)).toMatchObject({ is: "completed", exitCode: 0 });
		expect(await engine.execute(policy, { kind: "read", path: target }, NO_GRANTS)).toMatchObject({
			is: "completed",
			stdout: Buffer.from(content),
		});
		expect(await engine.execute(policy, { ...write, content: Uint8Array.of(13) }, grant)).toMatchObject({
			is: "completed",
			exitCode: 0,
		});
		expect(readFileSync(target)).toEqual(Buffer.of(13));
	});

	it("refuses implicit parent creation and obsolete exclusive writes", async () => {
		const folder = join(project, "missing");
		const write = { kind: "write", path: join(folder, "new"), content: Buffer.from("no") } as const;
		expect(await engine.execute(policy, write, NO_GRANTS)).toMatchObject({
			is: "refused",
			reason: { code: "missing_path", path: folder },
		});
		expect(existsSync(folder)).toBe(false);
		const exclusive = { ...write, path: join(project, "existing"), exclusive: true };
		writeFileSync(exclusive.path, "keep");
		expect(await engine.execute(policy, exclusive, NO_GRANTS)).toMatchObject({
			is: "refused",
			reason: { code: "invalid_operation" },
		});
		expect(readFileSync(exclusive.path, "utf8")).toBe("keep");
	});

	it("reports edit match failures without writing or sending diagnostics as content", async () => {
		const file = join(project, "notes");
		writeFileSync(file, "twice twice");
		const chunks: Buffer[] = [];
		for (const [oldText, code] of [
			["twice", "edit_ambiguous"],
			["missing", "edit_not_found"],
		] as const) {
			const op = { kind: "edit", path: file, edits: [{ oldText, newText: "once" }] } as const;
			const result = await engine.execute(policy, op, NO_GRANTS, { onOutput: (chunk) => chunks.push(chunk) });
			expect(result).toMatchObject({ is: "failed", reason: { code, path: file } });
		}
		const malformed: unknown = { kind: "edit", path: file, edits: [null] };
		expect(await engine.prepare(policy, malformed as Operation, NO_GRANTS)).toMatchObject({
			is: "refused",
			reason: { code: "invalid_edit" },
		});
		expect(chunks).toEqual([]);
		expect(readFileSync(file, "utf8")).toBe("twice twice");
	});

	it("refuses only file operations when the policy hides the file helper", async () => {
		const runtime = realpathSync(process.execPath);
		const hidden: Policy = { ...policy, paths: [...policy.paths, { path: runtime, mode: "deny" }] };
		const op = { kind: "read", path: join(outside, "reader's notes.txt") } as const;
		expect(await engine.prepare(hidden, op, NO_GRANTS)).toMatchObject({
			is: "refused",
			reason: { code: "unavailable_runtime", path: runtime },
		});
		expect(await engine.execute(hidden, command("true"), NO_GRANTS)).toMatchObject({ is: "completed", exitCode: 0 });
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
		expect(await engine.prepare(bad, command("true"), NO_GRANTS)).toMatchObject({
			is: "refused",
			reason: { code: "missing_path", path: missing },
		});
	});

	it("refuses direct command grants beyond a lock, even beneath a granted parent", async () => {
		const locked = join(project, ".host");
		const grant = { ...NO_GRANTS, write: [project, locked] };
		expect(await engine.prepare(policy, command("true"), grant)).toMatchObject({
			is: "refused",
			reason: { code: "locked", path: locked },
		});
		expect(await engine.execute(policy, command("touch started"), grant)).toMatchObject({
			is: "refused",
			reason: { code: "locked", path: locked },
		});
		expect(existsSync(join(project, "started"))).toBe(false);
	});

	it.runIf(Boolean(process.env.SANDBOX_PROC))("reports host process visibility for inherited /proc", async () => {
		const limitations = process.env.SANDBOX_PROC === "inherited" ? ["host_process_visibility"] : [];
		expect(await engine.prepare(policy, command("true"), NO_GRANTS)).toEqual({ is: "ready", limitations });
	});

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
			expect(await second.prepare(policy, command("true"), NO_GRANTS)).toEqual(
				await engine.prepare(policy, command("true"), NO_GRANTS),
			);
		},
	);
});
