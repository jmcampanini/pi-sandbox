import { describe, expect, it } from "vitest";
import { chooseProcMount, type Host, type PathKind, planBubblewrap, type ProcMount } from "./bubblewrap.ts";
import type { EffectivePolicy } from "../policy.ts";

const BASE = [
	"--unshare-user",
	"--ro-bind",
	"/",
	"/",
	"--dev",
	"/dev",
	"--unshare-pid",
	"--proc",
	"/proc",
	"--die-with-parent",
];
const INHERITED_BASE = BASE.filter((arg) => arg !== "--proc" && arg !== "/proc");
const POLICY: EffectivePolicy = { network: true, unixSockets: false, permissions: [] };

const kinds =
	(known: Record<string, PathKind>) =>
	(path: string): PathKind =>
		known[path] ?? "missing";
const host = (known: Record<string, PathKind> = {}, extra: Partial<Host> = {}): Host => ({
	proc: "own",
	kindOf: kinds(known),
	kept: [],
	...extra,
});

describe("planBubblewrap", () => {
	it("mounts everything read-only and cuts the network", () => {
		expect(planBubblewrap({ ...POLICY, network: false }, host())).toEqual([...BASE, "--unshare-net"]);
	});

	it("binds every writable path", () => {
		const args = planBubblewrap(
			{
				...POLICY,
				permissions: [
					{ path: "/tmp", mode: "write" },
					{ path: "/repo", mode: "write" },
				],
			},
			host(),
		);

		expect(args).toEqual([...BASE, "--bind", "/tmp", "/tmp", "--bind", "/repo", "/repo"]);
	});

	it("covers a hidden folder with an unreadable empty one and a hidden file with an empty one", () => {
		const args = planBubblewrap(
			{
				...POLICY,
				permissions: [
					{ path: "/home/me/.ssh", mode: "deny" },
					{ path: "/home/me/.netrc", mode: "deny" },
				],
			},
			host({ "/home/me/.ssh": "folder", "/home/me/.netrc": "file" }),
		);

		expect(args).toEqual([
			...BASE,
			"--perms",
			"0000",
			"--tmpfs",
			"/home/me/.ssh",
			"--ro-bind",
			"/dev/null",
			"/home/me/.netrc",
			"--remount-ro",
			"/home/me/.ssh",
		]);
	});

	it("mounts a path after every folder above it, whatever order the rules come in", () => {
		const args = planBubblewrap(
			{
				...POLICY,
				permissions: [
					{ path: "/home/me/project/vendor/patches", mode: "write" },
					{ path: "/home/me/project/vendor", mode: "read" },
					{ path: "/home/me/project", mode: "write" },
					{ path: "/home/me", mode: "deny" },
				],
			},
			host({ "/home/me": "folder" }),
		);

		expect(args).toEqual([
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
			"--remount-ro",
			"/home/me",
		]);
	});

	it("lets a hidden folder be entered only when a path inside it is open", () => {
		const args = planBubblewrap(
			{
				...POLICY,
				permissions: [
					{ path: "/home/me/.ssh", mode: "deny" },
					{ path: "/home/me/.ssh2", mode: "deny" },
					{ path: "/home/me/.ssh2/keys", mode: "deny" },
					{ path: "/home/me/.ssh/config", mode: "read" },
				],
			},
			host({ "/home/me/.ssh": "folder", "/home/me/.ssh2": "folder", "/home/me/.ssh2/keys": "folder" }),
		);

		expect(args).toEqual([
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
			"--remount-ro",
			"/home/me/.ssh",
			"--remount-ro",
			"/home/me/.ssh2",
			"--remount-ro",
			"/home/me/.ssh2/keys",
		]);
	});

	it("rejects a vanished deny target instead of omitting its mask", () => {
		expect(() => planBubblewrap({ ...POLICY, permissions: [{ path: "/hidden", mode: "deny" }] }, host())).toThrow(
			"/hidden",
		);
	});

	it("holds in place every writable folder above a path that is read-only or hidden", () => {
		const args = planBubblewrap(
			{
				...POLICY,
				permissions: [
					{ path: "/repo", mode: "write" },
					{ path: "/repo/.git/hooks", mode: "read" },
					{ path: "/repo/a/b/secret", mode: "deny" },
				],
			},
			host({ "/repo/a/b/secret": "file" }),
		);

		expect(args).toEqual([
			...BASE,
			"--bind",
			"/repo",
			"/repo",
			"--bind",
			"/repo/a",
			"/repo/a",
			"--bind",
			"/repo/a/b",
			"/repo/a/b",
			"--bind",
			"/repo/.git",
			"/repo/.git",
			"--ro-bind",
			"/repo/.git/hooks",
			"/repo/.git/hooks",
			"--ro-bind",
			"/dev/null",
			"/repo/a/b/secret",
		]);
	});

	it("keeps the sandbox's own programs read-only and in place under a writable folder, and hidden under a hidden one", () => {
		const kept = ["/opt/node/bin/node", "/usr/bin/bwrap"];
		const known = { "/usr": "folder" } as const;

		const writable = planBubblewrap(
			{ ...POLICY, permissions: [{ path: "/opt", mode: "write" }] },
			host(known, { kept }),
		);
		const hidden = planBubblewrap({ ...POLICY, permissions: [{ path: "/usr", mode: "deny" }] }, host(known, { kept }));

		expect(writable).toEqual([
			...BASE,
			"--bind",
			"/opt",
			"/opt",
			"--bind",
			"/opt/node",
			"/opt/node",
			"--bind",
			"/opt/node/bin",
			"/opt/node/bin",
			"--ro-bind",
			"/usr/bin/bwrap",
			"/usr/bin/bwrap",
			"--ro-bind",
			"/opt/node/bin/node",
			"/opt/node/bin/node",
		]);
		expect(hidden).toEqual([
			...BASE,
			"--perms",
			"0000",
			"--tmpfs",
			"/usr",
			"--ro-bind",
			"/opt/node/bin/node",
			"/opt/node/bin/node",
			"--remount-ro",
			"/usr",
		]);
	});

	it("keeps the sandbox's own /dev and /proc under a rule that reads or writes them or a folder above them", () => {
		const args = planBubblewrap(
			{
				...POLICY,
				permissions: [
					{ path: "/", mode: "write" },
					{ path: "/proc", mode: "read" },
					{ path: "/dev", mode: "write" },
					{ path: "/dev/shm/frozen", mode: "read" },
				],
			},
			host(),
		);

		expect(args).toEqual([
			...BASE,
			"--bind",
			"/",
			"/",
			"--dev",
			"/dev",
			"--proc",
			"/proc",
			"--ro-bind",
			"/dev/shm/frozen",
			"/dev/shm/frozen",
		]);
	});

	it("never binds a host ancestor to protect a path inside the private proc mount", () => {
		const args = planBubblewrap(
			{
				...POLICY,
				permissions: [
					{ path: "/proc", mode: "write" },
					{ path: "/proc/sys/kernel", mode: "deny" },
				],
			},
			host({ "/proc/sys/kernel": "folder" }),
		);
		expect(args).toEqual([
			...BASE,
			"--perms",
			"0000",
			"--tmpfs",
			"/proc/sys/kernel",
			"--remount-ro",
			"/proc/sys/kernel",
		]);
	});

	it("gives a sandbox with everything hidden its own /dev and /proc back, and hides either one that is named", () => {
		const known = { "/": "folder", "/proc": "folder" } as const;

		expect(planBubblewrap({ ...POLICY, permissions: [{ path: "/", mode: "deny" }] }, host(known))).toEqual([
			...BASE,
			"--perms",
			"0111",
			"--tmpfs",
			"/",
			"--dev",
			"/dev",
			"--proc",
			"/proc",
			"--remount-ro",
			"/",
		]);
		expect(planBubblewrap({ ...POLICY, permissions: [{ path: "/proc", mode: "deny" }] }, host(known))).toEqual([
			...BASE,
			"--perms",
			"0000",
			"--tmpfs",
			"/proc",
			"--remount-ro",
			"/proc",
		]);
	});

	it.each(["read", "write"] as const)(
		"refuses to bring part of the host's /proc into the sandbox's own to %s",
		(mode) => {
			expect(() => planBubblewrap({ ...POLICY, permissions: [{ path: "/proc/1234", mode }] }, host())).toThrow(
				"/proc/1234 cannot be opened in the sandbox",
			);
		},
	);

	it("keeps the host's /proc, read-only, when it cannot mount its own, under a rule that reads a folder above it", () => {
		const args = planBubblewrap(
			{ ...POLICY, permissions: [{ path: "/", mode: "read" }] },
			host({}, { proc: "inherited" }),
		);

		expect(args).toEqual([...INHERITED_BASE, "--ro-bind", "/", "/", "--dev", "/dev"]);
	});

	it.each(["/", "/proc", "/proc/sys"])("refuses to make %s writable when it keeps the host's /proc", (path) => {
		expect(() =>
			planBubblewrap({ ...POLICY, permissions: [{ path, mode: "write" }] }, host({}, { proc: "inherited" })),
		).toThrow(`${path} cannot be writable in the sandbox on this machine`);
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
