import type { Access, Answer, Outcome, RequestApproval, Review } from "./review.ts";

type Check = (value: unknown, at: string) => void;

function invalid(at: string, problem: string): never {
	const subject = at.startsWith("rules") ? "command rules" : at.startsWith("access") ? "access" : "review";
	throw new Error(`Invalid ${subject}: ${at} ${problem}.`);
}

const string: Check = (value, at) => {
	if (typeof value !== "string") invalid(at, "must be a string");
};

const boolean: Check = (value, at) => {
	if (typeof value !== "boolean") invalid(at, "must be a boolean");
};

const is =
	(expected: string | true): Check =>
	(value, at) => {
		if (value !== expected) invalid(at, `must be ${JSON.stringify(expected)}`);
	};

const list =
	(item: Check): Check =>
	(value, at) => {
		if (!Array.isArray(value)) invalid(at, "must be an array");
		for (const [index, entry] of value.entries()) item(entry, `${at}.${index}`);
	};

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null) return false;
	const prototype: unknown = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

type Fields = Record<string, Check>;

/** Every required field, any optional field that is there, and no other field. */
function object(required: Fields, optional: Fields = {}): Check {
	const fields = new Map(Object.entries({ ...required, ...optional }));
	return (value, at) => {
		if (!isPlainObject(value)) invalid(at, "must be an object");
		for (const key of Object.keys(required)) if (!Object.hasOwn(value, key)) invalid(`${at}.${key}`, "is missing");
		for (const [key, field] of Object.entries(value)) {
			const check = fields.get(key);
			if (check === undefined) invalid(`${at}.${key}`, "is an unexpected field");
			check(field, `${at}.${key}`);
		}
	};
}

/** One shape for each value of the field that tells the shapes apart. */
function oneOf(tag: string, shapes: Record<string, Check>): Check {
	const known = new Map(Object.entries(shapes));
	return (value, at) => {
		const shape = isPlainObject(value) && typeof value[tag] === "string" ? known.get(value[tag]) : undefined;
		if (shape === undefined) invalid(`${at}.${tag}`, `must be one of ${[...known.keys()].join(", ")}`);
		shape(value, at);
	};
}

/** What `JSON.stringify` writes and `JSON.parse` reads back unchanged. */
function json(value: unknown, at: string, parents: readonly unknown[] = []): void {
	if (value === null || typeof value === "boolean" || typeof value === "string") return;
	if (typeof value === "number" && Number.isFinite(value)) return;
	const entries = Array.isArray(value)
		? [...value.entries()]
		: isPlainObject(value)
			? Object.entries(value)
			: undefined;
	if (entries === undefined || parents.includes(value)) invalid(at, "must be JSON");
	for (const [key, entry] of entries) json(entry, `${at}.${key}`, [...parents, value]);
}

const grant = object({ network: boolean, unixSockets: boolean, read: list(string), write: list(string) });

const access = oneOf("mode", {
	sandbox: object({ mode: is("sandbox"), grant }),
	host: object({ mode: is("host") }),
});

/** Access is one of the two modes in full. A bare grant, which an older release took, is neither. */
export function checkAccessShape(value: unknown, at = "access"): asserts value is Access {
	access(value, at);
}

const words: Check = (value, at) => {
	list(string)(value, at);
	if (Array.isArray(value) && !value.length) invalid(at, "must contain a command");
};

const commandRules = list(
	oneOf("outcome", {
		approve: object({ words, outcome: is("approve"), access }),
		deny: object({ words, outcome: is("deny") }, { reason: string }),
		helper: object({ words, outcome: is("helper") }),
	}),
);

export function checkCommandRules(value: unknown): void {
	commandRules(value, "rules");
}

const action = oneOf("kind", {
	run: object({ kind: is("run"), command: string, cwd: string }),
	read: object({ kind: is("read"), path: string }),
	write: object({ kind: is("write"), path: string, content: string }),
	edit: object({ kind: is("edit"), path: string, edits: list(object({ oldText: string, newText: string })) }),
});

const outcomes = {
	approve: object({ outcome: is("approve"), access, reason: string }, { data: json }),
	deny: object({ outcome: is("deny"), reason: string }, { data: json }),
	pass: object({ outcome: is("pass") }, { reason: string, data: json }),
};

const outcome = oneOf("outcome", outcomes);

const reply = oneOf("outcome", {
	...outcomes,
	"request-approval": object({ outcome: is("request-approval") }),
});

const unanswered = oneOf("unanswered", {
	dismissed: object({ unanswered: is("dismissed") }),
	nobody: object({ unanswered: is("nobody") }),
});

const choice = oneOf("choice", {
	approve: object({ choice: is("approve") }),
	deny: object({ choice: is("deny") }, { text: string }),
});

const base = {
	request: object({ action, access }, { reason: string }),
	steps: list(object({ stage: string, outcome }, { failed: is(true), advisory: is(true) })),
};

const review = oneOf("status", {
	approved: object({ ...base, status: is("approved"), by: string, access, reason: string }),
	denied: object({ ...base, status: is("denied"), by: string, reason: string }, { failed: is(true) }),
	waiting: object({ ...base, status: is("waiting"), stage: string }),
});

export function checkStageIds(ids: string[], at = "review.stages"): void {
	if (ids.some((id) => typeof id !== "string" || !id.trim()) || new Set(ids).size !== ids.length)
		invalid(at, "requires a unique ID for each stage, with no blank IDs");
}

/** A stage must produce a reply that can be saved and restored. */
export function checkReply(value: Outcome | RequestApproval): void {
	reply(value, "review.steps.outcome");
}

/** An answer is an approval, a denial that may carry text, or one way of going unanswered, and nothing more. */
export function checkAnswer(value: Answer): void {
	const shape = isPlainObject(value) && Object.hasOwn(value, "unanswered") ? unanswered : choice;
	shape(value, "answer");
}

/**
 * Reads a review back from storage. Throws unless the value is a whole review in the current shape, so a record
 * an older release stored, such as one with an exclusive write or a bare grant, has to be reviewed again. Storage
 * is trusted: this checks the shape, and the host decides which call a record belongs to and whether it still
 * stands.
 */
export function parseReview(value: unknown): Review {
	review(value, "review");
	const record = value as Review;
	const stages = record.steps.map(({ stage }) => stage);
	if (record.status === "waiting") stages.push(record.stage);
	checkStageIds(stages, "review.steps");
	return record;
}
