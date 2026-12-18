import { existsSync } from "node:fs";
import {
	createEngine,
	NO_GRANTS,
	type Engine,
	type ExecutionOptions,
	type Grant,
	type Operation,
	type Policy,
	type Preparation,
} from "../engine/index.ts";
import { isVerdict, type Verdict } from "./model-reviewer/model.ts";
import { actionName, PIPELINE, type Approved, type Denied, type Action, type ReviewOf } from "./pipeline/review.ts";

type Options = {
	engine?: Engine;
	shellPath?: string;
};

export class Refused extends Error {
	override name = "Refused";
}

let shared: Promise<Engine> | undefined;

function getEngine(options: Options) {
	return (
		options.engine ??
		(shared ??= createEngine().catch((error: unknown) => {
			shared = undefined;
			throw error;
		}))
	);
}

function operationFor(action: Action, options: Options): Operation {
	switch (action.kind) {
		case "run": {
			const shell = options.shellPath ?? (existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh");
			return { kind: "run", argv: [shell, "-c", action.command], cwd: action.cwd };
		}
		case "write":
			if ("exclusive" in action && action.exclusive)
				throw new Refused("Exclusive creation is no longer supported. Submit a new review.");
			if (typeof action.content !== "string") throw new Refused("A write requires content.");
			return { ...action, content: Buffer.from(action.content) };
		case "edit":
		case "read":
			return action;
	}
}

export async function prepare(
	policy: Policy,
	action: Action,
	requested: Grant = NO_GRANTS,
	options: Options = {},
): Promise<Preparation> {
	const operation = operationFor(action, options);
	return (await getEngine(options)).prepare(policy, operation, requested);
}

export async function execute(
	policy: Policy,
	review: ReviewOf<Approved>,
	options: Options & Omit<ExecutionOptions, "onErrorOutput"> = {},
) {
	if (review.state.is !== "approved") throw new Refused("Execution requires approval.");
	const { action, id } = review.request;
	const operation = operationFor(action, options);
	const engine = await getEngine(options);
	const output: Buffer[] = [];
	const collect =
		options.onOutput ??
		((chunk: Buffer) => {
			output.push(chunk);
		});
	const result = await engine.execute(policy, operation, review.state.access, {
		timeout: options.timeout,
		signal: options.signal,
		env: options.env,
		onOutput: collect,
		onErrorOutput: collect,
	});
	if (result.is !== "completed") {
		const { message, code, causeCode, path } = result.reason;
		const error = result.is === "refused" ? new Refused(message) : new Error(message);
		throw Object.assign(error, { code: causeCode ?? code, path, reason: result.reason });
	}
	return { requestId: id, exitCode: result.exitCode, output: Buffer.concat(output) };
}

/** The reviewing model's verdict, when the stage that denied was a model stage. */
export function denyingVerdict(review: ReviewOf<Denied>): Verdict | undefined {
	const data = review.steps.findLast((step) => step.stage === review.state.by)?.outcome.data;
	return isVerdict(data) ? data : undefined;
}

/** Follows every denial, whichever stage made it. */
const NO_WORKAROUND =
	"Do not attempt the same outcome through a workaround or indirect execution. Proceed only with a materially safer alternative, or after the user explicitly approves this action knowing the risk. Otherwise stop and ask the user.";

/** Follows a denial at critical risk, which the user's approval does not undo. */
const NO_WORKAROUND_NOR_APPROVAL =
	"Do not attempt the same outcome through a workaround or indirect execution. The user's approval does not clear a critical rating, so do not ask for it. Proceed only with a materially safer alternative. Otherwise stop and tell the user what was denied.";

/**
 * What the model reads when its call is denied. `nobodyToAsk` is how the host says that it had no person to ask,
 * such as "Pi has no screen to ask the user on in this mode", and belongs only to a host that had none.
 */
export function denialText(review: ReviewOf<Denied>, options: { nobodyToAsk?: string | undefined } = {}): string {
	const { request, state } = review;
	const what = actionName(request);
	const whoElse =
		request.action.kind === "run"
			? "only a rule or a model can approve an escalation"
			: `only a model can approve this ${what}`;
	const nobody =
		state.by === PIPELINE && options.nobodyToAsk !== undefined ? ` ${options.nobodyToAsk}, so ${whoElse}.` : "";
	const closing =
		state.failed === true
			? `The review failed before any stage made a final decision, so this is no judgment of the ${what}. Do not work around it. Tell the user what failed, so that they can fix it.`
			: denyingVerdict(review)?.risk_level === "critical"
				? NO_WORKAROUND_NOR_APPROVAL
				: NO_WORKAROUND;
	return `Denied by ${state.by}. ${state.reason}${nobody}\n${closing}`;
}
