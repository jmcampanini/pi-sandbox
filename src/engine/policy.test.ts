import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pinPath, type Policy, type PolicyBase, redirected, replaceableLink, resolvePolicy } from "./policy.ts";

describe("resolvePolicy", () => {
	let root: string;
	let home: string;
	let cwd: string;
	let settings: PolicyBase;

	const writable = (policy: Policy) => policy.paths.filter((rule) => rule.mode === "write").map((rule) => rule.path);

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "sandbox-policy-")));
		home = join(root, "home");
		cwd = join(home, "project");
		mkdirSync(join(home, ".ssh"), { recursive: true });
		mkdirSync(cwd);
		settings = {
			network: false,
			protected: [".pi"],
			paths: [
				{ path: cwd, mode: "write" },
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
			readOnly: [{ path: join(cwd, ".pi"), placeholder: "folder" }],
		});
	});

	it("adds a rule for each path the access grants beyond what the settings give", () => {
		const access = { network: true, write: [join(home, ".npm"), join(cwd, "out")], read: [] };

		const policy = resolvePolicy(settings, access, { cwd, home });

		expect(policy.network).toBe(true);
		expect(policy.paths).toEqual([...settings.paths, { path: join(home, ".npm"), mode: "write" }]);
	});

	it.each(["cache", "~/.npm"])("refuses a grant for %s, which nobody made absolute", (path) => {
		expect(() => resolvePolicy(settings, { network: false, write: [path], read: [] }, { cwd, home })).toThrow(
			new Error(
				`The granted path ${path} is not absolute. Make a grant's paths absolute where the grant is accepted, with absolutePath.`,
			),
		);
	});

	it("never takes reach away: a read grant leaves a writable path writable", () => {
		const access = { network: false, write: [], read: [cwd, join(cwd, "src")] };

		expect(resolvePolicy(settings, access, { cwd, home }).paths).toEqual(settings.paths);
	});

	it("never takes reach away: a read grant inside a folder granted for writing leaves it all writable", () => {
		const access = { network: false, write: [join(home, ".ssh")], read: [join(home, ".ssh/config")] };

		expect(resolvePolicy(settings, access, { cwd, home }).paths).toEqual([
			{ path: cwd, mode: "write" },
			{ path: "/scratch", mode: "write" },
			{ path: join(home, ".ssh"), mode: "write" },
			{ path: join(home, ".aws"), mode: "deny" },
		]);
	});

	it("opens a hidden path the access names", () => {
		const policy = resolvePolicy(settings, { network: false, write: [], read: [join(home, ".ssh")] }, { cwd, home });

		expect(policy.paths).toEqual([
			{ path: cwd, mode: "write" },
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

	it("keeps a rule for a write grant on a protected path, as a read rule, so that a sandbox still brings the path in", () => {
		const kept = { ...settings, protected: [join(home, "kept")] };
		const access = { network: false, write: [join(home, "kept/notes")], read: [] };

		expect(resolvePolicy(kept, access, { cwd, home }).paths).toEqual([
			...settings.paths,
			{ path: join(home, "kept/notes"), mode: "read" },
		]);
	});

	it("makes a write rule inside a protected path read-only, so it can open a hidden one and no more", () => {
		const hidden = { ...settings, paths: [...settings.paths, { path: join(cwd, ".pi"), mode: "deny" as const }] };

		expect(
			resolvePolicy(
				hidden,
				{ network: false, write: [join(cwd, ".pi/settings.json")], read: [] },
				{ cwd, home },
			).paths.at(-1),
		).toEqual({ path: join(cwd, ".pi/settings.json"), mode: "read" });
	});

	it("protects the hooks and config of a repository's own .git folder", () => {
		mkdirSync(join(cwd, ".git"));
		mkdirSync(join(cwd, "src"));

		const policy = resolvePolicy(settings, "sandbox", { cwd: join(cwd, "src"), home });

		expect(writable(policy)).toContain(join(cwd, ".git"));
		expect(policy.readOnly).toEqual([
			{ path: join(cwd, "src/.pi"), placeholder: "folder" },
			{ path: join(cwd, ".git/hooks"), placeholder: "folder" },
			{ path: join(cwd, ".git/config"), placeholder: "file" },
			{ path: join(cwd, ".git/config.worktree"), placeholder: "file" },
			{ path: join(cwd, ".git/worktrees"), placeholder: "folder" },
		]);
	});

	it("lets a rule in the settings decide for git's folder", () => {
		mkdirSync(join(cwd, ".git"));
		const readOnlyGit = {
			...settings,
			paths: [...settings.paths, { path: join(cwd, ".git"), mode: "read" as const }],
		};

		expect(writable(resolvePolicy(readOnlyGit, "sandbox", { cwd, home }))).toEqual([cwd, "/scratch"]);
	});

	describe("in a linked worktree", () => {
		let shared: string;
		let own: string;

		const gitFolder = (path: string) => {
			mkdirSync(join(path, "objects"), { recursive: true });
			writeFileSync(join(path, "HEAD"), "ref: refs/heads/main\n");
		};
		const granted = () => writable(resolvePolicy(settings, "sandbox", { cwd, home }));
		const NOTHING_EXTRA = () => [cwd, "/scratch"];

		beforeEach(() => {
			shared = join(home, "main/.git");
			own = join(shared, "worktrees/feature");
			gitFolder(shared);
			mkdirSync(own, { recursive: true });
			writeFileSync(join(own, "gitdir"), `${join(cwd, ".git")}\n`);
			writeFileSync(join(cwd, ".git"), `gitdir: ${own}\n`);
		});

		it("makes the shared git folder writable, and protects its hooks, its configs, and the other worktrees' records", () => {
			const policy = resolvePolicy(settings, "sandbox", { cwd, home });

			expect(writable(policy)).toEqual([shared, cwd, "/scratch"]);
			expect(policy.readOnly).toEqual([
				{ path: join(cwd, ".pi"), placeholder: "folder" },
				{ path: join(shared, "hooks"), placeholder: "folder" },
				{ path: join(shared, "config"), placeholder: "file" },
				{ path: join(shared, "config.worktree"), placeholder: "file" },
				{ path: join(shared, "worktrees"), placeholder: "folder", except: own },
				{ path: join(own, "config.worktree"), placeholder: "file" },
			]);
		});

		it("grants nothing when the .git file is repointed at a record that does not name this worktree back", () => {
			const other = join(shared, "worktrees/other");
			mkdirSync(other);
			writeFileSync(join(other, "gitdir"), "/somewhere/else/.git\n");
			writeFileSync(join(cwd, ".git"), `gitdir: ${other}\n`);

			expect(granted()).toEqual(NOTHING_EXTRA());
		});

		it("grants nothing when the .git file is repointed at a folder that is no worktree record", () => {
			writeFileSync(join(cwd, ".git"), `gitdir: ${home}\n`);

			expect(granted()).toEqual(NOTHING_EXTRA());
		});

		it("grants nothing for a record the project made of itself, which would open the folder two levels up", () => {
			const project = join(home, "worktrees/mine");
			mkdirSync(project, { recursive: true });
			writeFileSync(join(project, "gitdir"), `${join(project, ".git")}\n`);
			writeFileSync(join(project, ".git"), `gitdir: ${project}\n`);

			expect(writable(resolvePolicy(settings, "sandbox", { cwd: project, home }))).toEqual(NOTHING_EXTRA());
		});

		it("does not read commondir, which a command could rewrite to widen the grant", () => {
			writeFileSync(join(own, "commondir"), "../../../..\n");

			expect(granted()).toEqual([shared, cwd, "/scratch"]);
		});

		it("grants nothing, and does not wait, when the record's backlink is a pipe", () => {
			rmSync(join(own, "gitdir"));
			execFileSync("mkfifo", [join(own, "gitdir")]);

			expect(granted()).toEqual(NOTHING_EXTRA());
		});
	});

	it("grants nothing for a .git that is a symlink", () => {
		mkdirSync(join(home, "elsewhere"));
		symlinkSync(join(home, "elsewhere"), join(cwd, ".git"));

		expect(writable(resolvePolicy(settings, "sandbox", { cwd, home }))).toEqual([cwd, "/scratch"]);
	});
});
