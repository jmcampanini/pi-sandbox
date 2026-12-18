import type { Edit, Failure } from "./operations.ts";

export function applyEdits(original: string, edits: readonly Edit[]): string {
	const error = (code: Failure["code"], message: string) => Object.assign(new Error(message), { code });
	const lf = (text: string) => text.replace(/\r\n?/g, "\n");
	const bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
	const source = original.slice(bom.length);
	const text = lf(source);
	if (edits.length === 0) throw error("invalid_edit", "expected at least one edit");
	const matches = edits.map(({ oldText, newText }) => {
		if (!oldText) throw error("invalid_edit", "oldText must not be empty");
		if (/\p{Surrogate}/u.test(oldText) || /\p{Surrogate}/u.test(newText))
			throw error("invalid_edit", "invalid Unicode in edit");
		const needle = lf(oldText);
		const replacement = lf(newText);
		if (needle === replacement) throw error("invalid_edit", "edit makes no change");
		const start = text.indexOf(needle);
		if (start < 0) throw error("edit_not_found", "oldText was not found");
		if (text.indexOf(needle, start + 1) >= 0) throw error("edit_ambiguous", "oldText is not unique");
		return { start, end: start + needle.length, replacement };
	});
	matches.sort((a, b) => a.start - b.start);

	let crlf = source.indexOf("\r\n");
	let extra = 0;
	const offset = (index: number) => {
		while (crlf !== -1 && crlf - extra < index) {
			extra++;
			crlf = source.indexOf("\r\n", crlf + 2);
		}
		return index + extra;
	};
	let result = bom;
	let endsWithCR = false;
	const append = (part: string) => {
		if (!part) return;
		if (endsWithCR && part.startsWith("\n")) result += "\n";
		result += part;
		endsWithCR = part.endsWith("\r");
	};
	let cursor = 0;
	for (const { start, end, replacement } of matches) {
		const from = offset(start);
		if (from < cursor) throw error("invalid_edit", "edits overlap");
		const to = offset(end);
		append(source.slice(cursor, from));
		const endings = source.slice(from, to).match(/\r\n?|\n/g) ?? [];
		const fallback =
			endings.at(-1) ?? source.slice(from).match(/\r\n?|\n/)?.[0] ?? source.match(/\r\n?|\n/)?.[0] ?? "\n";
		for (const [index, line] of replacement.split("\n").entries()) {
			if (index > 0) append(endings[index - 1] ?? fallback);
			append(line);
		}
		cursor = to;
	}
	append(source.slice(cursor));
	if (lf(result) === lf(original)) throw error("invalid_edit", "edits make no change");
	return result;
}
