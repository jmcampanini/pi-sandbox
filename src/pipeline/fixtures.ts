import type { Request } from "./review.ts";

/** Requests that the stage tests share. */
export const PLAIN: Request & { tool: "bash" } = {
	id: "req-1",
	callId: "call-1",
	tool: "bash",
	command: "npm install",
	cwd: "/repo",
	escalation: null,
};
export const ESCALATED: Request & { tool: "bash" } = {
	...PLAIN,
	escalation: { reason: "needs the registry", access: { network: true, write: ["~/.npm"], read: [] } },
};

/** An edit of a file the sandbox keeps read-only. */
export const EDIT: Request & { tool: "edit" } = {
	id: "req-2",
	callId: "call-2",
	tool: "edit",
	path: "/repo/vendor/retry.js",
	patch: "*** Begin Patch\n*** Update File: /repo/vendor/retry.js\n@@\n-delay: 100\n+delay: 250\n*** End Patch",
	cwd: "/repo",
	access: { network: false, write: ["/repo/vendor/retry.js"], read: [] },
};
