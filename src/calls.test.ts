import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, it, expect } from "vitest";
import { findEngine, modeAt, resolvePolicy } from "./engine/index.ts";
import {
	execute,
	read,
	run,
	write,
	review,
	sandbox,
	human,
	resume,
	type Policy,
	type ReviewRequest,
	type Approved,
	type ReviewOf,
	type Access,
} from "./index.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "sandbox-actions-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const engine = findEngine([root, process.cwd()]);
const cwd = join(root, "repo");
const where = { cwd, home: homedir() };
mkdirSync(cwd);
const base: Policy = { network: false, paths: [{ path: cwd, mode: "write" }] };
const file = join(root, "other.txt");
const request: ReviewRequest = {
	id: "external-1",
	action: { kind: "write", path: file, diff: "+new" },
	access: { write: [file], read: [], network: false },
};
function approved(access: Access): ReviewOf<Approved> {
	return { request, steps: [], state: { is: "approved", access, by: "example", reason: "test" } };
}
describe.skipIf("problem" in engine)("execution", () => {
	it("starts no process for a waiting or denied review restored from JSON", async () => {
		const pending = await review(request, [human()]);
		const denied = await review(request, []);
		const marker = join(cwd, "started");
		for (const record of [pending, denied]) {
			const restored = JSON.parse(JSON.stringify(record)) as ReviewOf<Approved>;
			await expect(execute(base, restored, write(marker, "unexpected"))).rejects.toThrow("requires approval");
		}
		expect(existsSync(marker)).toBe(false);
	});
	it("never opens the parent of a missing command grant for writing", async () => {
		const missing = join(root, "new.txt");
		const access = { network: false, write: [missing], read: [] };
		const action = { kind: "run" as const, cwd, command: "echo unexpected > ../sibling.txt" };
		const decision = { ...approved(access), request: { id: "cmd", action, access } };
		await expect(execute(base, decision, run(action.command, { cwd }))).rejects.toThrow(missing);
		expect(existsSync(join(root, "sibling.txt"))).toBe(false);
	});
	it("does not turn a sandbox approval or an unrelated grant into write access", async () => {
		await expect(execute(base, approved("sandbox"), write(file, "bad"))).rejects.toThrow("needs more access");
		await expect(
			execute(base, approved({ network: false, write: [join(root, "other")], read: [file] }), write(file, "bad")),
		).rejects.toThrow("needs more access");
	});
	it("resumes a write with a separate payload and rechecks the live policy", async () => {
		const stages = [sandbox(), human()];
		const waiting = await review(request, stages);
		if (waiting.state.is !== "waiting") throw Error("expected a question");
		const result = await resume(
			JSON.parse(JSON.stringify(waiting)) as ReviewOf<import("./index.ts").Waiting>,
			{ choice: "approve" },
			stages,
		);
		const { state } = result;
		if (state.is !== "approved") throw Error("expected approval");
		const grant = { ...result, state };
		const payload = write(file, "from the host");
		expect(JSON.stringify(waiting)).not.toContain("from the host");
		expect(await execute(base, grant, payload)).toMatchObject({ requestId: "external-1", exitCode: 0 });
		expect(readFileSync(file, "utf8")).toBe("from the host");
		const locked: Policy = { ...base, paths: [{ path: file, mode: "read", locked: true }] };
		await expect(execute(locked, grant, payload)).rejects.toThrow("locked");
	});
	it("enforces nested locks despite a grant and an explicit writable child", async () => {
		const hidden = join(cwd, "hidden"),
			protectedFile = join(cwd, "notes");
		mkdirSync(hidden);
		writeFileSync(join(hidden, "secret"), "confidential");
		writeFileSync(protectedFile, "original");
		const policy: Policy = {
			network: false,
			paths: [
				...base.paths,
				{ path: hidden, mode: "deny", locked: true },
				{ path: join(hidden, "secret"), mode: "write" },
				{ path: protectedFile, mode: "read", locked: true },
			],
		};
		const access = { network: false, write: [cwd, protectedFile], read: [join(hidden, "secret")] };
		const decision = {
			...approved(access),
			request: {
				id: "test",
				action: { kind: "run" as const, command: "cat hidden/secret; echo x > notes", cwd },
				access,
			},
		};
		const result = await execute(policy, decision, run(decision.request.action.command, { cwd }));
		expect(result.exitCode).not.toBe(0);
		expect(result.output.toString()).not.toContain("confidential");
		expect(readFileSync(protectedFile, "utf8")).toBe("original");
		const denied = {
			...decision,
			request: {
				...decision.request,
				action: { kind: "read" as const, path: join(hidden, "secret") },
				access: "sandbox" as const,
			},
			state: { ...decision.state, access: "sandbox" as const },
		};
		await expect(execute(policy, denied, read(denied.request.action.path), { where })).rejects.toThrow("locked");
		expect(modeAt(resolvePolicy(policy, access, where).paths, join(hidden, "secret"))).toBe("deny");
	});

	it.each(["deny", "read", "write"] as const)(
		"refuses missing %s policy paths even for unrelated commands",
		async (mode) => {
			const action = { kind: "run" as const, command: "touch started", cwd };
			const decision = { ...approved("sandbox"), request: { id: "missing", action, access: "sandbox" as const } };
			for (const path of [join(cwd, "absent"), join(cwd, "absent/child")]) {
				for (const locked of [false, true]) {
					const policy = { network: false, paths: [...base.paths, { path, mode, locked }] };
					await expect(execute(policy, decision, run(action.command, { cwd }))).rejects.toThrow(path);
					expect(existsSync(join(cwd, "started"))).toBe(false);
					expect(existsSync(path)).toBe(false);
				}
			}
		},
	);
	it.each(["read", "write"] as const)(
		"requires exact approval to %s a hidden file and rechecks locks",
		async (kind) => {
			const target = join(root, "private-" + kind);
			writeFileSync(target, "before");
			const policy: Policy = { network: false, paths: [{ path: target, mode: "deny" }] };
			const action = kind === "read" ? { kind, path: target } : { kind, path: target, diff: "+after" };
			const access = { network: false, read: kind === "read" ? [target] : [], write: kind === "write" ? [target] : [] };
			const stages = [human()];
			const pending = await review({ id: kind, action, access }, stages);
			if (pending.state.is !== "waiting") throw Error("expected question");
			expect(pending.state.question.prompt).toContain(kind + " " + target);
			const result = await resume({ ...pending, state: pending.state }, { choice: "approve" }, stages);
			if (result.state.is !== "approved") throw Error("expected approval");
			const grant = { ...result, state: result.state };
			const payload = kind === "read" ? read(target) : write(target, "after");
			await expect(
				execute(policy, { ...grant, state: { ...grant.state, access: "sandbox" } }, payload),
			).rejects.toThrow("approved");
			const locked: Policy = { network: false, paths: [{ path: target, mode: "deny", locked: true }] };
			await expect(execute(locked, grant, payload)).rejects.toThrow("locked");
			const done = await execute(policy, grant, payload);
			expect(done.exitCode).toBe(0);
			expect(done.output.toString()).toBe(kind === "read" ? "before" : "");
			expect(readFileSync(target, "utf8")).toBe(kind === "read" ? "before" : "after");
		},
	);
});
