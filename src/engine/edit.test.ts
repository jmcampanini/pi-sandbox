import { expect, it } from "vitest";
import { applyEdits } from "./edit.ts";

it("matches every edit against the original, preserving the BOM and mixed line endings", () => {
	const original = "\uFEFFstart\r\nfirst\r\nsecond\r\nlast\nend";
	expect(
		applyEdits(original, [
			{ oldText: "last", newText: "first\nnext" },
			{ oldText: "first\nsecond", newText: "more\ntext" },
		]),
	).toBe("\uFEFFstart\r\nmore\r\ntext\r\nfirst\nnext\nend");
});

it.each([
	["a\r\nb\nc", "a\nb\nc", "a\nB\nc", "a\r\nB\nc"],
	["a\rb\nc", "b", "", "a\r\n\nc"],
	["a\rb\nc", "b", "\nB", "a\r\n\nB\nc"],
	["a😀b", "😀", "🦉", "a🦉b"],
])("preserves line breaks and Unicode when editing %j", (original, oldText, newText, expected) => {
	expect(applyEdits(original, [{ oldText, newText }])).toBe(expected);
});

it.each([
	[[], "at least one"],
	[[{ oldText: "\ud83d", newText: "x" }], "Unicode"],
	[[{ oldText: "start", newText: "\ud800" }], "Unicode"],
	[
		[
			{ oldText: "start", newText: "start" },
			{ oldText: "aaaa", newText: "a" },
		],
		"no change",
	],
	[[{ oldText: "", newText: "add" }], "empty"],
	[[{ oldText: "aaa", newText: "b" }], "not unique"],
	[
		[
			{ oldText: "start", newText: "ok" },
			{ oldText: "missing", newText: "bad" },
		],
		"not found",
	],
	[
		[
			{ oldText: "start", newText: "ok" },
			{ oldText: "art", newText: "bad" },
		],
		"overlap",
	],
	[[{ oldText: "start", newText: "start" }], "no change"],
	[[{ oldText: '"hello"', newText: "hi" }], "not found"],
] as const)("rejects invalid edits %j", (edits, message) => {
	expect(() => applyEdits("start aaaa \u201chello\u201d 😀\n", edits)).toThrow(message);
});

it("reports the original edit indices when the matching text is in a different order", () => {
	expect(() =>
		applyEdits("abcde", [
			{ oldText: "cd", newText: "CD" },
			{ oldText: "e", newText: "E" },
			{ oldText: "bc", newText: "BC" },
		]),
	).toThrow(expect.objectContaining({ code: "edit_overlap", editIndex: 0, conflictingIndex: 2 }));
});
