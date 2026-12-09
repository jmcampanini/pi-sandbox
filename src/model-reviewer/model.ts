import { setTimeout as sleep } from "node:timers/promises";
import { isRecord } from "../engine/access.ts";
import { accessAsked, type Outcome, type Request, type Step } from "../pipeline/review.ts";
import type { StageType } from "../pipeline/stage-types.ts";
import { optional, strings } from "../pipeline/values.ts";
import type { EvidenceEntry } from "./evidence.ts";
import type { TrustedFile } from "./policy.ts";
import { type ReviewPrompt, reviewPrompt } from "./prompt.ts";

/** A model as its host names it, `provider/id` in settings. */
export interface ModelRef {
	provider: string;
	id: string;
}

/** The settings only a model stage takes. */
export interface ModelSettings {
	model: ModelRef;
	/** Instruction files the reviewer trusts. */
	files: string[];
	/** Rules of the user's own that the reviewer follows. */
	content: string[];
}

/** The instruction file a model stage reads unless its `files` say otherwise. Many folders have none, which is fine. */
export const DEFAULT_INSTRUCTION_FILE = "AGENTS.md";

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
	/** The instruction files `files` names, as they read when the session loaded. Throws when one cannot be used. */
	trustedFiles(files: readonly string[]): TrustedFile[];
	/** Throws when the host has no such model. */
	connect(model: ModelRef): Ask;
	/** Tells the user what the call is waiting for. */
	progress(message: string): void;
	/** Aborts when the user cancels the call. */
	cancelled?: AbortSignal | undefined;
}

const DEADLINE_SECONDS = 90;
const ATTEMPTS = 3;
const FIRST_PAUSE_MS = 200;

/** Asks a model whether the call may go ahead. Anything short of a whole verdict throws, and the stage's `onError` decides. */
export async function reviewWithModel(
	stage: ModelSettings,
	host: ReviewerHost,
	request: Request,
	steps: readonly Step[],
): Promise<Outcome> {
	const ask = host.connect(stage.model);
	const prompt = reviewPrompt({
		rules: stage.content,
		files: host.trustedFiles(stage.files),
		evidence: host.evidence(),
		steps,
		request,
	});

	host.progress(
		`Waiting for ${stage.model.provider}/${stage.model.id} to review this ${request.tool === "bash" ? "command" : "change"}.`,
	);
	const verdict = await askForVerdict(ask, prompt, host.cancelled);

	const refused = refusedByPolicy(verdict);
	if (refused !== undefined) return { outcome: "deny", reason: `${refused} ${verdict.rationale}`, data: verdict };
	if (verdict.outcome === "deny") return { outcome: "deny", reason: verdict.rationale, data: verdict };
	return {
		outcome: "approve",
		access: accessAsked(request),
		reason: verdict.rationale,
		data: verdict,
	};
}

export const modelStage: StageType<ModelSettings, ReviewerHost> = {
	type: "model",
	fields: ["model", "files", "content"],
	read: (fields, { at }) => ({
		model: readModel(fields.model, `${at}.model`),
		files: optional(fields.files, `${at}.files`, strings) ?? [DEFAULT_INSTRUCTION_FILE],
		content: optional(fields.content, `${at}.content`, strings) ?? [],
	}),
	build: (settings, host) => (request, steps) => reviewWithModel(settings, host, request, steps),
};

/** A model id may hold slashes of its own, so the provider ends at the first one. */
function readModel(raw: unknown, at: string): ModelRef {
	const [provider, ...rest] = typeof raw === "string" ? raw.split("/") : [];
	const id = rest.join("/");
	if (!provider || id === "") {
		throw new Error(`${at} must name the model that reviews, written provider/id, such as "openai/codex-auto-review"`);
	}
	return { provider, id };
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
	if (!isRecord(value)) return false;
	const { outcome, risk_level, user_authorization, rationale } = value;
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
