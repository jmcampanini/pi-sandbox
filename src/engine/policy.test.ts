import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pinPath, type Policy, redirected, replaceableLink, resolvePolicy } from "./policy.ts";

describe("resolvePolicy", () => {
	let root: string;
	let home: string;
	let cwd: string;
	let settings: Policy;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "sandbox-policy-")));
		home = join(root, "home");
		cwd = join(home, "project");
		mkdirSync(join(home, ".ssh"), { recursive: true });
		mkdirSync(cwd);
		settings = {
			network: false,

			paths: [
				{ path: cwd, mode: "write" },
				{ path: join(cwd, ".pi"), mode: "read", locked: true },
				{ path: "/scratch", mode: "write" },
				{ path: join(home, ".ssh"), mode: "deny" },
				{ path: join(home, ".aws"), mode: "deny" },
			],
		};
	});

	afterEach(() => {
		rmSync(root, { recursive: true });
	});

	it("gives the default sandbox the base's rules and keeps the protected folder read-only", () => {
		expect(resolvePolicy(settings, "sandbox", { cwd, home })).toEqual({
			network: false,
			paths: settings.paths,
			readOnly: [{ path: join(cwd, ".pi") }],
		});
	});

	it("adds a rule for each path the access grants beyond what the settings give", () => {
		const access = { network: true, write: [join(home, ".npm"), join(cwd, "out")], read: [] };

		const policy = resolvePolicy(settings, access, { cwd, home });

		expect(policy.network).toBe(true);
		expect(policy.paths).toEqual([...settings.paths, { path: join(home, ".npm"), mode: "write" }]);
	});

	it("never takes reach away: a read grant leaves a writable path writable", () => {
		const access = { network: false, write: [], read: [cwd, join(cwd, "src")] };

		expect(resolvePolicy(settings, access, { cwd, home }).paths).toEqual(settings.paths);
	});

	it("never takes reach away: a read grant inside a folder granted for writing leaves it all writable", () => {
		const access = { network: false, write: [join(home, ".ssh")], read: [join(home, ".ssh/config")] };

		expect(resolvePolicy(settings, access, { cwd, home }).paths).toEqual([
			{ path: cwd, mode: "write" },
			{ path: join(cwd, ".pi"), mode: "read", locked: true },
			{ path: "/scratch", mode: "write" },
			{ path: join(home, ".ssh"), mode: "write" },
			{ path: join(home, ".aws"), mode: "deny" },
		]);
	});

	it("opens a hidden path the access names", () => {
		const policy = resolvePolicy(settings, { network: false, write: [], read: [join(home, ".ssh")] }, { cwd, home });

		expect(policy.paths).toEqual([
			{ path: cwd, mode: "write" },
			{ path: join(cwd, ".pi"), mode: "read", locked: true },
			{ path: "/scratch", mode: "write" },
			{ path: join(home, ".ssh"), mode: "read" },
			{ path: join(home, ".aws"), mode: "deny" },
		]);
	});

	it("leaves a hidden path hidden when the access names a folder above it", () => {
		const policy = resolvePolicy(settings, { network: false, write: [home], read: [] }, { cwd, home });

		expect(policy.paths).toEqual([...settings.paths, { path: home, mode: "write" }]);
	});

	it("opens only the granted path inside a hidden one", () => {
		const access = {
			network: false,
			write: [join(home, ".ssh/known_hosts")],
			read: [join(home, ".ssh/config")],
		};

		expect(resolvePolicy(settings, access, { cwd, home }).paths).toEqual([
			...settings.paths,
			{ path: join(home, ".ssh/known_hosts"), mode: "write" },
			{ path: join(home, ".ssh/config"), mode: "read" },
		]);
	});

	it("pins a path to the place its links lead, and notices when a link at the path or above it is new or moved", () => {
		mkdirSync(join(root, "real-cache"));
		mkdirSync(join(root, "other-cache"));
		symlinkSync(join(root, "real-cache"), join(home, ".cache"));
		const cache = pinPath("~/.cache/new", { cwd, home });
		const vendor = pinPath("vendor", { cwd, home });

		expect(cache).toEqual({ spelled: join(home, ".cache/new"), path: join(root, "real-cache/new") });
		expect(vendor).toEqual({ spelled: join(cwd, "vendor"), path: join(cwd, "vendor") });
		expect(redirected([cache, vendor])).toBeUndefined();

		symlinkSync(join(home, ".ssh"), join(cwd, "vendor"));
		expect(redirected([cache, vendor])).toEqual({ path: join(cwd, "vendor"), to: join(home, ".ssh") });

		rmSync(join(home, ".cache"));
		symlinkSync(join(root, "other-cache"), join(home, ".cache"));
		expect(redirected([cache])).toEqual({ path: join(home, ".cache/new"), to: join(root, "other-cache/new") });
	});

	it("finds a link on the way to a path that sits where this user could replace it", () => {
		mkdirSync(join(root, "real/store"), { recursive: true });
		symlinkSync("../real/store", join(home, "relative"));
		symlinkSync(join(home, "missing-target"), join(home, "dangling"));
		symlinkSync("loop-b", join(home, "loop-a"));
		symlinkSync("loop-a", join(home, "loop-b"));

		expect(replaceableLink(join(cwd, "plain/missing"))).toBeUndefined();
		expect(replaceableLink(join(home, "relative/new"))).toBe(join(home, "relative"));
		expect(replaceableLink(join(home, "dangling"))).toBe(join(home, "dangling"));
		expect(replaceableLink(join(home, "loop-a/x"))).toBe(join(home, "loop-a"));
	});

	const systemLink = ["/tmp", "/bin", "/lib"].find((path) =>
		lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink(),
	);
	it.runIf(systemLink !== undefined && process.getuid?.() !== 0)(
		"passes over a link in a folder this user neither owns nor can write",
		() => {
			expect(replaceableLink(join(systemLink!, "sandbox-policy-test-missing"))).toBeUndefined();
		},
	);

	it.runIf(process.platform === "darwin" && process.getuid?.() !== 0)(
		"goes on past such a link, and finds a replaceable one in the place it leads to",
		() => {
			symlinkSync(join(home, ".ssh"), join(home, "linked"));

			expect(replaceableLink(join(root.replace(/^\/private/, ""), "home/linked"))).toBe(join(home, "linked"));
		},
	);

	it("makes a write rule inside a protected path read-only, so it can open a hidden one and no more", () => {
		const hidden = {
			...settings,
			paths: [...settings.paths, { path: join(cwd, ".pi/hidden"), mode: "deny" as const }],
		};

		expect(
			resolvePolicy(
				hidden,
				{ network: false, write: [join(cwd, ".pi/hidden/settings.json")], read: [] },
				{ cwd, home },
			).paths.at(-1),
		).toEqual({ path: join(cwd, ".pi/hidden/settings.json"), mode: "read" });
	});

	it.each(["checkout", "linked worktree"])("leaves Git permissions to the caller in a %s", (kind) => {
		const git = join(cwd, ".git");
		if (kind === "checkout") mkdirSync(git);
		else {
			const shared = join(home, "main/.git");
			const record = join(shared, "worktrees/project");
			mkdirSync(record, { recursive: true });
			mkdirSync(join(shared, "objects"));
			writeFileSync(join(shared, "HEAD"), "ref: refs/heads/main\n");
			writeFileSync(join(record, "gitdir"), git);
			writeFileSync(git, `gitdir: ${record}\n`);
		}
		expect(resolvePolicy({ network: false, paths: [] }, "sandbox", { cwd, home })).toEqual({
			network: false,
			paths: [],
			readOnly: [],
		});
		expect(resolvePolicy({ network: false, paths: [{ path: cwd, mode: "write" }] }, "sandbox", { cwd, home })).toEqual({
			network: false,
			paths: [{ path: cwd, mode: "write" }],
			readOnly: [],
		});
	});
});
