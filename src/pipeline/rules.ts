import { type Access, combineAccess, isStringArray, parseAccess } from "../engine/access.ts";
import type { Outcome } from "./review.ts";
import { readCommandLine } from "./shell.ts";
import type { PathReader, StageType } from "./stage-types.ts";
import { array, object, optional, string } from "./values.ts";

/** Matches any command that starts with `words`. */
export type Rule = { words: string[] } & (
	| { outcome: "approve"; access: Access }
	| { outcome: "deny"; reason?: string }
	/** Harmless next to an approved command, and never a reason to approve a line by itself. */
	| { outcome: "helper" }
);

/**
 * Denies a line when any command in it matches a deny rule. Approves a plain line when at least one command
 * matches an approve rule and every other command matches an approve or helper rule, with everything the
 * matching approve rules grant.
 */
export function reviewWithRules(rules: readonly Rule[], command: string): Outcome {
	const line = readCommandLine(command);
	const matching = line.commands.map((words) => rules.filter((rule) => startsWith(words, rule.words)));

	const denying = matching.flat().find((rule) => rule.outcome === "deny");
	if (denying !== undefined)
		return { outcome: "deny", reason: denying.reason ?? `The command matches the rule ${name(denying)}.` };
	if (!line.plain) return { outcome: "pass" };

	const approving = new Set<Rule & { outcome: "approve" }>();
	for (const matches of matching) {
		const approvals = matches.filter((rule) => rule.outcome === "approve");
		if (approvals.length === 0 && !matches.some((rule) => rule.outcome === "helper")) return { outcome: "pass" };
		for (const rule of approvals) approving.add(rule);
	}
	if (approving.size === 0) return { outcome: "pass" };

	const granted = [...approving];
	return {
		outcome: "approve",
		access: granted.map((rule) => rule.access).reduce(combineAccess),
		reason: `matches ${granted.length === 1 ? "rule" : "rules"} ${granted.map(name).join(", ")}`,
	};
}

function startsWith(words: readonly string[], prefix: readonly string[]): boolean {
	return prefix.length <= words.length && prefix.every((word, index) => words[index] === word);
}

function name(rule: Rule): string {
	return rule.words.join(" ");
}

export const rulesStage: StageType<Rule[]> = {
	type: "rules",
	fields: ["rules"],
	read: ({ rules = [] }, { at, path }) =>
		array(rules, `${at}.rules`).map((rule, index) => readRule(rule, `${at}.rules[${index}]`, path)),
	build: (rules) => (request) =>
		request.tool === "bash" ? reviewWithRules(rules, request.command) : { outcome: "pass" },
};

function readRule(raw: unknown, at: string, path: PathReader): Rule {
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
			const access = rule.access === undefined ? "full" : parseAccess(rule.access);
			if (access === undefined) {
				throw new Error(`${at}.access must be "sandbox", "full", or an object with network, write, and read`);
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
