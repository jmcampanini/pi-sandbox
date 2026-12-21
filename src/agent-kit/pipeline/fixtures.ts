import { NO_GRANTS } from "../../engine/index.ts";
import type { ReviewRequest } from "./review.ts";
export const PLAIN = {
	action: { kind: "run", command: "npm install", cwd: "/repo" },
	access: { mode: "sandbox", grant: NO_GRANTS },
} satisfies ReviewRequest;
export const ESCALATED = {
	...PLAIN,
	reason: "needs the registry",
	access: { mode: "sandbox", grant: { network: true, unixSockets: false, write: ["~/.npm"], read: [] } },
} satisfies ReviewRequest;
export const EDIT = {
	action: {
		kind: "edit",
		path: "/repo/vendor/retry.js",
		edits: [{ oldText: "delay: 100", newText: "delay: 250" }],
	},
	access: {
		mode: "sandbox",
		grant: { network: false, unixSockets: false, write: ["/repo/vendor/retry.js"], read: [] },
	},
} satisfies ReviewRequest;
