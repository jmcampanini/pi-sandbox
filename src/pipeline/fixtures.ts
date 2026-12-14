import type { ReviewRequest } from "./review.ts";
export const PLAIN = {
	id: "call-1",
	action: { kind: "run", command: "npm install", cwd: "/repo" },
	access: "sandbox",
} satisfies ReviewRequest;
export const ESCALATED = {
	...PLAIN,
	reason: "needs the registry",
	access: { network: true, write: ["~/.npm"], read: [] },
} satisfies ReviewRequest;
export const EDIT = {
	id: "call-2",
	action: {
		kind: "edit",
		path: "/repo/vendor/retry.js",
		edits: [{ oldText: "delay: 100", newText: "delay: 250" }],
	},
	access: { network: false, write: ["/repo/vendor/retry.js"], read: [] },
} satisfies ReviewRequest;
