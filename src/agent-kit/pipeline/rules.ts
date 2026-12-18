import { NO_GRANTS, type Grant, type PathRule } from "../../engine/index.ts";
import { covers, intersectAccess } from "./access.ts";
import { stage, type Stage, type StageOptions, type Outcome } from "./review.ts";
import { checkCommandRules } from "./parse.ts";
import { readCommandLine } from "./shell.ts";

/** Matches any command that starts with `words`. */
export type Rule = { words: string[] } & (
	| { outcome: "approve"; access: Grant }
	| { outcome: "deny"; reason?: string }
	/** Harmless next to an approved command, and never a reason to approve a line by itself. */
	| { outcome: "helper" }
);

export function reviewWithRules(
	rules: readonly Rule[],
	command: string,
	requested: Grant = NO_GRANTS,
	paths: readonly PathRule[] = [],
): Outcome {
	const line = readCommandLine(command);
	const matching = line.commands.map((words) => rules.filter((rule) => startsWith(words, rule.words)));
	const denying = matching.flat().find((rule) => rule.outcome === "deny");
	if (denying) return { outcome: "deny", reason: denying.reason ?? `The command matches the rule ${name(denying)}.` };
	if (!line.plain) return { outcome: "pass" };

	const selected = new Set<Rule & { outcome: "approve" }>();
	for (const matches of matching) {
		const approvals = matches.filter((rule) => rule.outcome === "approve");
		if (!approvals.length) {
			if (matches.some((rule) => rule.outcome === "helper")) continue;
			return { outcome: "pass" };
		}
		const longest = Math.max(...approvals.map((rule) => rule.words.length));
		for (const rule of approvals) if (rule.words.length === longest) selected.add(rule);
	}
	if (!selected.size) return { outcome: "pass" };
	const granted = [...selected];
	const access = granted.map((r) => r.access).reduce((left, right) => intersectAccess(left, right, paths));
	if (!covers(access, requested, paths)) return { outcome: "pass" };
	return {
		outcome: "approve",
		access,
		reason: `matches ${granted.length === 1 ? "rule" : "rules"} ${granted.map(name).join(", ")}`,
	};
}

function startsWith(words: readonly string[], prefix: readonly string[]): boolean {
	return prefix.length <= words.length && prefix.every((word, index) => words[index] === word);
}

function name(rule: Rule): string {
	return rule.words.join(" ");
}

/** Reads the path rules of the policy each call is reviewed under, so one stage serves every call. */
export function rules(options: StageOptions & { rules: readonly Rule[] }): Stage {
	checkCommandRules(options?.rules);
	return stage("rules", options, ({ action, access }, _steps, { policy }) =>
		action.kind === "run" ? reviewWithRules(options.rules, action.command, access, policy.paths) : { outcome: "pass" },
	);
}
