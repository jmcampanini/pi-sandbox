import { describe, expect, it } from "vitest";
import { chooseProcMount, type PathKind, planBubblewrap, type ProcMount } from "./bubblewrap.ts";
import type { ResolvedPolicy as Policy } from "../policy.ts";

const BASE = ["--ro-bind", "/", "/", "--dev", "/dev", "--unshare-pid", "--proc", "/proc", "--die-with-parent"];
const POLICY: Policy = { network: true, paths: [], readOnly: [] };

const kinds =
	(known: Record<string, PathKind>) =>
	(path: string): PathKind =>
		known[path] ?? "missing";

describe("planBubblewrap", () => {
	it("mounts everything read-only and cuts the network", () => {
		expect(planBubblewrap({ ...POLICY, network: false }, kinds({}))).toEqual({
			args: [...BASE, "--unshare-net"],
		});
	});

	it("binds every writable path without silently skipping missing sources", () => {
		const plan = planBubblewrap(
			{
				...POLICY,
				paths: [
					{ path: "/tmp", mode: "write" },
					{ path: "/repo", mode: "write" },
				],
			},
			kinds({}),
		);

		expect(plan.args).toEqual([...BASE, "--bind", "/tmp", "/tmp", "--bind", "/repo", "/repo"]);
	});

	it("covers a hidden folder with an unreadable empty one and a hidden file with an empty one", () => {
		const plan = planBubblewrap(
			{
				...POLICY,
				paths: [
					{ path: "/home/me/.ssh", mode: "deny" },
					{ path: "/home/me/.netrc", mode: "deny" },
				],
			},
			kinds({ "/home/me/.ssh": "folder", "/home/me/.netrc": "file" }),
		);

		expect(plan.args).toEqual([
			...BASE,
			"--perms",
			"0000",
			"--tmpfs",
			"/home/me/.ssh",
			"--ro-bind",
			"/dev/null",
			"/home/me/.netrc",
		]);
	});

	it("mounts a path after every folder above it, whatever order the rules come in", () => {
		const plan = planBubblewrap(
			{
				...POLICY,
				paths: [
					{ path: "/home/me/project/vendor/patches", mode: "write" },
					{ path: "/home/me/project/vendor", mode: "read" },
					{ path: "/home/me/project", mode: "write" },
					{ path: "/home/me", mode: "deny" },
				],
			},
			kinds({ "/home/me": "folder" }),
		);

		expect(plan.args).toEqual([
			...BASE,
			"--perms",
			"0111",
			"--tmpfs",
			"/home/me",
			"--bind",
			"/home/me/project",
			"/home/me/project",
			"--ro-bind",
			"/home/me/project/vendor",
			"/home/me/project/vendor",
			"--bind",
			"/home/me/project/vendor/patches",
			"/home/me/project/vendor/patches",
		]);
	});

	it("lets a hidden folder be entered only when a path inside it is open", () => {
		const plan = planBubblewrap(
			{
				...POLICY,
				paths: [
					{ path: "/home/me/.ssh", mode: "deny" },
					{ path: "/home/me/.ssh2", mode: "deny" },
					{ path: "/home/me/.ssh2/keys", mode: "deny" },
					{ path: "/home/me/.ssh/config", mode: "read" },
				],
			},
			kinds({ "/home/me/.ssh": "folder", "/home/me/.ssh2": "folder", "/home/me/.ssh2/keys": "folder" }),
		);

		expect(plan.args).toEqual([
			...BASE,
			"--perms",
			"0111",
			"--tmpfs",
			"/home/me/.ssh",
			"--perms",
			"0000",
			"--tmpfs",
			"/home/me/.ssh2",
			"--perms",
			"0000",
			"--tmpfs",
			"/home/me/.ssh2/keys",
			"--ro-bind",
			"/home/me/.ssh/config",
			"/home/me/.ssh/config",
		]);
	});

	it("rejects a vanished deny target instead of omitting its mask", () => {
		expect(() => planBubblewrap({ ...POLICY, paths: [{ path: "/hidden", mode: "deny" }] }, kinds({}))).toThrow(
			"/hidden",
		);
	});

	it("keeps the sandbox's own /dev and /proc whatever a rule says about them or about a folder above them", () => {
		const plan = planBubblewrap(
			{
				...POLICY,
				paths: [
					{ path: "/", mode: "read" },
					{ path: "/proc", mode: "read" },
					{ path: "/dev", mode: "write" },
				],
			},
			kinds({}),
		);

		expect(plan.args).toEqual([...BASE, "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"]);
	});

	it("keeps the host's /proc, read-only, when it cannot mount its own, under a rule that reads a folder above it", () => {
		const plan = planBubblewrap({ ...POLICY, paths: [{ path: "/", mode: "read" }] }, kinds({}), "inherited");

		expect(plan.args).toEqual([
			"--ro-bind",
			"/",
			"/",
			"--dev",
			"/dev",
			"--unshare-pid",
			"--die-with-parent",
			"--ro-bind",
			"/",
			"/",
			"--dev",
			"/dev",
		]);
	});

	it.each(["/", "/proc/sys"])("refuses to make %s writable when it keeps the host's /proc", (path) => {
		expect(() => planBubblewrap({ ...POLICY, paths: [{ path, mode: "write" }] }, kinds({}), "inherited")).toThrow(
			`${path} cannot be writable in the sandbox on this machine`,
		);
	});

	it("hides a hidden path that is also protected, instead of binding its contents back", () => {
		const plan = planBubblewrap(
			{
				...POLICY,
				paths: [{ path: "/repo/.git/config", mode: "deny" }],
				readOnly: [{ path: "/repo/.git/config" }],
			},
			kinds({ "/repo/.git": "folder", "/repo/.git/config": "file" }),
		);

		expect(plan.args).toEqual([...BASE, "--ro-bind", "/dev/null", "/repo/.git/config"]);
	});

	it("leaves a protected path inside a hidden folder hidden, and protects it once a rule opens the folder it is in", () => {
		const readOnly = [{ path: "/work/repo/.pi" }];
		const known = kinds({ "/work": "folder", "/work/repo": "folder", "/work/repo/.pi": "folder" });

		const hidden = planBubblewrap({ ...POLICY, paths: [{ path: "/work", mode: "deny" }], readOnly }, known);
		const opened = planBubblewrap(
			{
				...POLICY,
				paths: [
					{ path: "/work", mode: "deny" },
					{ path: "/work/repo", mode: "write" },
				],
				readOnly,
			},
			known,
		);

		expect(hidden.args).toEqual([...BASE, "--perms", "0000", "--tmpfs", "/work"]);
		expect(opened.args).toEqual([
			...BASE,
			"--perms",
			"0111",
			"--tmpfs",
			"/work",
			"--bind",
			"/work/repo",
			"/work/repo",
			"--ro-bind",
			"/work/repo/.pi",
			"/work/repo/.pi",
		]);
	});
});

