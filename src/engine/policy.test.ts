import { describe, expect, it } from "vitest";
import { applyGrant, compilePolicy, modeAt, NO_GRANTS, type Grant, type Policy, validateGrant } from "./policy.ts";

const base: Policy = {
	network: false,
	unixSockets: false,
	paths: [
		{ path: "/home/project", mode: "write" },
		{ path: "/home/project/.pi", mode: "read", locked: true },
		{ path: "/scratch", mode: "write" },
		{ path: "/home/.ssh", mode: "deny" },
		{ path: "/home/.aws", mode: "deny" },
	],
};
const empty: Policy = { network: false, unixSockets: false, paths: [] };
const resolve = (grant: Grant, policy = base) => applyGrant(policy, compilePolicy(policy), grant);

describe("permission compilation", () => {
	it("retains explicit restrictions when private mounts replace a hidden root", () => {
		const policy: Policy = {
			...empty,
			paths: [
				{ path: "/", mode: "deny" },
				{ path: "/dev", mode: "deny", locked: true },
				{ path: "/proc/sys", mode: "deny", locked: true },
			],
		};
		const base = compilePolicy(policy);
		expect(
			applyGrant(policy, base, NO_GRANTS, [
				{ path: "/dev", mode: "deny" },
				{ path: "/proc", mode: "read" },
			]).effective,
		).toEqual(base);
	});

	it("rejects duplicate declarations instead of losing a lock", () => {
		const paths = [
			{ path: "/work", mode: "deny", locked: true },
			{ path: "/work", mode: "read" },
		] as const;
		expect(() => compilePolicy({ ...empty, paths })).toThrow(/duplicate/i);
	});

	it("rejects locked writes", () => {
		const invalid: unknown = { ...empty, paths: [{ path: "/work", mode: "write", locked: true }] };
		expect(() => compilePolicy(invalid as Policy)).toThrow(/lock/i);
	});

	it("rejects malformed policies and grants from untyped callers", () => {
		for (const invalid of [
			{ network: false, paths: [] },
			{ ...empty, network: "false" },
			{ ...empty, paths: [null] },
			{ ...empty, paths: [{ path: "/work", mode: "allow" }] },
			{ ...empty, paths: [{ path: "/work", mode: "read", locked: "false" }] },
		] as unknown[]) {
			expect(() => compilePolicy(invalid as Policy)).toThrow(
				expect.objectContaining({ reason: expect.objectContaining({ code: "invalid_policy" }) }),
			);
		}
		for (const invalid of [
			"sandbox",
			{ network: false, read: [], write: [] },
			{ ...NO_GRANTS, unixSockets: 1 },
			{ ...NO_GRANTS, read: "/" },
		] as unknown[]) {
			expect(() => validateGrant(invalid as Grant)).toThrow(
				expect.objectContaining({ reason: expect.objectContaining({ code: "invalid_grant" }) }),
			);
		}
	});

	it.each(["relative", "/project/../other", "/project/", "/project\0/other"])(
		"rejects noncanonical input %j even when permission would be redundant",
		(path) => {
			expect(() => compilePolicy({ ...base, paths: [{ path, mode: "read" }] })).toThrow(/absolute path/);
			expect(() => validateGrant({ ...NO_GRANTS, read: [path] })).toThrow(/absolute path/);
		},
	);

	it("eliminates redundant grants in either order", () => {
		for (const write of [
			["/work/out", "/work"],
			["/work", "/work/out"],
		]) {
			const { effective, additional } = resolve({ ...NO_GRANTS, write }, empty);
			expect(effective.permissions).toEqual([{ path: "/work", mode: "write" }]);
			expect(additional.write).toEqual(["/work"]);
		}
	});

	it("leaves Git permissions to the caller", () => {
		expect(modeAt(compilePolicy(empty).permissions, "/home/project/.git")).toBe("read");
		expect(modeAt(compilePolicy(base).permissions, "/home/project/.git")).toBe("write");
	});

	it("resolves the default policy with no grant or second protection list", () => {
		expect(resolve(NO_GRANTS).effective).toEqual({
			network: false,
			unixSockets: false,
			permissions: [
				{ path: "/scratch", mode: "write" },
				{ path: "/home/.aws", mode: "deny" },
				{ path: "/home/.ssh", mode: "deny" },
				{ path: "/home/project", mode: "write" },
				{ path: "/home/project/.pi", mode: "read" },
			],
		});
	});

	it("retains only the requested permissions beyond the baseline", () => {
		const grant = { network: true, unixSockets: true, write: ["/home/.npm", "/home/project/out"], read: ["/scratch"] };
		const { effective, additional } = resolve(grant, { ...base, network: true });
		expect(additional).toEqual({ network: false, unixSockets: true, write: ["/home/.npm"], read: [] });
		expect(effective.network).toBe(true);
		expect(effective.unixSockets).toBe(true);
		expect(modeAt(effective.permissions, "/home/.npm")).toBe("write");
		expect(modeAt(effective.permissions, "/scratch")).toBe("write");
	});

	it("never reduces existing or newly granted writes with a read grant", () => {
		const { effective, additional } = resolve({
			...NO_GRANTS,
			write: ["/home/.ssh"],
			read: ["/home/.ssh/config", "/home/project/src"],
		});
		expect(modeAt(effective.permissions, "/home/.ssh/config")).toBe("write");
		expect(modeAt(effective.permissions, "/home/project/src")).toBe("write");
		expect(additional.read).toEqual([]);
	});

	it("opens only the named descendants inside a hidden directory", () => {
		const { effective } = resolve({ ...NO_GRANTS, write: ["/home/.ssh/known_hosts"], read: ["/home/.ssh/config"] });
		expect(modeAt(effective.permissions, "/home/.ssh/known_hosts")).toBe("write");
		expect(modeAt(effective.permissions, "/home/.ssh/config")).toBe("read");
		expect(modeAt(effective.permissions, "/home/.ssh/other")).toBe("deny");
	});

	it("respects narrower rules beneath an approved parent", () => {
		const { effective } = resolve({ ...NO_GRANTS, write: ["/home"], read: ["/home/.ssh"] });
		expect(modeAt(effective.permissions, "/home/.ssh")).toBe("read");
		expect(modeAt(effective.permissions, "/home/.aws")).toBe("deny");
		expect(modeAt(effective.permissions, "/home/project/.pi")).toBe("read");
		expect(modeAt(effective.permissions, "/home/project2")).toBe("write");
	});

	it("discards overrides beneath a locked deny and rejects explicit grants there", () => {
		const policy: Policy = {
			...empty,
			paths: [
				{ path: "/work/private", mode: "deny", locked: true },
				{ path: "/work/private/secret", mode: "write" },
			],
		};
		const { effective } = resolve({ ...NO_GRANTS, write: ["/work"] }, policy);
		expect(effective.permissions).toEqual([
			{ path: "/work", mode: "write" },
			{ path: "/work/private", mode: "deny" },
		]);
		expect(() => resolve({ ...NO_GRANTS, read: ["/work/private/secret"] }, policy)).toThrow(/locked/);
	});

	it("caps a writable child beneath a locked read and an intervening deny", () => {
		const policy: Policy = {
			...empty,
			paths: [
				{ path: "/work/private/shared", mode: "write" },
				{ path: "/work", mode: "read", locked: true },
				{ path: "/work/private", mode: "deny" },
			],
		};
		const { effective } = resolve(NO_GRANTS, policy);
		expect(modeAt(effective.permissions, "/work/private")).toBe("deny");
		expect(modeAt(effective.permissions, "/work/private/shared")).toBe("read");
		expect(() => resolve({ ...NO_GRANTS, write: ["/work/private/shared"] }, policy)).toThrow(/locked/);
	});

	it("does not let a grant erase a restriction that was redundant before the grant", () => {
		const policy: Policy = {
			...empty,
			paths: [
				{ path: "/work", mode: "read" },
				{ path: "/work/frozen", mode: "read" },
			],
		};
		const { effective } = resolve({ ...NO_GRANTS, write: ["/work"] }, policy);
		expect(modeAt(effective.permissions, "/work/frozen")).toBe("read");
	});
});
