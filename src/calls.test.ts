import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, it, expect } from "vitest";
import { findEngine, modeAt, resolvePolicy } from "./engine/index.ts";
import {
	execute,
	type Action,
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
mkdirSync(cwd);
const base: Policy = { network: false, paths: [{ path: cwd, mode: "write" }] };
const file = join(root, "other.txt");
const request: ReviewRequest = {
	id: "external-1",
	action: { kind: "write", path: file, content: "from the host" },
	access: { write: [file], read: [], network: false },
};
function approved(access: Access): ReviewOf<Approved> {
	return { request, steps: [], state: { is: "approved", access, by: "example", reason: "test" } };
}
async function approve(action: Action) {
	const result = await review({ id: "routine", action, access: "sandbox" }, [sandbox()]);
	if (result.state.is !== "approved") throw new Error("expected approval");
	return { ...result, state: result.state };
}

describe.skipIf("problem" in engine)("execution", () => {
	it("starts no process for a waiting or denied review restored from JSON", async () => {
		const marker = join(cwd, "started");
		const call: ReviewRequest = {
			id: "marker",
			action: { kind: "write", path: marker, content: "unexpected" },
			access: "sandbox",
		};
		const pending = await review(call, [human()]);
		const denied = await review(call, []);
		for (const record of [pending, denied]) {
			const restored = JSON.parse(JSON.stringify(record)) as ReviewOf<Approved>;
			await expect(execute(base, restored)).rejects.toThrow("requires approval");
		}
		expect(existsSync(marker)).toBe(false);
	});
	it("never opens the parent of a missing command grant for writing", async () => {
		const missing = join(root, "new.txt");
		const access = { network: false, write: [missing], read: [] };
		const action = { kind: "run" as const, cwd, command: "echo unexpected > ../sibling.txt" };
		const decision = { ...approved(access), request: { id: "cmd", action, access } };
		await expect(execute(base, decision)).rejects.toThrow(missing);
		expect(existsSync(join(root, "sibling.txt"))).toBe(false);
	});
	it("does not turn a sandbox approval or an unrelated grant into write access", async () => {
		await expect(execute(base, approved("sandbox"))).rejects.toThrow("needs more access");
		await expect(
			execute(base, approved({ network: false, write: [join(root, "other")], read: [file] })),
		).rejects.toThrow("needs more access");
	});
	it("resumes a write from the saved review and rechecks the live policy", async () => {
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
		expect(JSON.stringify(waiting)).toContain("from the host");
		expect(await execute(base, grant)).toMatchObject({ requestId: "external-1", exitCode: 0 });
		expect(readFileSync(file, "utf8")).toBe("from the host");
		const locked: Policy = { ...base, paths: [{ path: file, mode: "read", locked: true }] };
		await expect(execute(locked, grant)).rejects.toThrow("locked");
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
		await execute(base, grant);
		expect(readFileSync(path, "utf8")).toBe("\uFEFFstart\r\nmore\r\ntext\r\nfirst\nnext\nend");
	});

	it.each([
		["a\r\nb\nc", "a\nb\nc", "a\nB\nc", "a\r\nB\nc"],
		["a\rb\nc", "b", "", "a\r\n\nc"],
		["a\rb\nc", "b", "\nB", "a\r\n\nB\nc"],
	])("preserves line breaks when editing %j with %j replaced by %j", async (original, oldText, newText, expected) => {
		const path = join(cwd, "endings");
		writeFileSync(path, original);
		await execute(base, await approve({ kind: "edit", path, edits: [{ oldText, newText }] }));
		expect(readFileSync(path, "utf8")).toBe(expected);
	});

	it.each([
		[[], "at least one"],
		[[{ oldText: "\ud83d", newText: "x" }], "Unicode"],
		[[{ oldText: "start", newText: "\ud800" }], "Unicode"],
		[
			[
				{ oldText: "start", newText: "start" },
				{ oldText: "aaaa", newText: "a" },
			],
			"no change",
		],
		[[{ oldText: "", newText: "add" }], "empty"],
		[[{ oldText: "aaa", newText: "b" }], "not unique"],
		[
			[
				{ oldText: "start", newText: "ok" },
				{ oldText: "missing", newText: "bad" },
			],
			"not found",
		],
		[
			[
				{ oldText: "start", newText: "ok" },
				{ oldText: "art", newText: "bad" },
			],
			"overlap",
		],
		[[{ oldText: "start", newText: "start" }], "no change"],
		[[{ oldText: '"hello"', newText: "hi" }], "not found"],
	])("leaves the original intact for rejected edits %j", async (edits, message) => {
		const path = join(cwd, "unchanged");
		const original = "start aaaa \u201chello\u201d 😀\n";
		writeFileSync(path, original);
		const grant = await approve({ kind: "edit", path, edits });
		await expect(execute(base, grant)).rejects.toThrow(message);
		expect(readFileSync(path, "utf8")).toBe(original);
	});

	it("reports ENOENT for missing action targets", async () => {
		const path = join(cwd, "gone", "absent");
		const actions: Action[] = [
			{ kind: "read", path },
			{ kind: "edit", path, edits: [{ oldText: "a", newText: "b" }] },
			{ kind: "run", cwd: path, command: "true" },
		];
		for (const action of actions) {
			await expect(execute(base, await approve(action))).rejects.toMatchObject({ code: "ENOENT", path });
		}
	});

	it("keeps file errors out of output callbacks and respects exclusive creation", async () => {
		const path = join(cwd, "created");
		const create = await approve({ kind: "write", path, content: "", exclusive: true });
		await execute(base, create);
		writeFileSync(path, "keep");
		const chunks: Buffer[] = [];
		const onOutput = (chunk: Buffer) => chunks.push(chunk);
		await expect(execute(base, create, { onOutput })).rejects.toMatchObject({ code: "EEXIST" });
		expect(chunks).toEqual([]);
		const read = await approve({ kind: "read", path });
		const result = await execute(base, read, { onOutput });
		expect(result.output.length).toBe(0);
		expect(Buffer.concat(chunks).toString()).toBe("keep");
	});

	it("rejects a missing policy entry hidden by an ancestor lock", async () => {
		const denied = join(cwd, "denied");
		mkdirSync(denied);
		const path = join(denied, "missing");
		const grant = await approve({ kind: "run", cwd, command: "true" });
		await expect(
			execute(
				{
					network: false,
					paths: [
						{ path: denied, mode: "deny", locked: true },
						{ path, mode: "read" },
					],
				},
				grant,
			),
		).rejects.toThrow(path);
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
		const result = await execute(policy, decision);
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
		await expect(execute(policy, denied)).rejects.toThrow("locked");
		expect(modeAt(resolvePolicy(policy, access).paths, join(hidden, "secret"))).toBe("deny");
	});

	it.each(["deny", "read", "write"] as const)(
		"refuses missing %s policy paths even for unrelated commands",
		async (mode) => {
			const action = { kind: "run" as const, command: "touch started", cwd };
			const decision = { ...approved("sandbox"), request: { id: "missing", action, access: "sandbox" as const } };
			for (const path of [join(cwd, "absent"), join(cwd, "absent/child")]) {
				for (const locked of [false, true]) {
					const policy = { network: false, paths: [...base.paths, { path, mode, locked }] };
					await expect(execute(policy, decision)).rejects.toThrow(path);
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
			const policy: Policy = { network: false, paths: [{ path: target, mode: "deny" }] };
			const action: Action =
				kind === "read"
					? { kind, path: target }
					: kind === "write"
						? { kind, path: target, content: "after" }
						: { kind, path: target, edits: [{ oldText: "before", newText: "after" }] };
			const access = { network: false, read: kind === "read" ? [target] : [], write: kind !== "read" ? [target] : [] };
			const stages = [human()];
			const pending = await review({ id: kind, action, access }, stages);
			if (pending.state.is !== "waiting") throw Error("expected question");
			expect(pending.state.question.prompt).toContain((kind === "read" ? "read" : "write") + " " + target);
			const result = await resume({ ...pending, state: pending.state }, { choice: "approve" }, stages);
			if (result.state.is !== "approved") throw Error("expected approval");
			const grant = { ...result, state: result.state };
			await expect(execute(policy, { ...grant, state: { ...grant.state, access: "sandbox" } })).rejects.toThrow(
				"approved",
			);
			const locked: Policy = { network: false, paths: [{ path: target, mode: "deny", locked: true }] };
			await expect(execute(locked, grant)).rejects.toThrow("locked");
			const done = await execute(policy, grant);
			expect(done.exitCode).toBe(0);
			expect(done.output.toString()).toBe(kind === "read" ? "before" : "");
			expect(readFileSync(target, "utf8")).toBe(kind === "read" ? "before" : "after");
		},
	);
});
