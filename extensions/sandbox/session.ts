import {
	type Engine,
	type PathRule,
	type Place,
	type SpecificAccess,
	absolutePath,
	modeAt,
	redirected,
	resolvePolicy,
} from "../../src/engine/index.ts";
import type { ResolvedPolicy } from "../../src/engine/policy.ts";
import { additionalAccess, opensHostProc, Refused } from "../../src/calls.ts";
import type { ReviewRequest } from "../../src/pipeline/index.ts";
import type { Settings } from "./settings.ts";

/** What a host keeps for a session on top of its settings. Plain data, so a host can store it. */
export interface Session {
	/** The paths opened for the rest of the session. */
	kept: { write: string[]; read: string[] };
	/** The network as the user switched it for the session, or null while the settings decide. */
	network: boolean | null;
}

export function newSession(): Session {
	return { kept: { write: [], read: [] }, network: null };
}

/** `session` with more paths kept open. */
export function keeping(session: Session, opened: { write: readonly string[]; read: readonly string[] }): Session {
	return {
		...session,
		kept: {
			write: [...new Set([...session.kept.write, ...opened.write])],
			read: [...new Set([...session.kept.read, ...opened.read])],
		},
	};
}

export interface Sandbox {
	settings: Settings;
	where: Place;
	policy: ResolvedPolicy;
	engine: Engine;
}
export type StartProblem = { policy: ResolvedPolicy } & (
	| { problem: "no-engine"; why: string }
	| { problem: "opens-host-proc"; path: string; engine: Engine }
);
export function openSandbox(
	settings: Settings,
	session: Session,
	where: Place,
	options: { protected: string[]; engine(writable: readonly string[]): Engine | { problem: string } },
): Sandbox | StartProblem {
	const paths: PathRule[] = [...settings.paths];
	for (const folder of options.protected) {
		const path = absolutePath(folder, where);
		paths.push({ path, mode: modeAt(paths, path) === "deny" ? "deny" : "read", locked: true });
	}
	const policy = resolvePolicy(
		{ paths, network: session.network ?? settings.network },
		{ network: false, ...session.kept },
		where,
	);

	const engine = options.engine(policy.paths.filter((r) => r.mode === "write").map((r) => r.path));
	if ("problem" in engine) return { problem: "no-engine", why: engine.problem, policy };
	const entry = policy.paths.find((r) => r.mode === "write" && opensHostProc(r.path, engine));
	if (entry) return { problem: "opens-host-proc", path: entry.path, engine, policy };
	return { settings, where, policy, engine };
}

export function checkPins(settings: Settings, session: Session) {
	const moved = redirected([
		...settings.pins,
		...[...session.kept.write, ...session.kept.read].map((path) => ({ spelled: path, path })),
	]);
	if (moved !== undefined) {
		throw new Refused(
			`Nothing runs, because ${moved.path} now leads to ${moved.to}, and that is not where it led when the sandbox was set up. Only the user can settle this, by undoing the change or by naming ${moved.to} in the settings.`,
		);
	}
}

export type EscalationAsked = { reason: string; access: Partial<SpecificAccess> };
export function bashRequest(
	sandbox: Sandbox,
	call: { callId: string; command: string; escalation?: EscalationAsked | undefined },
): ReviewRequest {
	const { where, policy, engine } = sandbox;
	const asked = call.escalation?.access;
	if (call.escalation && (!asked || typeof asked !== "object"))
		throw new Refused("An escalation must specify network or file access.");
	const absolute = (path: string) => absolutePath(path, where);
	const access = additionalAccess(
		policy,
		{
			network: asked?.network ?? false,
			read: (asked?.read ?? []).map(absolute),
			write: (asked?.write ?? []).map(absolute),
		},
		engine,
	);
	return {
		id: call.callId,
		action: { kind: "run", command: call.command, cwd: where.cwd },
		access,
		...(access !== "sandbox" && call.escalation ? { reason: call.escalation.reason } : {}),
	};
}
