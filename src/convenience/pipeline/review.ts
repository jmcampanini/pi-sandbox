import { type Edit, type Grant, matchesFileGrant } from "../../engine/index.ts";

export type { Edit };

export type Action =
	| { kind: "run"; command: string; cwd: string }
	| { kind: "read"; path: string }
	| { kind: "write"; path: string; content: string }
	| { kind: "edit"; path: string; edits: Edit[] };

export type ReviewRequest = { id: string; action: Action; access: Grant; reason?: string };

export function actionName({ action }: ReviewRequest): "command" | "read" | "change" {
	return action.kind === "run" ? "command" : action.kind === "read" ? "read" : "change";
}

/** A value that survives being stored as JSON and read back. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Something a stage needs answered before it can decide. */
export type Question = {
	/** What is asked. */
	prompt: string;
	/** What the question is about. */
	detail?: string;
	/** The answers to pick from. With none, the question is answered with text alone. */
	choices: { id: string; label: string }[];
	/** Free text the answer may carry. `with` limits it to these choices. */
	note?: { prompt: string; with?: string[] };
};

/** `"dismissed"` is a person closing the question, and `"nobody"` is no person to ask or none who answered in time. */
export type Answer = { choice?: string; text?: string } | { unanswered: "dismissed" | "nobody" };

/** Any outcome may leave `data` for later stages and for the stored review. */
export type Outcome =
	| { outcome: "approve"; access: Grant; reason: string; data?: Json }
	| { outcome: "deny"; reason: string; data?: Json }
	| { outcome: "pass"; reason?: string; data?: Json };

/** Stops the review until the question has an answer. The stage is then asked again, with the answer. */
export type Ask = {
	outcome: "ask";
	question: Question;
};

/** What one stage did. */
export type Step = {
	stage: string;
	outcome: Outcome;
	/** The stage threw. Its outcome is what `onError` made of that, with what it threw as the reason. */
	failed?: true;
	/** The stage only advises, so its approve or deny decided nothing. */
	advisory?: true;
};

export type Approved = {
	is: "approved";
	by: string;
	access: Grant;
	reason: string;
};

export type Denied = {
	is: "denied";
	by: string;
	reason: string;
	/** Nobody's judgment made this denial: a stage failed, alone or on the way to no decision. */
	failed?: true;
};

export type Waiting = {
	is: "waiting";
	stage: string;
	question: Question;
};

/** A review as far as it has come: its request, every stage that finished, in order, and where it stands. */
export type ReviewOf<State> = {
	request: ReviewRequest;
	steps: Step[];
	state: State;
};

export type Review = ReviewOf<Approved> | ReviewOf<Denied> | ReviewOf<Waiting>;

/** `answer` is there only when this stage asked and the review is resuming with what was answered. */
export type Reviewer = (
	request: ReviewRequest,
	steps: readonly Step[],
	answer?: Answer,
) => Outcome | Ask | Promise<Outcome | Ask>;

export type Stage = {
	id: string;
	/** What a thrown error counts as. A stage that only advises never denies, so its error is a pass either way. */
	onError: "deny" | "pass";
	/** A stage that only informs later stages: its approve or deny is recorded and the review goes on. */
	advisory: boolean;
	review: Reviewer;
};

export type StageOptions = Partial<Pick<Stage, "id" | "onError" | "advisory">>;

export function stage(name: string, options: StageOptions, review: Reviewer): Stage {
	return { id: options.id ?? name, onError: options.onError ?? "deny", advisory: options.advisory ?? false, review };
}

/** `by` of a denial no stage made. */
export const PIPELINE = "pipeline";

/** Runs the stages in order until one decides or asks. A review no stage decides is denied. */
export function review(request: ReviewRequest, stages: readonly Stage[]): Promise<Review> {
	return runFrom(request, [], stages, 0, undefined);
}

/**
 * Goes on with a review that stopped at a question: the stage that asked gets the answer, and the stages after it
 * follow. If the asking stage is missing, the caller must decide whether to start a fresh review.
 */
