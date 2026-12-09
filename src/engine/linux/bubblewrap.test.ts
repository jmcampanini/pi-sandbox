import { describe, expect, it } from "vitest";
import { chooseProcMount, type PathKind, planBubblewrap, type ProcMount } from "./bubblewrap.ts";
import type { Policy } from "../policy.ts";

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
			leftovers: [],
		});
	});

	it("binds each writable path, skipping one that does not exist", () => {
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

		expect(plan.args).toEqual([...BASE, "--bind-try", "/tmp", "/tmp", "--bind-try", "/repo", "/repo"]);
	});

	it("covers a hidden folder with an unreadable empty one and a hidden file with an empty one", () => {
		const plan = planBubblewrap(
			{
				...POLICY,
				paths: [
					{ path: "/home/me/.ssh", mode: "deny" },
					{ path: "/home/me/.netrc", mode: "deny" },
					{ path: "/home/me/.aws", mode: "deny" },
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
			"--bind-try",
			"/home/me/project",
			"/home/me/project",
			"--ro-bind-try",
			"/home/me/project/vendor",
			"/home/me/project/vendor",
			"--bind-try",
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
			"--ro-bind-try",
			"/home/me/.ssh/config",
			"/home/me/.ssh/config",
		]);
	});

	it("protects a path after the writable folder above it, and blocks creating one that is missing", () => {
		const plan = planBubblewrap(
			{
				...POLICY,
				paths: [{ path: "/repo", mode: "write" }],
				readOnly: [
					{ path: "/repo/.pi", placeholder: "folder" },
					{ path: "/repo/.git/hooks", placeholder: "folder" },
					{ path: "/repo/.git/config", placeholder: "file" },
					{ path: "/repo/.git/config.worktree", placeholder: "file" },
				],
			},
			kinds({ "/repo": "folder", "/repo/.git": "folder", "/repo/.git/hooks": "folder", "/repo/.git/config": "file" }),
		);

		expect(plan).toEqual({
			args: [
				...BASE,
				"--bind-try",
				"/repo",
				"/repo",
				"--tmpfs",
				"/repo/.pi",
				"--remount-ro",
				"/repo/.pi",
				"--ro-bind",
				"/repo/.git/hooks",
				"/repo/.git/hooks",
				"--ro-bind",
				"/repo/.git/config",
				"/repo/.git/config",
				"--ro-bind",
				"/dev/null",
				"/repo/.git/config.worktree",
			],
			leftovers: [
				{ path: "/repo/.pi", kind: "folder" },
				{ path: "/repo/.git/config.worktree", kind: "file" },
			],
		});
	});

	it("blocks creating a missing protected path that a rule also hides", () => {
		const plan = planBubblewrap(
			{
				...POLICY,
				paths: [
					{ path: "/repo", mode: "write" },
					{ path: "/repo/.git/config.worktree", mode: "deny" },
				],
				readOnly: [{ path: "/repo/.git/config.worktree", placeholder: "file" }],
			},
			kinds({ "/repo": "folder", "/repo/.git": "folder" }),
		);

		expect(plan).toEqual({
			args: [...BASE, "--bind-try", "/repo", "/repo", "--ro-bind", "/dev/null", "/repo/.git/config.worktree"],
			leftovers: [{ path: "/repo/.git/config.worktree", kind: "file" }],
		});
	});

	it("mounts nothing for a missing protected path in a folder that cannot be written, where it could not be made", () => {
		const plan = planBubblewrap(
			{
				...POLICY,
				paths: [
					{ path: "/repo", mode: "write" },
					{ path: "/repo/.git", mode: "read" },
				],
				readOnly: [{ path: "/repo/.git/config.worktree", placeholder: "file" }],
			},
			kinds({ "/repo": "folder", "/repo/.git": "folder" }),
		);

		expect(plan).toEqual({
			args: [...BASE, "--bind-try", "/repo", "/repo", "--ro-bind-try", "/repo/.git", "/repo/.git"],
			leftovers: [],
		});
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

		expect(plan.args).toEqual([...BASE, "--ro-bind-try", "/", "/", "--dev", "/dev", "--proc", "/proc"]);
	});

	it("keeps the sandbox's own /dev and /proc when one is protected, or a folder above them is", () => {
		const plan = planBubblewrap(
			{
				...POLICY,
				readOnly: [
					{ path: "/", placeholder: "none" },
					{ path: "/dev", placeholder: "none" },
					{ path: "/proc", placeholder: "none" },
				],
			},
			kinds({ "/": "folder", "/dev": "folder", "/proc": "folder" }),
		);

		expect(plan.args).toEqual([...BASE, "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"]);
	});

	it("brings no host folder into the sandbox's own /dev or /proc to protect it", () => {
		const known = kinds({ "/dev/shm": "folder", "/proc/sys": "folder" });
		const readOnly = [
			{ path: "/dev/shm", placeholder: "none" as const },
			{ path: "/proc/sys", placeholder: "none" as const },
		];

		expect(planBubblewrap({ ...POLICY, readOnly }, known).args).toEqual(BASE);
	});

	it("protects a path inside a host folder that a rule brought into the sandbox's own /dev", () => {
		const plan = planBubblewrap(
			{
				...POLICY,
				paths: [{ path: "/dev/shm", mode: "write" }],
				readOnly: [{ path: "/dev/shm/keys", placeholder: "none" }],
			},
			kinds({ "/dev/shm": "folder", "/dev/shm/keys": "folder" }),
		);

		expect(plan.args).toEqual([
			...BASE,
			"--bind-try",
			"/dev/shm",
			"/dev/shm",
			"--ro-bind",
			"/dev/shm/keys",
			"/dev/shm/keys",
		]);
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
			"--ro-bind-try",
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

	it("skips a missing protected path whose folder is missing too", () => {
		const plan = planBubblewrap(
			{
				...POLICY,
				paths: [{ path: "/repo", mode: "write" }],
				readOnly: [{ path: "/repo/.git/hooks", placeholder: "folder" }],
			},
			kinds({ "/repo": "folder" }),
		);

		expect(plan).toEqual({ args: [...BASE, "--bind-try", "/repo", "/repo"], leftovers: [] });
	});

	it("hides a hidden path that is also protected, instead of binding its contents back", () => {
		const plan = planBubblewrap(
			{
				...POLICY,
				paths: [{ path: "/repo/.git/config", mode: "deny" }],
				readOnly: [{ path: "/repo/.git/config", placeholder: "file" }],
			},
			kinds({ "/repo/.git": "folder", "/repo/.git/config": "file" }),
		);

		expect(plan.args).toEqual([...BASE, "--ro-bind", "/dev/null", "/repo/.git/config"]);
	});

	it("leaves a protected path inside a hidden folder hidden, and protects it once a rule opens the folder it is in", () => {
		const readOnly = [{ path: "/work/repo/.pi", placeholder: "folder" as const }];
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
			"--bind-try",
			"/work/repo",
			"/work/repo",
			"--ro-bind",
			"/work/repo/.pi",
			"/work/repo/.pi",
		]);
	});

	describe("a protected folder's exception", () => {
		const records = {
			path: "/main/.git/worktrees",
			placeholder: "folder" as const,
			except: "/main/.git/worktrees/mine",
		};
		const known = kinds({ "/main": "folder", "/main/.git/worktrees": "folder" });

		it("stays read-only when another protection covers it", () => {
			const plan = planBubblewrap(
				{
					...POLICY,
					paths: [{ path: "/main/.git", mode: "write" }],
					readOnly: [{ path: "/main/.git/worktrees", placeholder: "folder" }, records],
				},
				known,
			);

			expect(plan.args.slice(-3)).toEqual(["--ro-bind-try", "/main/.git/worktrees/mine", "/main/.git/worktrees/mine"]);
		});

		it("stays writable inside a writable folder", () => {
			const plan = planBubblewrap(
				{ ...POLICY, paths: [{ path: "/main/.git", mode: "write" }], readOnly: [records] },
				known,
			);

			expect(plan.args).toEqual([
				...BASE,
				"--bind-try",
				"/main/.git",
				"/main/.git",
				"--ro-bind",
				"/main/.git/worktrees",
				"/main/.git/worktrees",
				"--bind-try",
				"/main/.git/worktrees/mine",
				"/main/.git/worktrees/mine",
			]);
		});

		it("comes back read-only inside a folder that can only be read", () => {
			const plan = planBubblewrap(
				{
					...POLICY,
					paths: [
						{ path: "/main", mode: "deny" },
						{ path: "/main/.git", mode: "read" },
					],
					readOnly: [records],
				},
				known,
			);

			expect(plan.args.slice(-9)).toEqual([
				"--ro-bind-try",
				"/main/.git",
				"/main/.git",
				"--ro-bind",
				"/main/.git/worktrees",
				"/main/.git/worktrees",
				"--ro-bind-try",
				"/main/.git/worktrees/mine",
				"/main/.git/worktrees/mine",
			]);
		});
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
