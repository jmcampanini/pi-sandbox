import { describeAccess } from "../engine/access.ts";
import {
	stage,
	type Stage,
	type StageOptions,
	type Answer,
	type Edit,
	type Ask,
	noteOf,
	type Outcome,
	type Question,
	type ReviewRequest,
	type Step,
} from "./review.ts";

/** The most of one piece of text a question holds. */
export interface TextLimit {
	lines: number;
	chars: number;
}

/**
 * How much of a request a question holds, for a host whose screen must keep the question and its choices in view.
 * `notes` is how many notes from earlier stages it lists.
 */
export interface QuestionLimits {
	subject: TextLimit;
	reason: TextLimit;
	note: TextLimit;
	notes: number;
}

/** What the human stage needs from the host for one tool call. With no limits, a question holds everything whole. */
export interface HumanCall {
	questionLimits?: QuestionLimits | undefined;
}

export const APPROVE = "approve";
export const DENY = "deny";

/** Asks a person to approve or deny, showing what earlier stages left. Passes when nobody could be asked. */
export function reviewWithHuman(
	request: ReviewRequest,
	steps: readonly Step[],
	answer: Answer | undefined,
	limits?: QuestionLimits,
): Outcome | Ask {
	if (answer === undefined) return { outcome: "ask", question: questionAbout(request, steps, limits) };
	if ("unanswered" in answer) {
		return answer.unanswered === "nobody"
			? { outcome: "pass", reason: "Nobody could be asked." }
			: { outcome: "deny", reason: "The user dismissed the question." };
	}
	if (answer.choice === APPROVE) return { outcome: "approve", access: request.access, reason: "approved by user" };
	return { outcome: "deny", reason: answer.text?.trim() || "The user denied the request without a note." };
}

export function human(options: StageOptions & HumanCall = {}): Stage {
	return stage("human", options, (request, steps, answer) =>
		reviewWithHuman(request, steps, answer, options.questionLimits),
	);
}

function questionAbout(request: ReviewRequest, steps: readonly Step[], limits: QuestionLimits | undefined): Question {
	const notes = steps.flatMap((step) => noteOf(step) ?? []);
	const shown = notes.slice(0, limits?.notes);
	const hiddenNotes = notes.length - shown.length;
	const reason = request.reason;

	return {
		prompt: asked(request).join("\n"),
		detail: [
			clip(subject(request), limits?.subject),
			...(reason === undefined ? [] : ["", `Reason: ${clip(reason, limits?.reason)}`]),
			...shown.map((note) => clip(note, limits?.note)),
			...(hiddenNotes > 0 ? [`… ${hiddenNotes} more notes from earlier stages not shown here`] : []),
		].join("\n"),
		choices: [
			{ id: APPROVE, label: "Approve" },
			{ id: DENY, label: "Deny" },
		],
		note: { prompt: "Tell the model why (optional)", with: [DENY] },
	};
}

/** What is asked, on one line, or with each thing on a line of its own when there are several to read through. */
function asked(request: ReviewRequest): string[] {
	const { access } = request;
	if (request.action.kind === "read") return [`Read this file with ${describeAccess(access)}?`];
	if (request.action.kind === "edit") return [`Edit this file with ${describeAccess(access)}?`];
	if (request.action.kind === "write") {
		const verb = request.action.exclusive ? "Create" : "Create or overwrite";
		return [`${verb} this file with ${describeAccess(access)}?`];
	}

	const extras =
		typeof access === "string"
			? []
			: [
					...(access.network ? ["network"] : []),
					...access.write.map((path) => `write ${path}`),
					...access.read.map((path) => `read ${path}`),
				];
	if (extras.length < 2) return [`Run this command with ${describeAccess(access)}?`];
	return ["Run this command with the sandbox plus all of this?", ...extras.map((extra) => `  ${extra}`)];
}

function subject(request: ReviewRequest): string {
	if (request.action.kind === "run") return request.action.command;
	if (request.action.kind === "read") return request.action.path;
	const action = request.action;
	if (action.kind === "write") return `${action.path}\n${action.content || "(empty file)"}`;
	return [action.path, ...action.edits.map(renderEdit)].join("\n");
}

function renderEdit({ oldText, newText }: Edit): string {
	return `-${oldText.replaceAll("\n", "\n-")}\n+${newText.replaceAll("\n", "\n+")}`;
}

/** Cuts text to a limit and says how much it left out. */
function clip(text: string, limit: TextLimit | undefined): string {
	if (limit === undefined) return text;
	const lines = text.split("\n");
	const kept = lines.slice(0, limit.lines).join("\n").slice(0, limit.chars);
	if (kept.length === text.length) return text;

	const hiddenLines = lines.length - kept.split("\n").length;
	const hidden = hiddenLines > 0 ? `${hiddenLines} more lines` : `${text.length - kept.length} more characters`;
	return `${kept}\n… ${hidden} not shown here`;
}
