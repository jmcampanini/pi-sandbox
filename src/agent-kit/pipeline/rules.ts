import { NO_GRANTS, type PathRule } from "../../engine/index.ts";
import { covers, intersectAccess } from "./access.ts";
import { type Access, stage, type Stage, type StageOptions, type Outcome } from "./review.ts";
import { checkCommandRules } from "./parse.ts";
import { readCommandLine } from "./shell.ts";

/**
 * Matches any command that starts with `words`. A line is approved for the host only when every command in it has
 * a host approval of its own.
 */
export type Rule = { words: string[] } & (
	| { outcome: "approve"; access: Access }
	| { outcome: "deny"; reason?: string }
	/** Harmless next to an approved command, and never a reason to approve a line by itself. */
	| { outcome: "helper" }
);

export function reviewWithRules(
	rules: readonly Rule[],
	command: string,
	requested: Access = { mode: "sandbox", grant: NO_GRANTS },
	paths: readonly PathRule[] = [],
): Outcome {
	const line = readCommandLine(command);
	const matching = line.commands.map((words) => rules.filter((rule) => startsWith(words, rule.words)));
	const denying = matching.flat().find((rule) => rule.outcome === "deny");
	if (denying) return { outcome: "deny", reason: denying.reason ?? `The command matches the rule ${name(denying)}.` };
	if (!line.plain) return { outcome: "pass" };

	const selected = new Set<Rule & { outcome: "approve" }>();
	let helpers = false;
	for (const matches of matching) {
		const approvals = matches.filter((rule) => rule.outcome === "approve");
		if (!approvals.length) {
			if (!matches.some((rule) => rule.outcome === "helper")) return { outcome: "pass" };
			helpers = true;
			continue;
		}
		const longest = Math.max(...approvals.map((rule) => rule.words.length));
		for (const rule of approvals) if (rule.words.length === longest) selected.add(rule);
	}
	if (!selected.size) return { outcome: "pass" };
	const approving = [...selected];
	const reason = `matches ${approving.length === 1 ? "rule" : "rules"} ${approving.map(name).join(", ")}`;
	const grants = approving.flatMap(({ access }) => (access.mode === "sandbox" ? [access.grant] : []));

	if (!grants.length) {
		if (helpers) return { outcome: "pass" };
		return { outcome: "approve", access: { mode: "host" }, reason };
	}
	if (grants.length !== approving.length || requested.mode === "host") return { outcome: "pass" };
	const grant = grants.reduce((left, right) => intersectAccess(left, right, paths));
	if (!covers(grant, requested.grant, paths)) return { outcome: "pass" };
	return { outcome: "approve", access: { mode: "sandbox", grant }, reason };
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
