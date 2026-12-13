import { type Access, isRecord } from "../../src/engine/access.ts";
import type { Rule } from "../../src/pipeline/index.ts";
import { isStringArray, object, optional, string } from "./values.ts";
import type { PathReader } from "./settings.ts";

/** Parses an access value from settings. Returns undefined when it is not one. */
function parseAccess(raw: unknown): Access | undefined {
	if (raw === "sandbox") return raw;
	if (!isRecord(raw)) return undefined;

	const { network = false, write = [], read = [], ...unknown } = raw;
	if (Object.keys(unknown).length > 0) return undefined;
	if (typeof network !== "boolean" || !isStringArray(write) || !isStringArray(read)) return undefined;
	return { network, write, read };
}

export function readRule(raw: unknown, at: string, path: PathReader): Rule {
	const rule = object(raw, at, ["words", "outcome", "access", "reason"]);

	const words = rule.words;
	if (!isStringArray(words) || words.length === 0) throw new Error(`${at}.words must be a non-empty array of strings`);
	if (rule.outcome !== "approve" && rule.outcome !== "deny" && rule.outcome !== "helper") {
		throw new Error(`${at}.outcome must be "approve", "deny", or "helper"`);
	}
	if (rule.outcome !== "approve" && rule.access !== undefined)
		throw new Error(`${at}.access belongs only on an "approve" rule`);
	if (rule.outcome !== "deny" && rule.reason !== undefined)
		throw new Error(`${at}.reason belongs only on a "deny" rule`);

	switch (rule.outcome) {
		case "approve": {
			const access = parseAccess(rule.access);
			if (access === undefined) {
				throw new Error(`${at}.access must be "sandbox" or an object with network, write, and read`);
			}
			if (typeof access === "string") return { words, outcome: "approve", access };
			const pinned = (written: string): string[] => {
				const target = path(written, `${at}.access`);
				return "path" in target ? [target.path] : [];
			};
			return {
				words,
				outcome: "approve",
				access: { ...access, write: access.write.flatMap(pinned), read: access.read.flatMap(pinned) },
			};
		}
		case "deny": {
			const reason = optional(rule.reason, `${at}.reason`, string);
			return reason === undefined ? { words, outcome: "deny" } : { words, outcome: "deny", reason };
		}
		case "helper":
			return { words, outcome: "helper" };
	}
}
