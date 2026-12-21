import {
	symlinkSync,
	existsSync,
	mkdtempSync,
	mkdirSync,
	realpathSync,
	rmSync,
	writeFileSync,
	readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, it, expect } from "vitest";
import { createEngine, NO_GRANTS, type Grant } from "@jmcampanini/pi-sandbox/engine";
import {
	checkAccess,
	execute,
	type Action,
	type Access,
	rules,
	type ExecutionResult,
	review,
	sandbox,
	human,
	parseReview,
	resume,
	type Policy,
	type ReviewRequest,
	type Approved,
} from "@jmcampanini/pi-sandbox/agent-kit";

const root = realpathSync(mkdtempSync(join(tmpdir(), "sandbox-actions-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const engine = await createEngine().catch((error: unknown) => {
	if (process.env.SANDBOX_TESTS === "required") throw error;
	return undefined;
});
const cwd = join(root, "repo");
mkdirSync(cwd);
const base: Policy = { network: false, unixSockets: false, paths: [{ path: cwd, mode: "write" }] };
const file = join(root, "other.txt");
const standard = { mode: "sandbox", grant: NO_GRANTS } as const;
const request: ReviewRequest = {
	action: { kind: "write", path: file, content: "from the host" },
	access: { mode: "sandbox", grant: { ...NO_GRANTS, write: [file] } },
};
function approved(action: Action, grant: Grant): Approved {
	const access = { mode: "sandbox", grant } as const;
	return { request: { action, access }, steps: [], status: "approved", access, by: "example", reason: "test" };
}
async function approve(action: Action) {
	const result = await review({ action, access: standard }, [sandbox()], { policy: base });
	if (result.status !== "approved") throw new Error("expected approval");
	return result;
}
async function completed(running: Promise<ExecutionResult>) {
	const result = await running;
	if (result.status !== "completed") throw new Error(`expected a completed execution, got ${result.status}`);
	return { exitCode: result.exitCode, stdout: text(result.stdout), stderr: text(result.stderr) };
}
const text = (bytes: Uint8Array) => Buffer.from(bytes).toString();

describe.skipIf(!engine)("execution", () => {
	it("rejects temporary writes between a hidden directory and a writable project", async () => {
		const hidden = join(root, "home");
		const project = join(hidden, "code", "project");
		mkdirSync(project, { recursive: true });
		const policy: Policy = {
			...base,
			paths: [
				{ path: hidden, mode: "deny" },
				{ path: project, mode: "write" },
			],
		};
		const action: Action = { kind: "run", cwd: project, command: "printf saved > report && printf lost > ../report" };
		const result = await completed(execute(policy, approved(action, NO_GRANTS)));
		expect(result.exitCode).not.toBe(0);
		expect(readFileSync(join(project, "report"), "utf8")).toBe("saved");
		expect(existsSync(join(hidden, "code/report"))).toBe(false);
	});

	it("returns an operational failure for unknown action kinds", async () => {
		const action: unknown = { kind: "unknown" };
		const failure = { status: "failed", reason: { code: "invalid_operation" } };
		expect(await checkAccess(base, action as Action)).toMatchObject(failure);
		expect(await execute(base, approved(action as Action, NO_GRANTS))).toMatchObject(failure);
	});

	it.each([{ content: [] }, { content: undefined }])(
		"rejects nontext writes before conversion or execution (%j)",
		async ({ content }) => {
			const path = join(cwd, "invalid-write");
			writeFileSync(path, "keep");
			const action: unknown = { kind: "write", path, content };
			const failure = { status: "failed", reason: { code: "invalid_operation", path } };
			expect(await checkAccess(base, action as Action)).toMatchObject(failure);
			expect(await execute(base, approved(action as Action, NO_GRANTS))).toMatchObject(failure);
			expect(readFileSync(path, "utf8")).toBe("keep");
		},
	);

	it("checks exact file access and translates commands and text writes for a reused engine", async () => {
		if (!engine) throw new Error("A real sandbox is required.");
		const action = { kind: "write" as const, path: join(root, "one"), content: "café" };
		expect(await checkAccess(base, action, standard, { engine })).toEqual({
			status: "needs-grant",
			access: { mode: "sandbox", grant: { ...NO_GRANTS, write: [action.path] } },
		});
		const inside = { ...action, path: join(cwd, "text") };
		expect(await checkAccess(base, inside, standard, { engine })).toEqual({
			status: "within-policy",
			access: standard,
		});
		expect(await execute(base, await approve(inside), { engine })).toMatchObject({
			mode: "sandbox",
			status: "completed",
			exitCode: 0,
		});
		const run = await approve({ kind: "run", command: "cat text && printf '!'", cwd });
		expect(await completed(execute(base, run, { engine }))).toEqual({ exitCode: 0, stdout: "café!", stderr: "" });
	});

	it("keeps output and error output apart, live and in the result", async () => {
		const live = { out: "", err: "" };
		const run = await approve({ kind: "run", command: "printf out; printf err >&2; exit 3", cwd });

		const result = await completed(
			execute(base, run, {
				onOutput: (chunk) => (live.out += chunk.toString()),
				onErrorOutput: (chunk) => (live.err += chunk.toString()),
			}),
		);

		expect(result).toEqual({ exitCode: 3, stdout: "out", stderr: "err" });
		expect(live).toEqual({ out: "out", err: "err" });
	});

	it("starts no process for a waiting or denied review restored from JSON", async () => {
		const marker = join(cwd, "started");
		const call: ReviewRequest = { action: { kind: "write", path: marker, content: "unexpected" }, access: standard };
		const pending = await review(call, [human()], { policy: base });
		const denied = await review(call, [], { policy: base });
		for (const record of [pending, denied]) {
			const restored = parseReview(JSON.parse(JSON.stringify(record)));
			await expect(execute(base, restored as Approved)).rejects.toThrow("Only an approved review");
		}
		expect(existsSync(marker)).toBe(false);
	});
	it("never opens the parent of a missing command grant for writing", async () => {
		const missing = join(root, "new.txt");
		const access = { network: false, unixSockets: false, write: [missing], read: [] };
		const action = { kind: "run" as const, cwd, command: "echo unexpected > ../sibling.txt" };
		expect(await execute(base, approved(action, access))).toMatchObject({
			status: "refused",
			reason: { path: missing },
		});
		expect(existsSync(join(root, "sibling.txt"))).toBe(false);
	});
	it("does not turn a sandbox approval or an unrelated grant into write access", async () => {
		const unrelated = { network: false, unixSockets: false, write: [join(root, "other")], read: [file] };
		for (const access of [NO_GRANTS, unrelated]) {
			expect(await execute(base, approved(request.action, access))).toMatchObject({
				status: "refused",
				reason: { code: "invalid_grant", path: file },
			});
		}
	});
	it("resumes a write from the saved review and rechecks the live policy", async () => {
		const stages = [sandbox(), human()];
		const waiting = await review(request, stages, { policy: base });
		const saved = parseReview(JSON.parse(JSON.stringify(waiting)));
		if (saved.status !== "waiting") throw Error("expected a waiting review");
		const grant = await resume(saved, { choice: "approve" }, stages, { policy: base });
		if (grant.status !== "approved") throw Error("expected approval");
		expect(JSON.stringify(waiting)).toContain("from the host");
		expect(await execute(base, grant)).toMatchObject({ status: "completed", exitCode: 0 });
		expect(readFileSync(file, "utf8")).toBe("from the host");
		const locked: Policy = { ...base, paths: [{ path: file, mode: "read", locked: true }] };
		expect(await execute(locked, grant)).toMatchObject({ status: "refused", reason: { code: "locked" } });
	});
	it("edits the original text in one pass and preserves the BOM and mixed line endings", async () => {
		const path = join(cwd, "lines");
		writeFileSync(path, "\uFEFFstart\r\nfirst\r\nsecond\r\nlast\nend");
		const grant = await approve({
			kind: "edit",
			path,
			edits: [
				{ oldText: "last", newText: "first\nnext" },
				{ oldText: "first\nsecond", newText: "more\ntext" },
			],
		});
		expect(await execute(base, grant)).toMatchObject({ status: "completed", exitCode: 0 });
		expect(readFileSync(path, "utf8")).toBe("\uFEFFstart\r\nmore\r\ntext\r\nfirst\nnext\nend");
	});

	it("reports missing action targets as failures with their path", async () => {
		const path = join(cwd, "gone", "absent");
		const actions: Action[] = [
			{ kind: "read", path },
			{ kind: "edit", path, edits: [{ oldText: "a", newText: "b" }] },
			{ kind: "run", cwd: path, command: "true" },
		];
		for (const action of actions) {
			expect(await execute(base, await approve(action))).toMatchObject({
				status: "failed",
				reason: { code: "missing_path", path },
			});
		}
	});

	it("streams a file that was read, and nothing for a read that failed", async () => {
		const path = join(cwd, "created");
		writeFileSync(path, "keep");
		const chunks: Buffer[] = [];
		const onOutput = (chunk: Buffer) => chunks.push(chunk);
		const absent = await approve({ kind: "read", path: join(cwd, "absent") });
		expect(await execute(base, absent, { onOutput })).toMatchObject({ status: "failed" });
		expect(chunks).toEqual([]);
		const result = await completed(execute(base, await approve({ kind: "read", path }), { onOutput }));
		expect(result.stdout).toBe("keep");
		expect(Buffer.concat(chunks).toString()).toBe("keep");
	});

	it("rejects a missing policy entry hidden by an ancestor lock", async () => {
		const denied = join(cwd, "denied");
		mkdirSync(denied);
		const path = join(denied, "missing");
		const grant = await approve({ kind: "run", cwd, command: "true" });
		const policy: Policy = {
			network: false,
			unixSockets: false,
			paths: [
				{ path: denied, mode: "deny", locked: true },
				{ path, mode: "read" },
			],
		};
		expect(await execute(policy, grant)).toMatchObject({ status: "refused", reason: { path } });
	});

	it("enforces nested locks despite a grant and an explicit writable child", async () => {
		const hidden = join(cwd, "hidden"),
			protectedFile = join(cwd, "notes");
		mkdirSync(hidden);
		writeFileSync(join(hidden, "secret"), "confidential");
		writeFileSync(protectedFile, "original");
		const policy: Policy = {
			network: false,
			unixSockets: false,
			paths: [
				...base.paths,
				{ path: hidden, mode: "deny", locked: true },
				{ path: join(hidden, "secret"), mode: "write" },
				{ path: protectedFile, mode: "read", locked: true },
			],
		};
		const access = { network: false, unixSockets: false, write: [cwd, protectedFile], read: [join(hidden, "secret")] };
		const action = { kind: "run" as const, command: "cat hidden/secret; echo x > notes", cwd };
		expect(await execute(policy, approved(action, access))).toMatchObject({
			status: "refused",
			reason: { code: "locked" },
		});
		const result = await completed(execute(policy, approved(action, { ...NO_GRANTS, write: [cwd] })));
		expect(result.exitCode).not.toBe(0);
		expect(result.stdout).not.toContain("confidential");
		expect(readFileSync(protectedFile, "utf8")).toBe("original");
		const read = approved({ kind: "read", path: join(hidden, "secret") }, NO_GRANTS);
		expect(await execute(policy, read)).toMatchObject({ status: "refused", reason: { code: "locked" } });
	});

	it.each(["deny", "read", "write"] as const)(
		"refuses missing %s policy paths even for unrelated commands",
		async (mode) => {
			const decision = approved({ kind: "run", command: "touch started", cwd }, NO_GRANTS);
			for (const path of [join(cwd, "absent"), join(cwd, "absent/child")]) {
				for (const locked of [false, true]) {
					if (mode === "write" && locked) continue;
					const policy: Policy = {
						...base,
						paths: [...base.paths, mode === "write" ? { path, mode } : { path, mode, locked }],
					};
					expect(await execute(policy, decision)).toMatchObject({ status: "refused", reason: { path } });
					expect(existsSync(join(cwd, "started"))).toBe(false);
					expect(existsSync(path)).toBe(false);
				}
			}
		},
	);
	it.each(["read", "write", "edit"] as const)(
		"requires exact approval to %s a hidden file and rechecks locks",
		async (kind) => {
			const target = join(root, "private-" + kind);
			writeFileSync(target, "before");
			const policy: Policy = { network: false, unixSockets: false, paths: [{ path: target, mode: "deny" }] };
			const action: Action =
				kind === "read"
					? { kind, path: target }
					: kind === "write"
						? { kind, path: target, content: "after" }
						: { kind, path: target, edits: [{ oldText: "before", newText: "after" }] };
			const access = {
				network: false,
				unixSockets: false,
				read: kind === "read" ? [target] : [],
				write: kind !== "read" ? [target] : [],
			};
			const stages = [human()];
			const pending = await review({ action, access: { mode: "sandbox", grant: access } }, stages, { policy });
			if (pending.status !== "waiting") throw Error("expected a waiting review");
			expect(pending.request.access).toEqual({ mode: "sandbox", grant: access });
			const grant = await resume(pending, { choice: "approve" }, stages, { policy });
			if (grant.status !== "approved") throw Error("expected approval");
			expect(await execute(policy, approved(action, NO_GRANTS))).toMatchObject({
				status: "refused",
				reason: { code: "invalid_grant" },
			});
			const locked: Policy = {
				network: false,
				unixSockets: false,
				paths: [{ path: target, mode: "deny", locked: true }],
			};
			expect(await execute(locked, grant)).toMatchObject({ status: "refused", reason: { code: "locked" } });
			const done = await completed(execute(policy, grant));
			expect(done.exitCode).toBe(0);
			expect(done.stdout).toBe(kind === "read" ? "before" : "");
			expect(readFileSync(target, "utf8")).toBe(kind === "read" ? "before" : "after");
		},
	);
});

describe("explicit host execution", () => {
	const access = { mode: "host" } as const;
	const policy: Policy = { ...base, paths: [{ path: cwd, mode: "deny", locked: true }] };
	const stages = [sandbox(), human()];

	async function authorized(action: Action) {
		const checked = await checkAccess(policy, action, access);
		if (checked.status !== "needs-host-approval") throw new Error(checked.status);
		const pending = await review({ action, access: checked.access }, stages, { policy });
		const saved = parseReview(JSON.parse(JSON.stringify(pending)));
		if (saved.status !== "waiting") throw new Error(saved.status);
		const accepted = await resume(saved, { choice: "approve" }, stages, { policy });
		const restored = parseReview(JSON.parse(JSON.stringify(accepted)));
		if (restored.status !== "approved") throw new Error(restored.status);
		return restored;
	}

	it("reviews host file operations without touching the target until approved", async () => {
		const path = join(cwd, "host", "nested", "report");
		const content = "\uFEFFtest\r\n";
		const write: Action = { kind: "write", path, content };
		const pending = await review({ action: write, access }, stages, { policy });
		if (pending.status !== "waiting") throw new Error(pending.status);
		const denied = await resume(pending, { choice: "deny" }, stages, { policy });
		for (const record of [pending, denied]) {
			await expect(execute(policy, record as Approved)).rejects.toThrow("Only an approved review");
		}
		const approval = await authorized(write);
		expect(existsSync(join(cwd, "host"))).toBe(false);
		expect(await execute(policy, approval)).toMatchObject({ mode: "host", status: "completed", exitCode: 0 });
		expect(readFileSync(path, "utf8")).toBe(content);
		const edit = await authorized({ kind: "edit", path, edits: [{ oldText: "test", newText: "done" }] });
		expect(await execute(policy, edit)).toMatchObject({ mode: "host", status: "completed" });
		expect(await execute(policy, edit)).toMatchObject({
			mode: "host",
			status: "failed",
			reason: { code: "edit_not_found", editIndex: 0 },
		});
		const read = await authorized({ kind: "read", path });
		expect(await execute(policy, read)).toMatchObject({
			mode: "host",
			status: "completed",
			stdout: Buffer.from("\uFEFFdone\r\n"),
		});
	});

	it("revalidates the target of a restored host approval", async () => {
		const path = join(cwd, "replace.txt");
		const target = join(cwd, "untouched");
		const grant = await authorized({ kind: "write", path, content: "new" });
		writeFileSync(target, "old");
		symlinkSync(target, path);
		expect(await execute(policy, grant)).toMatchObject({
			mode: "host",
			status: "refused",
			reason: { code: "redirected_path" },
		});
		expect(readFileSync(target, "utf8")).toBe("old");
	});

	it("uses the approved rule's host mode and preserves the command result and environment", async () => {
		const action: Action = { kind: "run", command: "printenv COLOR", cwd };
		const decision = await review(
			{ action, access: standard },
			[rules({ rules: [{ words: ["printenv", "COLOR"], outcome: "approve", access }] })],
			{ policy: base },
		);
		if (decision.status !== "approved") throw new Error(decision.status);
		expect(decision.request.access).toEqual(standard);
		expect(await execute(policy, decision, { env: { COLOR: "blue", PATH: "/bin:/usr/bin" } })).toMatchObject({
			mode: "host",
			status: "completed",
			exitCode: 0,
			stdout: Buffer.from("blue\n"),
		});
	});

	it("passes live output and preserves a nonzero host exit", async () => {
		const run = await authorized({ kind: "run", command: "printf out; printf err >&2; exit 7", cwd });
		const out: Buffer[] = [];
		const result = await execute(policy, run, { onOutput: (chunk) => out.push(chunk) });
		expect(result).toMatchObject({
			mode: "host",
			status: "completed",
			exitCode: 7,
			stdout: Buffer.from("out"),
			stderr: Buffer.from("err"),
		});
		expect(Buffer.concat(out).toString()).toBe("out");
	});

	it("retains partial output when cancelling an approved host command", async () => {
		const controller = new AbortController();
		const run = await authorized({ kind: "run", command: "printf started; exec sleep 5", cwd });
		expect(await execute(policy, run, { signal: controller.signal, onOutput: () => controller.abort() })).toMatchObject(
			{
				mode: "host",
				status: "cancelled",
				stdout: Buffer.from("started"),
			},
		);
	});

	it("rejects invalid access shapes before dispatching", async () => {
		const marker = join(cwd, "old");
		const action: Action = { kind: "write", path: marker, content: "bad" };
		for (const invalid of [NO_GRANTS, { mode: "host", grant: NO_GRANTS }, { mode: "invalid" }] as unknown[]) {
			expect(await checkAccess(policy, action, invalid as Access)).toMatchObject({
				status: "refused",
				reason: { code: "invalid_grant", message: expect.stringMatching(/^Invalid access:/) },
			});
			await expect(execute(policy, { ...approved(action, NO_GRANTS), access: invalid as Access })).rejects.toThrow(
				/access/,
			);
		}
		expect(existsSync(marker)).toBe(false);
	});
});
