import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PathRule } from "../engine/index.ts";
import { ifExists, pinPath, redirected, replaceableLink } from "./paths.ts";
describe("configured paths", () => {
	let root: string;
	let home: string;
	let cwd: string;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "sandbox-policy-")));
		home = join(root, "home");
		cwd = join(home, "project");
		mkdirSync(join(home, ".ssh"), { recursive: true });
		mkdirSync(cwd);
	});

	afterEach(() => {
		rmSync(root, { recursive: true });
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

	it("gives a rule for a path that is there and none for a path that is not, looking again on every call", () => {
		const cache: PathRule = { path: join(home, ".cache"), mode: "read", locked: true };
		const below: PathRule = { path: join(home, ".cache/npm/tmp"), mode: "write" };

		expect(ifExists(cache)).toEqual([]);
		expect(ifExists(below)).toEqual([]);

		mkdirSync(join(home, ".cache/npm/tmp"), { recursive: true });
		expect(ifExists(cache)).toEqual([cache]);
		expect(ifExists(below)).toEqual([below]);

		rmSync(join(home, ".cache/npm"), { recursive: true });
		expect(ifExists(cache)).toEqual([cache]);
		expect(ifExists(below)).toEqual([]);
	});

	it.each(["deny", "read", "write"] as const)(
		"refuses a %s rule whose path leads through a link a command could replace, broken or not",
		(mode) => {
			mkdirSync(join(root, "elsewhere/store"), { recursive: true });
			symlinkSync(join(root, "elsewhere"), join(home, "linked"));
			symlinkSync(join(home, "missing-target"), join(home, "dangling"));

			for (const [path, link] of [
				[join(home, "linked"), join(home, "linked")],
				[join(home, "linked/store"), join(home, "linked")],
				[join(home, "linked/absent"), join(home, "linked")],
				[join(home, "dangling"), join(home, "dangling")],
				[join(home, "dangling/below"), join(home, "dangling")],
			] as const) {
				expect(() => ifExists({ path, mode })).toThrow(`leads through ${link}, a link a command could replace`);
			}
		},
	);

	it("refuses a path below a file instead of calling it absent", () => {
		writeFileSync(join(home, "file"), "");

		expect(() => ifExists({ path: join(home, "file/below"), mode: "read" })).toThrow("ENOTDIR");
	});

	it.runIf(process.getuid?.() !== 0)("refuses a path it is not allowed to look at", () => {
		const closed = join(home, "closed");
		mkdirSync(closed, { mode: 0o000 });
		try {
			expect(() => ifExists({ path: join(closed, "inside"), mode: "deny" })).toThrow("EACCES");
		} finally {
			chmodSync(closed, 0o700);
		}
	});

	it.each([
		["a relative path", { path: "project/cache", mode: "read" }],
		["an unexpanded home", { path: "~/.cache", mode: "read" }],
		["a path with a step back in it", { path: "/home/project/../.ssh", mode: "read" }],
		["a path that ends in a slash", { path: "/home/", mode: "read" }],
		["a path with a NUL in it", { path: "/home/\0", mode: "read" }],
		["no path", { mode: "read" }],
		["no mode", { path: "/" }],
		["an unknown mode", { path: "/", mode: "execute" }],
		["a locked write", { path: "/", mode: "write", locked: true }],
		["a lock that is no boolean", { path: "/", mode: "read", locked: "yes" }],
		["no rule", null],
	])("refuses %s", (_what, rule) => {
		expect(() => ifExists(rule as PathRule)).toThrow(/Expected a|Invalid path rule/);
	});

	it.runIf(systemLink !== undefined && process.getuid?.() !== 0)(
		"gives the rule at the place a link nobody here could replace leads to",
		() => {
			const target = realpathSync(systemLink!);

			expect(target).not.toBe(systemLink);
			expect(ifExists({ path: systemLink!, mode: "read" })).toEqual([{ path: target, mode: "read" }]);
		},
	);

	it.runIf(process.platform === "darwin" && process.getuid?.() !== 0)(
		"goes on past such a link, and finds a replaceable one in the place it leads to",
		() => {
			symlinkSync(join(home, ".ssh"), join(home, "linked"));

			expect(replaceableLink(join(root.replace(/^\/private/, ""), "home/linked"))).toBe(join(home, "linked"));
		},
	);
});
