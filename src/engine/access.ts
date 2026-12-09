/**
 * Extra reach a command gets on top of the default sandbox. As a person or a model writes it, a path may start with
 * `~` or be relative to the command's directory. Whoever accepts the access makes its paths absolute, and
 * `resolvePolicy` takes no other kind.
 */
export interface SpecificAccess {
	network: boolean;
	write: string[];
	read: string[];
}

/** How a command runs: in the default sandbox, in the sandbox with extras, or with no sandbox. */
export type Access = "sandbox" | "full" | SpecificAccess;

/** Parses an access value from settings. Returns undefined when it is not one. */
export function parseAccess(raw: unknown): Access | undefined {
	if (raw === "sandbox" || raw === "full") return raw;
	if (!isRecord(raw)) return undefined;

	const { network = false, write = [], read = [], ...unknown } = raw;
	if (Object.keys(unknown).length > 0) return undefined;
	if (typeof network !== "boolean" || !isStringArray(write) || !isStringArray(read)) return undefined;
	return { network, write, read };
}

/** Grants everything either side grants. */
export function combineAccess(a: Access, b: Access): Access {
	if (a === "full" || b === "full") return "full";
	if (a === "sandbox") return b;
	if (b === "sandbox") return a;
	return {
		network: a.network || b.network,
		write: [...new Set([...a.write, ...b.write])],
		read: [...new Set([...a.read, ...b.read])],
	};
}

/** One line describing an access value to a person. */
export function describeAccess(access: Access): string {
	if (access === "sandbox") return "the default sandbox";
	if (access === "full") return "no sandbox";

	const extras = [
		...(access.network ? ["network"] : []),
		...(access.write.length > 0 ? [`write ${access.write.join(", ")}`] : []),
		...(access.read.length > 0 ? [`read ${access.read.join(", ")}`] : []),
	];
	return extras.length > 0 ? `the sandbox plus ${extras.join("; ")}` : "the default sandbox";
}

export function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
