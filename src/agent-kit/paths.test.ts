import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pinPath, redirected, replaceableLink } from "./paths.ts";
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

	it.runIf(process.platform === "darwin" && process.getuid?.() !== 0)(
		"goes on past such a link, and finds a replaceable one in the place it leads to",
		() => {
			symlinkSync(join(home, ".ssh"), join(home, "linked"));

			expect(replaceableLink(join(root.replace(/^\/private/, ""), "home/linked"))).toBe(join(home, "linked"));
		},
	);
});
