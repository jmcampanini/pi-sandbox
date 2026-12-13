const BEGIN = "*** Begin Patch";
const END = "*** End Patch";
const DELETE = "*** Delete File: ";
const ADD = "*** Add File: ";
const EMPTY = "(the file will be empty)";

/**
 * The edit tool's replacements in `path`, as a patch in the format of Codex's apply_patch: one hunk to a replacement.
 * Old and new text that both end a line show no closing line break. Where only one ends a line, the edit adds or
 * takes away a line break, which shows as an empty line.
 */
export function editPatch(path: string, edits: readonly { oldText: string; newText: string }[]): string {
	const hunks = edits.flatMap(({ oldText, newText }) => {
		const whole = oldText.endsWith("\n") && newText.endsWith("\n");
		return ["@@", ...marked("-", oldText, whole), ...marked("+", newText, whole)];
	});
	return [BEGIN, `*** Update File: ${path}`, ...hunks, END].join("\n");
}

/** The write tool's new content for `path`, as a patch in the same format. `replaces` says that a file is there to lose. */
export function writePatch(path: string, content: string, replaces: boolean): string {
	return [BEGIN, ...(replaces ? [DELETE + path] : []), ADD + path, ...marked("+", content, true), END].join("\n");
}

/**
 * A patch as a person is shown it: without the two lines that only open and close it, and with a file that is
 * deleted to be added again named once, as replaced. Read alone, the first of those two lines says the file goes.
 * A file written with no content has nothing under its name, which reads as a question cut short, so it says so.
 */
export function patchBody(patch: string): string {
	if (!patch.startsWith(BEGIN + "\n")) return patch;
	const [first = "", ...rest] = patch.split("\n").slice(1, -1);
	const replaced = first.startsWith(DELETE) && rest[0] === ADD + first.slice(DELETE.length);
	const lines = replaced ? [`*** Replace File: ${first.slice(DELETE.length)}`, ...rest.slice(1)] : [first, ...rest];
	return (lines.length === 1 ? [...lines, EMPTY] : lines).join("\n");
}

/** Each line of `text` behind `mark`. `endsWhole` leaves out the empty line a closing line break would show as. */
function marked(mark: string, text: string, endsWhole: boolean): string[] {
	const lines = text.split("\n");
	if (endsWhole && lines.at(-1) === "") lines.pop();
	return lines.map((line) => mark + line);
}
