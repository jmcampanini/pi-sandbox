import { type Edit, type Grant, matchesFileGrant, type Policy } from "../../engine/index.ts";
import { checkReply, checkStageIds } from "./parse.ts";

export type { Edit };

export type Action =
	| { kind: "run"; command: string; cwd: string }
	| { kind: "read"; path: string }
	| { kind: "write"; path: string; content: string }
	| { kind: "edit"; path: string; edits: Edit[] };

/** A grant as a review record holds it: plain JSON, in arrays the record owns. */
export type StoredGrant = { network: boolean; unixSockets: boolean; read: string[]; write: string[] };

type RequestFor<Access> = { action: Action; access: Access; reason?: string };

export type ReviewRequest = RequestFor<Grant>;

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

type OutcomeWith<Access> =
	| { outcome: "approve"; access: Access; reason: string; data?: Json }
	| { outcome: "deny"; reason: string; data?: Json }
	| { outcome: "pass"; reason?: string; data?: Json };

/** Any outcome may leave `data` for later stages and for the stored review. */
export type Outcome = OutcomeWith<Grant>;

/** Stops the review until the question has an answer. The stage is then asked again, with the answer. */
export type Ask = {
	outcome: "ask";
	question: Question;
};

/** What one stage did. */
export type Step = {
	stage: string;
	outcome: OutcomeWith<StoredGrant>;
	/** The stage threw. Its outcome is what `onError` made of that, with what it threw as the reason. */
	failed?: true;
	/** The stage only advises, so its approve or deny decided nothing. */
	advisory?: true;
};

/** What every review has, however far it has come: its request and every stage that finished, in order. */
type ReviewBase = { request: RequestFor<StoredGrant>; steps: Step[] };

export type Approved = ReviewBase & { status: "approved"; by: string; access: StoredGrant; reason: string };

export type Denied = ReviewBase & {
	status: "denied";
	by: string;
	reason: string;
	/** Nobody's judgment made this denial: a stage failed, alone or on the way to no decision. */
	failed?: true;
};

export type Waiting = ReviewBase & { status: "waiting"; stage: string; question: Question };

/** A review as far as it has come. It is plain JSON, and holds nothing of the context it ran in. */
export type Review = Approved | Denied | Waiting;

/** What a host gives every stage for one call. The policy is the one in force now, never a stored one. */
export type ReviewContext = { policy: Policy };

/** `answer` is there only when this stage asked and the review is resuming with what was answered. */
export type Reviewer<Context = ReviewContext> = (
	request: ReviewRequest,
	steps: readonly Step[],
	context: Context,
	answer?: Answer,
) => Outcome | Ask | Promise<Outcome | Ask>;

export type Stage<Context = ReviewContext> = {
	id: string;
	/** What a thrown error counts as. A stage that only advises never denies, so its error is a pass either way. */
	onError: "deny" | "pass";
	/** A stage that only informs later stages: its approve or deny is recorded and the review goes on. */
	advisory: boolean;
	review: Reviewer<Context>;
};

export type StageOptions = Partial<Pick<Stage, "id" | "onError" | "advisory">>;

export function stage<Context = ReviewContext>(
	name: string,
	options: StageOptions,
	review: Reviewer<Context>,
): Stage<Context> {
	return { id: options.id ?? name, onError: options.onError ?? "deny", advisory: options.advisory ?? false, review };
}

/** `by` of a denial no stage made. */
export const PIPELINE = "pipeline";

/** Runs the stages in order until one decides or asks. A review no stage decides is denied. */
export async function review<Context extends ReviewContext>(
	request: ReviewRequest,
	stages: readonly Stage<Context>[],
	context: Context,
): Promise<Review> {
	const { action, access, reason } = request;
	const recorded = {
		action: storedAction(action),
		access: stored(access),
		...(reason === undefined ? {} : { reason }),
	};
	return runFrom(recorded, [], stages, context, 0, undefined);
}

/**
 * Goes on with a review that stopped at a question: the stage that asked gets the answer, and the stages after it
 * follow. The stages that finished are not asked again, and every stage that runs gets this call's context.
 * If the asking stage is missing, the caller must decide whether to start a fresh review.
 */