describe("chooseProcMount", () => {
	const REFUSED = "bwrap: Can't mount proc on /newroot/proc: Invalid argument";
	const trials = (results: Partial<Record<ProcMount, string>>) => {
		const tried: ProcMount[] = [];
		const trial = (proc: ProcMount) => {
			tried.push(proc);
			return results[proc];
		};
		return { tried, trial };
	};

	it("gives the sandbox its own /proc where it can have one", () => {
		const { tried, trial } = trials({});

		expect(chooseProcMount(trial)).toBe("own");
		expect(tried).toEqual(["own"]);
	});

	it.each([REFUSED, "bwrap: Can't mount proc on /proc: Operation not permitted"])(
		"keeps the host's /proc only when the kernel refused a fresh one and the host's works: %s",
		(refused) => {
			expect(chooseProcMount(trials({ own: refused }).trial)).toBe("inherited");
		},
	);

	it("reports the refused /proc when the host's does not work either", () => {
		expect(chooseProcMount(trials({ own: REFUSED, inherited: "bwrap: something else" }).trial)).toEqual({
			failure: REFUSED,
		});
	});

	it("never tries the host's /proc after any other failure", () => {
		const failure = "bwrap: Creating new namespace failed: Operation not permitted";
		const { tried, trial } = trials({ own: failure });

		expect(chooseProcMount(trial)).toEqual({ failure });
		expect(tried).toEqual(["own"]);
	});
});
