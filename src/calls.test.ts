import { expect, it } from "vitest";
import { approvedChangeAccess, changeRequest, newSession, openSandbox } from "./calls.ts";
import { readSettings } from "./settings.ts";

const where = { cwd: "/project", home: "/home/user" };
const sandbox = openSandbox(readSettings({}, where, { env: {} }), newSession(), where, {
	protected: [".pi"],
	engine: () => ({
		launch: () => {
			throw new Error("Unexpected launch");
		},
	}),
});
if ("problem" in sandbox) throw new Error(sandbox.problem);

it("does not turn a sandbox approval or an unrelated grant into write access", () => {
	const target = { file: "/shared/notes.txt", opened: "/shared/notes.txt" };
	const request = changeRequest(sandbox, { ...target, callId: "edit-1", tool: "edit", patch: () => "+new" });
	expect(request).toMatchObject({ access: { write: [target.file] } });
	expect(() => approvedChangeAccess(sandbox, target, "sandbox")).toThrow("needs more access");
	expect(() =>
		approvedChangeAccess(sandbox, target, { network: false, write: ["/other"], read: [target.file] }),
	).toThrow("needs more access");
});

it("uses only the access needed to create the approved file", () => {
	const target = { file: "/shared/new/notes.txt", opened: "/shared" };
	const grant = { network: true, write: [target.file, "/other"], read: [] };
	expect(approvedChangeAccess(sandbox, target, grant)).toEqual({ network: false, write: ["/shared"], read: [] });
	expect(approvedChangeAccess(sandbox, { file: "/project/notes.txt", opened: "/project" }, "full")).toBe("sandbox");
});
