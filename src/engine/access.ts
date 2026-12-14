import { isInside, type PathRule } from "./policy.ts";

/** Extra access for one execution. The host supplies resolved, absolute paths. */
export type SpecificAccess = {
	network: boolean;
	write: string[];
	read: string[];
};

/** How a command runs: in the default sandbox or in the sandbox with extras. */
export type Access = "sandbox" | SpecificAccess;

export function matchesFileAccess(access: Access, kind: "read" | "write" | "edit", path: string): boolean {
	return (
		access === "sandbox" ||
		(!access.network &&
			access.read.length + access.write.length === 1 &&
			access[kind === "edit" ? "write" : kind][0] === path)
	);
}

/** A grant opens its own root, but it cannot erase a stricter rule below it. */
function contains(roots: readonly string[], path: string, mode: "read" | "write", paths: readonly PathRule[]): boolean {
	return roots.some(
		(root) =>
			isInside(path, root) &&
			!paths.some(
				(rule) =>
					(rule.mode === "deny" || (mode === "write" && rule.mode === "read")) &&
					(rule.locked || (rule.path !== root && isInside(rule.path, root))) &&
					isInside(path, rule.path),
			),
	);
}

export function covers(limit: Access, requested: Access, paths: readonly PathRule[]): boolean {
	if (requested === "sandbox") return true;
	return (
		limit !== "sandbox" &&
		(!requested.network || limit.network) &&
		requested.write.every((path) => contains(limit.write, path, "write", paths)) &&
		requested.read.every((path) => contains([...limit.write, ...limit.read], path, "read", paths))
	);
}

export function intersectAccess(left: Access, right: Access, paths: readonly PathRule[]): Access {
	if (left === "sandbox" || right === "sandbox") return "sandbox";
	const both = (mode: "read" | "write", a: string[], b: string[]) => [
		...new Set([...a.filter((p) => contains(b, p, mode, paths)), ...b.filter((p) => contains(a, p, mode, paths))]),
	];
	const network = left.network && right.network;
	const write = both("write", left.write, right.write);
	const read = both("read", [...left.read, ...left.write], [...right.read, ...right.write]).filter(
		(p) => !contains(write, p, "read", paths),
	);
	return network || write.length || read.length ? { network, write, read } : "sandbox";
}

/** One line describing an access value to a person. */
export function describeAccess(access: Access): string {
	if (access === "sandbox") return "the default sandbox";

	const extras = [
		...(access.network ? ["network"] : []),
		...(access.write.length > 0 ? [`write ${access.write.join(", ")}`] : []),
		...(access.read.length > 0 ? [`read ${access.read.join(", ")}`] : []),
	];
	return extras.length > 0 ? `the sandbox plus ${extras.join("; ")}` : "the default sandbox";
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
