import { describe, expect, it } from "vitest";
import { editPatch, patchBody, writePatch } from "./patch.ts";

describe("a file change as a patch", () => {
	it("gives each replacement of an edit a hunk of its own, with every old and new line marked", () => {
		const patch = editPatch("/repo/a.ts", [
			{ oldText: "const a = 1;\nconst b = 2;\n", newText: "const a = 3;\n" },
			{ oldText: "old", newText: "new\nnewer" },
		]);

		expect(patch).toBe(
			"*** Begin Patch\n*** Update File: /repo/a.ts\n@@\n-const a = 1;\n-const b = 2;\n+const a = 3;\n@@\n-old\n+new\n+newer\n*** End Patch",
		);
	});

	it("shows a line break that an edit takes away or adds, as an empty line", () => {
		expect(editPatch("/repo/a.txt", [{ oldText: "alpha\n", newText: "alpha" }])).toBe(
			"*** Begin Patch\n*** Update File: /repo/a.txt\n@@\n-alpha\n-\n+alpha\n*** End Patch",
		);
		expect(editPatch("/repo/a.txt", [{ oldText: "alpha", newText: "alpha\n" }])).toBe(
			"*** Begin Patch\n*** Update File: /repo/a.txt\n@@\n-alpha\n+alpha\n+\n*** End Patch",
		);
	});

	it("adds a file that a write makes", () => {
		expect(writePatch("/repo/new.txt", "one\ntwo\n", false)).toBe(
			"*** Begin Patch\n*** Add File: /repo/new.txt\n+one\n+two\n*** End Patch",
		);
	});

	it("deletes the file first when a write replaces one", () => {
		expect(writePatch("/repo/old.txt", "one", true)).toBe(
			"*** Begin Patch\n*** Delete File: /repo/old.txt\n*** Add File: /repo/old.txt\n+one\n*** End Patch",
		);
	});

	it("is shown to a person without the lines that open and close it", () => {
		expect(patchBody("*** Begin Patch\n*** Add File: /repo/new.txt\n+one\n*** End Patch")).toBe(
			"*** Add File: /repo/new.txt\n+one",
		);
	});

	it("is shown to a person as one replacement where a write deletes a file to add it again", () => {
		expect(patchBody(writePatch("/repo/old.txt", "one\n", true))).toBe("*** Replace File: /repo/old.txt\n+one");
	});

	it("tells a person that a file written with no content will be empty, where nothing would be under its name", () => {
		expect(patchBody(writePatch("/repo/new.txt", "", false))).toBe(
			"*** Add File: /repo/new.txt\n(the file will be empty)",
		);
		expect(patchBody(writePatch("/repo/old.txt", "", true))).toBe(
			"*** Replace File: /repo/old.txt\n(the file will be empty)",
		);
		expect(patchBody(writePatch("/repo/old.txt", "\n", true))).toBe("*** Replace File: /repo/old.txt\n+");
	});
});
