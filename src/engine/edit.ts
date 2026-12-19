import type { Edit, EditFailure } from "./operations.ts";

export function applyEdits(original: string, edits: readonly Edit[]): string {
	const error = (message: string, detail: EditFailure) => Object.assign(new Error(message), detail);
	const lf = (text: string) => text.replace(/\r\n?/g, "\n");
	const bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
	const source = original.slice(bom.length);
	const text = lf(source);
	if (edits.length === 0) throw error("expected at least one edit", { code: "invalid_edit" });
	const matches = edits.map(({ oldText, newText }, editIndex) => {
		if (!oldText) throw error("oldText must not be empty", { code: "invalid_edit", editIndex });
		if (/\p{Surrogate}/u.test(oldText) || /\p{Surrogate}/u.test(newText))
			throw error("invalid Unicode in edit", { code: "invalid_edit", editIndex });
		const needle = lf(oldText);
		const replacement = lf(newText);
		if (needle === replacement) throw error("edit makes no change", { code: "invalid_edit", editIndex });
		const start = text.indexOf(needle);
		if (start < 0) throw error("oldText was not found", { code: "edit_not_found", editIndex });
		let occurrences = 1;
		for (let at = text.indexOf(needle, start + 1); at >= 0; at = text.indexOf(needle, at + 1)) occurrences++;
		if (occurrences > 1) throw error("oldText is not unique", { code: "edit_ambiguous", editIndex, occurrences });
		return { start, end: start + needle.length, replacement, editIndex };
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
	let previous: number | undefined;
	for (const { start, end, replacement, editIndex } of matches) {
		const from = offset(start);
		if (from < cursor && previous !== undefined) {
			throw error("edits overlap", { code: "edit_overlap", editIndex, conflictingIndex: previous });
		}
		previous = editIndex;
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
	if (lf(result) === lf(original)) throw error("edits make no change", { code: "invalid_edit" });
	return result;
}
