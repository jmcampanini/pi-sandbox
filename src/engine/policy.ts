import { isAbsolute, resolve, sep } from "node:path";
import { OperationError, RefusalError } from "./operations.ts";

export type PathMode = "deny" | "read" | "write";
export type PathRule =
	| { path: string; mode: "write"; locked?: false }
	| { path: string; mode: "deny" | "read"; locked?: boolean };

export interface Policy {
	network: boolean;
	unixSockets: boolean;
	paths: readonly PathRule[];
}

export interface Grant {
	network: boolean;
	unixSockets: boolean;
	read: readonly string[];
	write: readonly string[];
}

export const NO_GRANTS: Grant = Object.freeze({
	network: false,
	unixSockets: false,
	read: Object.freeze([]),
	write: Object.freeze([]),
});

export type Permission = { path: string; mode: PathMode };

export interface EffectivePolicy {
	network: boolean;
	unixSockets: boolean;
	permissions: readonly Permission[];
}

export function isInside(path: string, folder: string): boolean {
	return path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);
}

export function shallowFirst<T extends { path: string }>(entries: readonly T[]): T[] {
	return entries.toSorted((a, b) => a.path.length - b.path.length || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function closestRule(permissions: readonly Permission[], path: string): Permission | undefined {
	let closest: Permission | undefined;
	for (const rule of permissions) {
		if ((!closest || rule.path.length > closest.path.length) && isInside(path, rule.path)) closest = rule;
	}
	return closest;
}

export function modeAt(permissions: readonly Permission[], path: string): PathMode {
	return closestRule(permissions, path)?.mode ?? "read";
}

/** A private mount replaces the host tree. Only an explicit bind inside it exposes a host descendant. */
export function hostModeAt(
	permissions: readonly Permission[],
	path: string,
	privateMounts: readonly Permission[],
): PathMode | undefined {
	const rule = closestRule(permissions, path);
	const root = closestRule(privateMounts, path)?.path;
	if (
		root &&
		(!rule || rule.path.length < root.length || (rule.path === root && path !== root && rule.mode !== "deny"))
	)
		return undefined;
	return rule?.mode;
}

export function checkAbsolute(path: string, code: "invalid_policy" | "invalid_grant" | "invalid_operation"): void {
	if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0") || resolve(path) !== path) {
		const message = `Expected a normalized absolute path, got ${path}`;
		const detail = typeof path === "string" ? { message, path } : { message };
		if (code === "invalid_operation") throw new OperationError({ code, ...detail });
		throw new RefusalError({ code, ...detail });
	}
}

const REACH = { deny: 0, read: 1, write: 2 };

export function ceiling(paths: readonly PathRule[], path: string): PathMode {
	let cap: PathMode = "write";
	for (const rule of paths) {
		if (rule.locked && isInside(path, rule.path) && REACH[rule.mode] < REACH[cap]) cap = rule.mode;
	}
	return cap;
}

function validateRule(rule: Permission & { locked?: boolean }): void {
	if (!rule || typeof rule !== "object")
		throw new RefusalError({ code: "invalid_policy", message: "Expected a path rule." });
	const { path, mode, locked } = rule;
	checkAbsolute(path, "invalid_policy");
	if (
		typeof mode !== "string" ||
		!Object.hasOwn(REACH, mode) ||
		(locked !== undefined && typeof locked !== "boolean")
	) {
		throw new RefusalError({ code: "invalid_policy", path, message: `Invalid path rule for ${path}.` });
	}
	if (mode === "write" && locked) {
		throw new RefusalError({ code: "invalid_policy", path, message: `A write rule cannot be locked: ${path}` });
	}
}

function checkFlags(value: Policy | Grant): boolean {
	return typeof value.network === "boolean" && typeof value.unixSockets === "boolean";
}

const isArray: (value: unknown) => boolean = Array.isArray;

function validatePolicy(policy: Policy): void {
	if (!policy || !checkFlags(policy) || !isArray(policy.paths)) {
		throw new RefusalError({ code: "invalid_policy", message: "A policy requires network, unixSockets and paths." });
	}
	const seen = new Set<string>();
	for (const rule of policy.paths) {
		validateRule(rule);
		if (seen.has(rule.path)) {
			throw new RefusalError({
				code: "duplicate_path",
				path: rule.path,
				message: `Duplicate policy path: ${rule.path}`,
			});
		}
		seen.add(rule.path);
	}
}

export function compilePolicy(policy: Policy): EffectivePolicy {
	validatePolicy(policy);
	const permissions: Permission[] = [];
	for (const { path, mode } of shallowFirst(policy.paths)) {
		const cap = ceiling(policy.paths, path);
		permissions.push({ path, mode: REACH[mode] > REACH[cap] ? cap : mode });
	}
	return { network: policy.network, unixSockets: policy.unixSockets, permissions };
}

export function validateGrant(grant: Grant): void {
	if (!grant || !checkFlags(grant) || !isArray(grant.write) || !isArray(grant.read)) {
		throw new RefusalError({
			code: "invalid_grant",
			message: "A grant requires network, unixSockets, read and write.",
		});
	}
	for (const path of [...grant.read, ...grant.write]) checkAbsolute(path, "invalid_grant");
}

export function hasGrant(grant: Grant): boolean {
	return grant.network || grant.unixSockets || grant.read.length > 0 || grant.write.length > 0;
}

export function matchesFileGrant(grant: Grant, kind: "read" | "write" | "edit", path: string): boolean {
	return (
		!hasGrant(grant) ||
		(!grant.network &&
			!grant.unixSockets &&
			grant.read.length + grant.write.length === 1 &&
			grant[kind === "read" ? "read" : "write"][0] === path)
	);
}

export function applyGrant(
	policy: Policy,
	base: EffectivePolicy,
	grant: Grant,
	privateMounts: readonly Permission[] = [],
) {
	const rules = new Map(base.permissions.map((permission) => [permission.path, permission]));
	const additional = {
		network: grant.network && !policy.network,
		unixSockets: grant.unixSockets && !policy.unixSockets,
		read: [] as string[],
		write: [] as string[],
	};
	for (const mode of ["write", "read"] as const) {
		for (const { path } of shallowFirst(grant[mode].map((path) => ({ path })))) {
			if (REACH[mode] > REACH[ceiling(policy.paths, path)]) {
				throw new RefusalError({ code: "locked", path, message: `${path} is locked in the sandbox.` });
			}
			const existing = hostModeAt([...rules.values()], path, privateMounts);
			const mount = closestRule(privateMounts, path);
			const fallback = mount && path !== mount.path ? mount.mode : "read";
			if (REACH[existing ?? fallback] >= REACH[mode]) continue;
			additional[mode].push(path);
			rules.set(path, { path, mode });
		}
	}
	const permissions: Permission[] = [];
	for (const rule of shallowFirst([...rules.values()])) {
		if (hostModeAt(permissions, rule.path, privateMounts) === rule.mode) continue;
		permissions.push(rule);
	}
	const effective: EffectivePolicy = {
		network: policy.network || grant.network,
		unixSockets: policy.unixSockets || grant.unixSockets,
		permissions,
	};
	return { effective, additional };
}
