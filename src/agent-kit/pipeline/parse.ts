import type { Ask, Outcome, Question, Review } from "./review.ts";

type Check = (value: unknown, at: string) => void;

function invalid(at: string, problem: string): never {
	const subject = at.startsWith("rules") ? "command rules" : "review";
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

const words: Check = (value, at) => {
	list(string)(value, at);
	if (Array.isArray(value) && !value.length) invalid(at, "must contain a command");
};

const commandRules = list(
	oneOf("outcome", {
		approve: object({ words, outcome: is("approve"), access: grant }),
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

const outcome = oneOf("outcome", {
	approve: object({ outcome: is("approve"), access: grant, reason: string }, { data: json }),
	deny: object({ outcome: is("deny"), reason: string }, { data: json }),
	pass: object({ outcome: is("pass") }, { reason: string, data: json }),
});

const question = object(
	{ prompt: string, choices: list(object({ id: string, label: string })) },
	{ detail: string, note: object({ prompt: string }, { with: list(string) }) },
);

const base = {
	request: object({ action, access: grant }, { reason: string }),
	steps: list(object({ stage: string, outcome }, { failed: is(true), advisory: is(true) })),
};

const review = oneOf("status", {
	approved: object({ ...base, status: is("approved"), by: string, access: grant, reason: string }),
	denied: object({ ...base, status: is("denied"), by: string, reason: string }, { failed: is(true) }),
	waiting: object({ ...base, status: is("waiting"), stage: string, question }),
});

export function checkStageIds(ids: string[], at = "review.stages"): void {
	if (ids.some((id) => typeof id !== "string" || !id.trim()) || new Set(ids).size !== ids.length)
		invalid(at, "requires a unique ID for each stage, with no blank IDs");
}

function checkQuestion({ choices, note }: Question): void {
	const ids = new Set(choices.map(({ id }) => id));
	if (ids.size !== choices.length || choices.some(({ id }) => !id.trim()))
		invalid("review.question.choices", "must have unique nonblank IDs");
	if (note?.with?.some((id) => !ids.has(id))) invalid("review.question.note.with", "refers to an unknown choice");
}

/** A stage must produce a reply that can be saved and restored. */
export function checkReply(reply: Ask | Outcome): void {
	if (reply?.outcome === "ask") {
		question(reply.question, "review.question");
		checkQuestion(reply.question);
	} else {
		outcome(reply, "review.steps.outcome");
	}
}

/**
 * Reads a review back from storage. Throws unless the value is a whole review in the current shape, so a record
 * an older release stored, such as one with an exclusive write, has to be reviewed again. Storage is trusted:
 * this checks the shape, and the host decides which call a record belongs to and whether it still stands.
 */
export function parseReview(value: unknown): Review {
	review(value, "review");
	const record = value as Review;
	const stages = record.steps.map(({ stage }) => stage);
	if (record.status === "waiting") {
		stages.push(record.stage);
		checkQuestion(record.question);
	}
	checkStageIds(stages, "review.steps");
	return record;
}