export async function resume<Context extends ReviewContext>(
	waiting: Waiting,
	answer: Answer,
	stages: readonly Stage<Context>[],
	context: Context,
): Promise<Review> {
	if (waiting.status !== "waiting") throw new Error("Only a waiting review can be resumed.");
	const asked = stages.findIndex((stage) => stage.id === waiting.stage);
	if (asked === -1) throw new Error(`Cannot resume review because stage ${waiting.stage} is missing.`);
	const { choices } = waiting.question;
	if (!answer || typeof answer !== "object" || Array.isArray(answer)) throw new Error("Expected an answer object.");
	if ("unanswered" in answer) {
		if ("choice" in answer || "text" in answer) throw new Error("An unanswered question cannot include an answer.");
		if (answer.unanswered !== "dismissed" && answer.unanswered !== "nobody")
			throw new Error("An unanswered question must be dismissed or have nobody to ask.");
	} else if (answer.text !== undefined && typeof answer.text !== "string") {
		throw new Error("Expected answer text to be a string.");
	} else if (choices.length === 0) {
		if (answer.choice !== undefined || typeof answer.text !== "string")
			throw new Error("The waiting review requires a text answer.");
	} else if (!choices.some(({ id }) => id === answer.choice)) {
		throw new Error("Select one of the choices offered by the waiting review.");
	}
	return runFrom(waiting.request, waiting.steps, stages, context, asked, answer);
}

function storedAction(action: Action): Action {
	const { kind } = action;
	switch (kind) {
		case "run":
			return { kind, cwd: action.cwd, command: action.command };
		case "read":
			return { kind, path: action.path };
		case "write":
			if ("exclusive" in action) throw new Error("Exclusive creation is no longer supported. Submit a new review.");
			return { kind, path: action.path, content: action.content };
		case "edit":
			return { kind, path: action.path, edits: action.edits.map(({ oldText, newText }) => ({ oldText, newText })) };
	}
}

function stored({ network, unixSockets, read, write }: Grant): StoredGrant {
	return { network, unixSockets, read: [...read], write: [...write] };
}

async function runFrom<Context>(
	request: ReviewBase["request"],
	done: readonly Step[],
	stages: readonly Stage<Context>[],
	context: Context,
	first: number,
	answer: Answer | undefined,
): Promise<Review> {
	checkStageIds(stages.map(({ id }) => id));
	for (const stage of stages) {
		if (stage.onError !== "deny" && stage.onError !== "pass")
			throw new Error(`Stage ${stage.id} requires onError to be "deny" or "pass".`);
		if (typeof stage.advisory !== "boolean") throw new Error(`Stage ${stage.id} requires a boolean advisory flag.`);
		if (typeof stage.review !== "function") throw new Error(`Stage ${stage.id} requires a review function.`);
	}
	const { action, access } = request;
	if (action.kind !== "run" && !matchesFileGrant(access, action.kind, action.path))
		throw new Error(
			`A ${action.kind} can request only ${action.kind === "read" ? "read" : "write"} access to ${action.path}.`,
		);
	const steps = [...done];

	for (const [index, stage] of stages.entries()) {
		if (index < first || done.some((step) => step.stage === stage.id)) continue;
		const given = index === first ? answer : undefined;
		const { outcome: reply, failed } = await outcomeOf(stage, request, steps, context, given);
		if (reply.outcome === "ask") {
			return { request, steps, status: "waiting", stage: stage.id, question: reply.question };
		}

		const outcome = reply.outcome === "approve" ? { ...reply, access: stored(reply.access) } : reply;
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
			return { request, steps, status: "approved", by: stage.id, access, reason };
		}
		if (outcome.outcome === "deny") {
			const reason = failed ? `The stage failed: ${outcome.reason}` : outcome.reason;
			return { request, steps, status: "denied", by: stage.id, reason, ...(failed ? { failed: true } : {}) };
		}
	}

	const failures = steps.filter((step) => step.failed === true);
	return {
		request,
		steps,
		status: "denied",
		by: PIPELINE,
		reason: [
			"No reviewer approved the request.",
			...failures.map((step) => `The ${step.stage} stage failed: ${sentence(step.outcome.reason ?? "")}`),
		].join(" "),
		...(failures.length === 0 ? {} : { failed: true }),
	};
}

/** A stage's outcome. When the stage threw, the outcome stands in for the failure and carries what was thrown. */
async function outcomeOf<Context>(
	stage: Stage<Context>,
	request: ReviewRequest,
	steps: readonly Step[],
	context: Context,
	answer: Answer | undefined,
): Promise<{ outcome: Outcome | Ask; failed: boolean }> {
	try {
		const outcome = await stage.review(request, steps, context, answer);
		checkReply(outcome);
		return { outcome, failed: false };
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
