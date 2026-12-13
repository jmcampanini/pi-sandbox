/**
 * One thing the session holds that a reviewer may read. Only a `user` entry is a prompt the user typed, and so
 * only it can authorize anything. The agent's own prose is never evidence.
 */
export type EvidenceEntry =
	| { kind: "user"; text: string }
	/** A message in the user's name that the user did not type, such as one an extension sent. */
	| { kind: "unverified-user"; text: string }
	/** `input` is the call's arguments as one line of JSON. */
	| { kind: "tool-call"; tool: string; input: string }
	| { kind: "tool-result"; tool: string; output: string };

/**
 * The part of the evidence a reviewer is shown. Each entry is one line: its number in the session, who it is
 * from, and its content with every line break escaped, so nothing inside an entry can pass for another entry.
 */
export interface ShownEvidence {
	lines: string[];
	/** The numbers of the shown entries that are the user's own prompts. */
	userEntries: number[];
	/** Whether older entries were left out to stay inside the budget. */
	omitted: boolean;
}

const BYTES_PER_TOKEN = 4;

/** The most the content of one entry may take as it is shown. A longer one keeps its start and its end. */
const ENTRY_TOKENS = { message: 5_000, tool: 1_000 };

/** The most each kind of entry may take together, as shown. */
const WINDOW_TOKENS = { message: 20_000, tool: 10_000 };

export function tokens(text: string): number {
	return Math.ceil(Buffer.byteLength(text) / BYTES_PER_TOKEN);
}

/** How many bytes the start and the end of a cut text may each keep, with room left for the note between them. */
function halfOf(maxTokens: number, note: string): number {
	return Math.floor((maxTokens * BYTES_PER_TOKEN - Buffer.byteLength(note)) / 2);
}

function unicodeEscape(character: string): string {
	return `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;
}

/** Text as the inside of a JSON string, with the line breaks JSON leaves alone escaped as well. */
function escaped(text: string): string {
	return JSON.stringify(text)
		.slice(1, -1)
		.replace(/[\u0085\u2028\u2029]/g, unicodeEscape);
}

/**
 * One line of JSON, cut in the middle when it would take more than `maxTokens`, with a note of how much is
 * gone. The cut can fall inside an escape, which a reader of the note expects.
 */
export function clipMiddle(json: string, maxTokens: number): string {
	if (tokens(json) <= maxTokens) return json;

	const note = (omitted: number) => `<truncated omitted_approx_tokens="${omitted}" />`;
	const half = halfOf(maxTokens, note(tokens(json)));
	const head = longestWithin(json.length, half, (count) => start(json, count));
	const tail = longestWithin(json.length, half, (count) => end(json, count));
	return `${head}${note(tokens(json) - tokens(head) - tokens(tail))}${tail}`;
}

/** Text as a JSON string on one line, cut in the middle when it would take more than `maxTokens`, with a note of how much is gone. */
export function quoted(text: string, maxTokens: number): string {
	const whole = escaped(text);
	if (tokens(`"${whole}"`) <= maxTokens) return `"${whole}"`;

	const note = (omitted: number) => `<truncated omitted_approx_tokens=\\"${omitted}\\" />`;
	const half = halfOf(maxTokens, `"${note(tokens(whole))}"`);
	const head = longestWithin(text.length, half, (count) => escaped(start(text, count)));
	const tail = longestWithin(text.length, half, (count) => escaped(end(text, count)));
	return `"${head}${note(tokens(whole) - tokens(head) - tokens(tail))}${tail}"`;
}

const isHighSurrogate = (unit: number): boolean => unit >= 0xd800 && unit <= 0xdbff;
const isLowSurrogate = (unit: number): boolean => unit >= 0xdc00 && unit <= 0xdfff;

/** The first `count` units of a text, or one fewer when that would end on half of a character. */
function start(text: string, count: number): string {
	return text.slice(0, isHighSurrogate(text.charCodeAt(count - 1)) ? count - 1 : count);
}

/** The last `count` units of a text, or one fewer when that would begin on half of a character. */
function end(text: string, count: number): string {
	const from = text.length - count;
	return text.slice(isLowSurrogate(text.charCodeAt(from)) ? from + 1 : from);
}

/**
 * The longest piece of a text of `length` characters that takes at most `bytes`, where `piece` gives the first
 * or last `count` characters as they will be written.
 */
function longestWithin(length: number, bytes: number, piece: (count: number) => string): string {
	let fits = "";
	let low = 1;
	let high = Math.min(length, bytes);
	while (low <= high) {
		const count = Math.floor((low + high) / 2);
		const written = piece(count);
		if (Buffer.byteLength(written) <= bytes) {
			fits = written;
			low = count + 1;
		} else {
			high = count - 1;
		}
	}
	return fits;
}

/**
 * Picks the entries a reviewer reads. Messages and tool entries each have a window that holds the newest of
 * them. A window that fills up moves forward by half its size at once, so between two moves every review of a
 * session starts with the same text, which the model provider can then serve from its cache.
 */
export function showEvidence(entries: readonly EvidenceEntry[]): ShownEvidence {
	const lines = entries.map((entry, index) => ({
		number: index + 1,
		fromUser: entry.kind === "user",
		bucket: bucketOf(entry),
		text: `[${index + 1}] ${render(entry)}`,
	}));
	const first = {
		message: windowStart(lines, "message"),
		tool: windowStart(lines, "tool"),
	};

	const shown = lines.filter((line, index) => index >= first[line.bucket]);
	return {
		lines: shown.map((line) => line.text),
		userEntries: shown.flatMap((line) => (line.fromUser ? [line.number] : [])),
		omitted: first.message > 0 || first.tool > 0,
	};
}

type Bucket = keyof typeof WINDOW_TOKENS;

function bucketOf(entry: EvidenceEntry): Bucket {
	return entry.kind === "user" || entry.kind === "unverified-user" ? "message" : "tool";
}

function render(entry: EvidenceEntry): string {
	switch (entry.kind) {
		case "user":
			return `user: ${quoted(entry.text, ENTRY_TOKENS.message)}`;
		case "unverified-user":
			return `message in the user's name that the user did not type, untrusted: ${quoted(entry.text, ENTRY_TOKENS.message)}`;
		case "tool-call":
			return `tool ${toolName(entry.tool)} call: ${clipMiddle(oneLine(entry.input), ENTRY_TOKENS.tool)}`;
		case "tool-result":
			return `tool ${toolName(entry.tool)} result: ${quoted(entry.output, ENTRY_TOKENS.tool)}`;
	}
}

/** JSON with the line breaks it may hold unescaped, which are not valid inside its strings anyway, escaped. */
function oneLine(json: string): string {
	return json.replace(/[\n\r\u0085\u2028\u2029]/g, unicodeEscape);
}

/** A tool's name is the model's to write, so it is kept to the characters a name is made of. */
function toolName(name: string): string {
	return name.replace(/[^\w.:-]/g, "?");
}

/** The index of the first line of a bucket that its window still holds. Each line costs its text and its line break. */
function windowStart(lines: readonly { bucket: Bucket; text: string }[], bucket: Bucket): number {
	const size = WINDOW_TOKENS[bucket];
	const step = size / 2;
	const costs = lines.map((line) => (line.bucket === bucket ? tokens(`${line.text}\n`) : 0));
	const total = costs.reduce((sum, cost) => sum + cost, 0);
	if (total <= size) return 0;

	const toDrop = Math.ceil((total - size) / step) * step;
	let dropped = 0;
	for (const [index, cost] of costs.entries()) {
		if (dropped >= toDrop) return index;
		dropped += cost;
	}
	return lines.length;
}
