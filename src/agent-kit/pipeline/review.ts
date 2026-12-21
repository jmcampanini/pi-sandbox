import { type Edit, type Grant, matchesFileGrant, type Policy } from "../../engine/index.ts";
import { checkAccessShape, checkAnswer, checkReply, checkStageIds } from "./parse.ts";

export type { Edit };

export type Action =
	| { kind: "run"; command: string; cwd: string }
	| { kind: "read"; path: string }
	| { kind: "write"; path: string; content: string }
	| { kind: "edit"; path: string; edits: Edit[] };

/**
 * Where an action runs. In the sandbox it gets the policy and this grant on top of it. On the host it runs as the
 * user, with nothing of the sandbox around it, so there is no grant to give.
 */
export type Access = { mode: "sandbox"; grant: Grant } | { mode: "host" };

export type ReviewRequest = { action: Action; access: Access; reason?: string };

export function actionName({ action }: ReviewRequest): "command" | "read" | "change" {
	return action.kind === "run" ? "command" : action.kind === "read" ? "read" : "change";
}

/** A value that survives being stored as JSON and read back. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/**
 * What came of asking for approval. Only a denial carries text. `"dismissed"` is a person closing the request, and
 * `"nobody"` is no person to ask or none who answered in time.
 */
export type Answer = { choice: "approve" } | { choice: "deny"; text?: string } | { unanswered: "dismissed" | "nobody" };

/** Any outcome may leave `data` for later stages and for the stored review. */
export type Outcome =
	| { outcome: "approve"; access: Access; reason: string; data?: Json }
	| { outcome: "deny"; reason: string; data?: Json }
	| { outcome: "pass"; reason?: string; data?: Json };

/** Stops the review until somebody approves or denies the request. The stage is then asked again, with the answer. */
export type RequestApproval = { outcome: "request-approval" };

/** What one stage did. */
export type Step = {
	stage: string;
	outcome: Outcome;
	/** The stage threw. Its outcome is what `onError` made of that, with what it threw as the reason. */
	failed?: true;
	/** The stage only advises, so its approve or deny decided nothing. */
	advisory?: true;
};

/** What every review has, however far it has come: its request and every stage that finished, in order. */
type ReviewBase = { request: ReviewRequest; steps: Step[] };

export type Approved = ReviewBase & { status: "approved"; by: string; access: Access; reason: string };

export type Denied = ReviewBase & {
	status: "denied";
	by: string;
	reason: string;
	/** Nobody's judgment made this denial: a stage failed, alone or on the way to no decision. */
	failed?: true;
};

/** A review stopped at the stage that requested approval. What to show somebody is in `request` and `steps`. */
export type Waiting = ReviewBase & { status: "waiting"; stage: string };

/** A review as far as it has come. It is plain JSON, and holds nothing of the context it ran in. */
export type Review = Approved | Denied | Waiting;

/** What a host gives every stage for one call. The policy is the one in force now, never a stored one. */
export type ReviewContext = { policy: Policy };

/** `answer` is there only when this stage requested approval and the review is resuming with what was answered. */
export type Reviewer<Context = ReviewContext> = (
	request: ReviewRequest,
	steps: readonly Step[],
	context: Context,
	answer?: Answer,
) => Outcome | RequestApproval | Promise<Outcome | RequestApproval>;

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

/** Runs the stages in order until one decides or requests approval. A review no stage decides is denied. */
export async function review<Context extends ReviewContext>(
	request: ReviewRequest,
	stages: readonly Stage<Context>[],
	context: Context,
): Promise<Review> {
	const { action, access, reason } = request;
	checkAccessShape(access, "review.request.access");
	const recorded: ReviewRequest = {
		action: storedAction(action),
		access: stored(access),
		...(reason === undefined ? {} : { reason }),
	};
	return runFrom(recorded, [], stages, context, 0, undefined);
}

/**
 * Goes on with a review that stopped to request approval: the stage that requested it gets the answer, and the
 * stages after it follow. The stages that finished are not asked again, and every stage that runs gets this call's
 * context. If the requesting stage is missing, the caller must decide whether to start a fresh review.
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
	checkAccessShape(waiting.request.access, "review.request.access");
	checkAnswer(answer);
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

function stored(access: Access): Access {
	if (access.mode === "host") return { mode: "host" };
	const { network, unixSockets, read, write } = access.grant;
	return { mode: "sandbox", grant: { network, unixSockets, read: [...read], write: [...write] } };
}

async function runFrom<Context>(
	request: ReviewRequest,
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
	if (action.kind !== "run" && access.mode === "sandbox" && !matchesFileGrant(access.grant, action.kind, action.path))
		throw new Error(
			`A ${action.kind} can request only ${action.kind === "read" ? "read" : "write"} access to ${action.path}.`,
		);
	const steps = [...done];

	for (const [index, stage] of stages.entries()) {
		if (index < first || done.some((step) => step.stage === stage.id)) continue;
		const given = index === first ? answer : undefined;
		const { outcome: reply, failed } = await outcomeOf(stage, request, steps, context, given);
		if (reply.outcome === "request-approval") return { request, steps, status: "waiting", stage: stage.id };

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
): Promise<{ outcome: Outcome | RequestApproval; failed: boolean }> {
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

function sentence(text: string): string {
	return /[.!?]$/.test(text) ? text : `${text}.`;
}
