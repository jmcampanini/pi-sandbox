import { isInside, type Grant, type PathRule } from "../../engine/index.ts";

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

export function covers(limit: Grant, requested: Grant, paths: readonly PathRule[]): boolean {
	return (
		(!requested.unixSockets || limit.unixSockets) &&
		(!requested.network || limit.network) &&
		requested.write.every((path) => contains(limit.write, path, "write", paths)) &&
		requested.read.every((path) => contains([...limit.write, ...limit.read], path, "read", paths))
	);
}

export function intersectAccess(left: Grant, right: Grant, paths: readonly PathRule[]): Grant {
	const both = (mode: "read" | "write", a: readonly string[], b: readonly string[]) => [
		...new Set([...a.filter((p) => contains(b, p, mode, paths)), ...b.filter((p) => contains(a, p, mode, paths))]),
	];
	const network = left.network && right.network;
	const write = both("write", left.write, right.write);
	const read = both("read", [...left.read, ...left.write], [...right.read, ...right.write]).filter(
		(p) => !contains(write, p, "read", paths),
	);
	return { network, unixSockets: left.unixSockets && right.unixSockets, write, read };
}
