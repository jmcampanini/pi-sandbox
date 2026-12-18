import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, it, expect } from "vitest";
import { createEngine, NO_GRANTS, type Grant } from "@jmcampanini/pi-sandbox/engine";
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
	prepare,
} from "@jmcampanini/pi-sandbox/convenience";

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
const request: ReviewRequest = {
	id: "external-1",
	action: { kind: "write", path: file, content: "from the host" },
	access: { ...NO_GRANTS, write: [file] },
};
function approved(access: Grant): ReviewOf<Approved> {
	return { request, steps: [], state: { is: "approved", access, by: "example", reason: "test" } };
}
async function approve(action: Action) {
	const result = await review({ id: "routine", action, access: NO_GRANTS }, [sandbox()]);
	if (result.state.is !== "approved") throw new Error("expected approval");
	return { ...result, state: result.state };
}

describe.skipIf(!engine)("execution", () => {
	it("prepares exact file access and translates commands and text writes for a reused engine", async () => {
		if (!engine) throw new Error("A real sandbox is required.");
		const action = { kind: "write" as const, path: join(root, "one"), content: "café" };
		expect(await prepare(base, action, NO_GRANTS, { engine })).toMatchObject({
			is: "needs-access",
			grant: { ...NO_GRANTS, write: [action.path] },
		});
		const write = await approve({ ...action, path: join(cwd, "text") });
		await execute(base, write, { engine });
		const run = await approve({ kind: "run", command: "cat text && printf '!'", cwd });
		expect((await execute(base, run, { engine })).output.toString()).toBe("café!");
	});

	it("starts no process for a waiting or denied review restored from JSON", async () => {
		const marker = join(cwd, "started");
		const call: ReviewRequest = {
			id: "marker",
			action: { kind: "write", path: marker, content: "unexpected" },
			access: NO_GRANTS,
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
		const access = { network: false, unixSockets: false, write: [missing], read: [] };
		const action = { kind: "run" as const, cwd, command: "echo unexpected > ../sibling.txt" };
		const decision = { ...approved(access), request: { id: "cmd", action, access } };
		await expect(execute(base, decision)).rejects.toThrow(missing);
		expect(existsSync(join(root, "sibling.txt"))).toBe(false);
	});
	it("does not turn a sandbox approval or an unrelated grant into write access", async () => {
		await expect(execute(base, approved(NO_GRANTS))).rejects.toThrow("needs more access");
		await expect(
			execute(base, approved({ network: false, unixSockets: false, write: [join(root, "other")], read: [file] })),
		).rejects.toThrow("needs more access");
	});
	it("resumes a write from the saved review and rechecks the live policy", async () => {
		const stages = [sandbox(), human()];
		const waiting = await review(request, stages);
		if (waiting.state.is !== "waiting") throw Error("expected a question");
		const result = await resume(
			JSON.parse(JSON.stringify(waiting)) as ReviewOf<import("@jmcampanini/pi-sandbox/convenience").Waiting>,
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

	it("rejects saved exclusive writes without overwriting files or streaming diagnostics", async () => {
		const path = join(cwd, "created");
		const create = await approve({ kind: "write", path, content: "" });
		const legacy = JSON.parse(JSON.stringify(create)) as ReviewOf<Approved>;
		Object.assign(legacy.request.action, { exclusive: true });
		writeFileSync(path, "keep");
		const chunks: Buffer[] = [];
		const onOutput = (chunk: Buffer) => chunks.push(chunk);
		await expect(execute(base, legacy, { onOutput })).rejects.toThrow("Exclusive");
		await expect(
			execute(base, await approve({ kind: "read", path: join(cwd, "absent") }), { onOutput }),
		).rejects.toMatchObject({ code: "ENOENT" });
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
					unixSockets: false,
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
			unixSockets: false,
			paths: [
				...base.paths,
				{ path: hidden, mode: "deny", locked: true },
				{ path: join(hidden, "secret"), mode: "write" },
				{ path: protectedFile, mode: "read", locked: true },
			],
		};
		const access = { network: false, unixSockets: false, write: [cwd, protectedFile], read: [join(hidden, "secret")] };
		const decision = {
			...approved(access),
			request: {
				id: "test",
				action: { kind: "run" as const, command: "cat hidden/secret; echo x > notes", cwd },
				access,
			},
		};
		await expect(execute(policy, decision)).rejects.toMatchObject({ code: "locked" });
		const result = await execute(policy, {
			...decision,
			state: { ...decision.state, access: { ...NO_GRANTS, write: [cwd] } },
		});
		expect(result.exitCode).not.toBe(0);
		expect(result.output.toString()).not.toContain("confidential");
		expect(readFileSync(protectedFile, "utf8")).toBe("original");
		const denied = {
			...decision,
			request: {
				...decision.request,
				action: { kind: "read" as const, path: join(hidden, "secret") },
				access: NO_GRANTS,
			},
			state: { ...decision.state, access: NO_GRANTS },
		};
		await expect(execute(policy, denied)).rejects.toThrow("locked");
	});

	it.each(["deny", "read", "write"] as const)(
		"refuses missing %s policy paths even for unrelated commands",
		async (mode) => {
			const action = { kind: "run" as const, command: "touch started", cwd };
			const decision = { ...approved(NO_GRANTS), request: { id: "missing", action, access: NO_GRANTS } };
			for (const path of [join(cwd, "absent"), join(cwd, "absent/child")]) {
				for (const locked of [false, true]) {
					if (mode === "write" && locked) continue;
					const policy: Policy = {
						...base,
						paths: [...base.paths, mode === "write" ? { path, mode } : { path, mode, locked }],
					};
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
			const pending = await review({ id: kind, action, access }, stages);
			if (pending.state.is !== "waiting") throw Error("expected question");
			expect(pending.state.question.prompt).toContain((kind === "read" ? "read" : "write") + " " + target);
			const result = await resume({ ...pending, state: pending.state }, { choice: "approve" }, stages);
			if (result.state.is !== "approved") throw Error("expected approval");
			const grant = { ...result, state: result.state };
			await expect(execute(policy, { ...grant, state: { ...grant.state, access: NO_GRANTS } })).rejects.toThrow(
				"approved",
			);
			const locked: Policy = {
				network: false,
				unixSockets: false,
				paths: [{ path: target, mode: "deny", locked: true }],
			};
			await expect(execute(locked, grant)).rejects.toThrow("locked");
			const done = await execute(policy, grant);
			expect(done.exitCode).toBe(0);
			expect(done.output.toString()).toBe(kind === "read" ? "before" : "");
			expect(readFileSync(target, "utf8")).toBe(kind === "read" ? "before" : "after");
		},
	);
});
