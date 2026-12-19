import { setTimeout as sleep } from "node:timers/promises";
import {
	stage,
	type Stage,
	type StageOptions,
	actionName,
	type Denied,
	type Outcome,
	type ReviewContext,
	type ReviewRequest,
	type Step,
} from "../pipeline/review.ts";
import type { EvidenceEntry } from "./evidence.ts";
import { type ReviewPrompt, reviewPrompt } from "./prompt.ts";

/** A model as its host names it, `provider/id` in settings. */
export interface ModelRef {
	provider: string;
	id: string;
}

/** The settings only a model stage takes. */
export interface ModelSettings {
	model: ModelRef;

	/** Rules of the user's own that the reviewer follows. */
	additionalRules: string[];
}

const RISK_LEVELS = ["low", "medium", "high", "critical"] as const;
const AUTHORIZATIONS = ["unknown", "low", "medium", "high"] as const;

/** What the reviewing model answers. The names are the ones the Codex reviewer model was trained on. */
export type Verdict = {
	outcome: "allow" | "deny";
	risk_level: (typeof RISK_LEVELS)[number];
	user_authorization: (typeof AUTHORIZATIONS)[number];
	rationale: string;
};

/** Sends one request and resolves to the model's text. Rejects when the model gave no answer. */
export type Ask = (prompt: ReviewPrompt, signal: AbortSignal) => Promise<string>;

/** What a model stage needs from the host for one tool call. */
export interface ReviewerHost {
	/** The session so far, oldest first, without the call under review. */
	evidence(): EvidenceEntry[];
	/** Throws when the host has no such model. */
	connect(model: ModelRef): Ask;
	/** Tells the user what the call is waiting for. */
	progress(message: string): void;
	/** Aborts when the user cancels the call. */
	cancelled?: AbortSignal | undefined;
}

/** What a model stage is given for one call: the policy in force and the host that reaches the session and the model. */
export type ModelReviewContext = ReviewContext & { host: ReviewerHost };

const DEADLINE_SECONDS = 90;
const ATTEMPTS = 3;
const FIRST_PAUSE_MS = 200;

/** Asks a model whether the call may go ahead. Anything short of a whole verdict throws, and the stage's `onError` decides. */
export async function reviewWithModel(
	settings: ModelSettings,
	{ policy, host }: ModelReviewContext,
	request: ReviewRequest,
	steps: readonly Step[],
): Promise<Outcome> {
	const ask = host.connect(settings.model);
	const prompt = reviewPrompt({
		rules: settings.additionalRules,
		policy,
		evidence: host.evidence(),
		steps,
		request,
	});

	host.progress(`Waiting for ${settings.model.provider}/${settings.model.id} to review this ${actionName(request)}.`);
	const verdict = await askForVerdict(ask, prompt, host.cancelled);

	const refused = refusedByPolicy(verdict);
	if (refused !== undefined) return { outcome: "deny", reason: `${refused} ${verdict.rationale}`, data: verdict };
	if (verdict.outcome === "deny") return { outcome: "deny", reason: verdict.rationale, data: verdict };
	return {
		outcome: "approve",
		access: request.access,
		reason: verdict.rationale,
		data: verdict,
	};
}

export function model(options: StageOptions & ModelSettings): Stage<ModelReviewContext> {
	if (!Array.isArray(options.additionalRules) || options.additionalRules.some((rule) => typeof rule !== "string")) {
		throw new Error("Provide additionalRules as an array of strings. Use [] for no additional rules.");
	}
	return stage("model", options, (request, steps, context) => reviewWithModel(options, context, request, steps));
}

/** The reviewing model's verdict, when the stage that denied was a model stage. */
export function denyingVerdict(review: Denied): Verdict | undefined {
	const data = review.steps.findLast((step) => step.stage === review.by)?.outcome.data;
	return isVerdict(data) ? data : undefined;
}

/** Reads a verdict out of the model's text, which may wrap the JSON in other words. Returns undefined unless all four fields are there. */
export function parseVerdict(text: string): Verdict | undefined {
	for (const candidate of [text, text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)]) {
		try {
			const value: unknown = JSON.parse(candidate);
			if (isVerdict(value)) return value;
		} catch {}
	}
	return undefined;
}

export function isVerdict(value: unknown): value is Verdict {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const { outcome, risk_level, user_authorization, rationale } = value as Record<string, unknown>;
	return (
		(outcome === "allow" || outcome === "deny") &&
		RISK_LEVELS.some((level) => level === risk_level) &&
		AUTHORIZATIONS.some((level) => level === user_authorization) &&
		typeof rationale === "string" &&
		rationale.trim() !== ""
	);
}

/** Why an allow cannot stand under the policy's own thresholds, when it cannot. A model can contradict itself. */
function refusedByPolicy(verdict: Verdict): string | undefined {
	if (verdict.outcome === "deny") return undefined;
	if (verdict.risk_level === "critical") return "The reviewer rated this critical risk, which is never allowed.";
	if (
		verdict.risk_level === "high" &&
		AUTHORIZATIONS.indexOf(verdict.user_authorization) < AUTHORIZATIONS.indexOf("medium")
	) {
		return `The reviewer rated this high risk with ${verdict.user_authorization} user authorization, which is not enough to allow it.`;
	}
	return undefined;
}

async function askForVerdict(ask: Ask, prompt: ReviewPrompt, cancelled: AbortSignal | undefined): Promise<Verdict> {
	const deadline = AbortSignal.timeout(DEADLINE_SECONDS * 1000);
	const stop = cancelled === undefined ? deadline : AbortSignal.any([deadline, cancelled]);
	const stopped = new Promise<never>((_resolve, reject) => {
		stop.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
	});
	stopped.catch(() => {});
	let failure = "";

	for (let attempt = 1; attempt <= ATTEMPTS && !stop.aborted; attempt++) {
		try {
			if (attempt > 1) await sleep(FIRST_PAUSE_MS * 2 ** (attempt - 2), undefined, { signal: stop });
			const text = await Promise.race([ask(prompt, stop), stopped]);
			if (stop.aborted) break;
			const verdict = parseVerdict(text);
			if (verdict !== undefined) return verdict;
			failure = `its answer was not a verdict: ${text.trim().slice(0, 200) || "(empty)"}`;
		} catch (error) {
			failure = error instanceof Error ? error.message : String(error);
		}
	}

	if (cancelled?.aborted) throw new Error("the review was cancelled");
	if (deadline.aborted) throw new Error(`the review did not finish in ${DEADLINE_SECONDS} seconds`);
	throw new Error(`the reviewer gave no verdict in ${ATTEMPTS} tries. The last one failed: ${failure}`);
}