export async function resume(waiting: ReviewOf<Waiting>, answer: Answer, stages: readonly Stage[]): Promise<Review> {
	const asked = stages.findIndex((stage) => stage.id === waiting.state.stage);
	if (asked === -1) throw new Error(`Cannot resume review because stage ${waiting.state.stage} is missing.`);
	return runFrom(waiting.request, waiting.steps, stages, asked, answer);
}

async function runFrom(
	request: ReviewRequest,
	done: readonly Step[],
	stages: readonly Stage[],
	first: number,
	answer: Answer | undefined,
): Promise<Review> {
	if (new Set(stages.map((stage) => stage.id)).size !== stages.length)
		throw new Error("Each stage needs a unique ID so questions can be resumed.");
	const { action, access } = request;
	if (action.kind === "write" && "exclusive" in action && action.exclusive)
		throw new Error("Exclusive creation is no longer supported. Submit a new review.");
	if (action.kind !== "run" && !matchesFileGrant(access, action.kind, action.path))
		throw new Error(
			`A ${action.kind} can request only ${action.kind === "read" ? "read" : "write"} access to ${action.path}.`,
		);
	const steps = [...done];

	for (const [index, stage] of stages.entries()) {
		if (index < first) continue;
		const { outcome, failed } = await outcomeOf(stage, request, steps, index === first ? answer : undefined);
		if (outcome.outcome === "ask") {
			return { request, steps, state: { is: "waiting", stage: stage.id, question: outcome.question } };
		}

		const advisory = stage.advisory && outcome.outcome !== "pass";
		steps.push({
			stage: stage.id,
			outcome,
			...(failed ? { failed: true } : {}),
			...(advisory ? { advisory: true } : {}),
		});
		if (advisory) continue;
		if (outcome.outcome === "approve") {
			const { access, reason } = outcome;
			return { request, steps, state: { is: "approved", by: stage.id, access, reason } };
		}
		if (outcome.outcome === "deny") {
			const reason = failed ? `The stage failed: ${outcome.reason}` : outcome.reason;
			return { request, steps, state: { is: "denied", by: stage.id, reason, ...(failed ? { failed: true } : {}) } };
		}
	}

	const failures = steps.filter((step) => step.failed === true);
	return {
		request,
		steps,
		state: {
			is: "denied",
			by: PIPELINE,
			reason: [
				"No stage decided.",
				...failures.map((step) => `The ${step.stage} stage failed: ${sentence(step.outcome.reason ?? "")}`),
			].join(" "),
			...(failures.length === 0 ? {} : { failed: true }),
		},
	};
}

/** A stage's outcome. When the stage threw, the outcome stands in for the failure and carries what was thrown. */
async function outcomeOf(
	stage: Stage,
	request: ReviewRequest,
	steps: readonly Step[],
	answer: Answer | undefined,
): Promise<{ outcome: Outcome | Ask; failed: boolean }> {
	try {
		return { outcome: await stage.review(request, steps, answer), failed: false };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		const denies = stage.onError === "deny" && !stage.advisory;
		return { outcome: { outcome: denies ? "deny" : "pass", reason }, failed: true };
	}
}

/**
 * What a step leaves for whoever reviews after it, in words: an opinion, a failure, or what the stage recorded.
 * A stage that passed with nothing to record leaves nothing.
 */
export function noteOf(step: Step): string | undefined {
	const { outcome } = step;
	if (step.failed === true) return `${step.stage}: The stage failed: ${outcome.reason ?? ""}`;
	if (step.advisory === true && outcome.outcome !== "pass") {
		return `${step.stage} would ${outcome.outcome}: ${outcome.reason}`;
	}
	return outcome.data === undefined ? undefined : `${step.stage}: ${JSON.stringify(outcome.data)}`;
}

function sentence(text: string): string {
	return /[.!?]$/.test(text) ? text : `${text}.`;
}
