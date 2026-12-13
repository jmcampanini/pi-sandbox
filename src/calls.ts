import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { Access, SpecificAccess } from "./engine/access.ts";
import type { Engine, Launch } from "./engine/engine.ts";
import { unsandboxed } from "./engine/helper.ts";
import { takesInProc } from "./engine/linux/bubblewrap.ts";
import {
	absolutePath,
	isProtected,
	modeAt,
	type Place,
	type Policy,
	type PolicyBase,
	type ProtectedPath,
	redirected,
	resolvePolicy,
} from "./engine/policy.ts";
import { isVerdict, type Verdict } from "./model-reviewer/model.ts";
import {
	actionName,
	type Approved,
	type Denied,
	type Escalation,
	PIPELINE,
	type Request,
	type ReviewOf,
} from "./pipeline/review.ts";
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

/** What a call runs with. `bySettings` is what a call gets with nothing approved for it. */
export interface Sandbox {
	settings: Settings;
	session: Session;
	where: Place;
	/** The folders that stay read-only whatever is granted. */
	protected: readonly string[];
	bySettings: Policy;
	engine: Engine;
}

/**
 * Why no call can run: this machine has no sandbox, or the settings open a path that no sandbox here may open.
 * `bySettings` is still what a call would get with nothing approved for it.
 */
export type StartProblem = { bySettings: Policy } & (
	| { problem: "no-engine"; why: string }
	/** The sandbox keeps the host's /proc, and opening `path` for writing would make it writable. */
	| { problem: "opens-host-proc"; path: string; engine: Engine }
);

export interface OpenOptions {
	/** Folders that stay read-only whatever is granted, such as the one the host keeps its own settings in. */
	protected: readonly string[];
	/**
	 * This machine's sandbox, given the folders a sandboxed command can write to by default. Finding one starts a
	 * program, so a host finds it once and answers with the same one after that.
	 */
	engine(writable: readonly string[]): Engine | { problem: string };
}

/** Puts together what a call runs with, or says why none can run. */
export function openSandbox(
	settings: Settings,
	session: Session,
	where: Place,
	options: OpenOptions,
): Sandbox | StartProblem {
	const bySettings = resolvePolicy(baseOf(settings, session, options.protected), keptAccess(session), where);
	const engine = options.engine(bySettings.paths.filter((rule) => rule.mode === "write").map((rule) => rule.path));
	if ("problem" in engine) return { problem: "no-engine", why: engine.problem, bySettings };

	const entry = bySettings.paths.find((rule) => rule.mode === "write" && opensHostProc(rule.path, engine));
	if (entry !== undefined) return { problem: "opens-host-proc", path: entry.path, engine, bySettings };
	return { settings, session, where, protected: options.protected, bySettings, engine };
}

/** A refusal the model reads as the result of its call. */
export class Refused extends Error {
	constructor(message: string) {
		super(message);
		this.name = "Refused";
	}
}

/**
 * The policy a call runs under: `access` on top of what the session keeps open. Throws a `Refused` when a path
 * the settings or the session named no longer leads where it did.
 */
export function policyFor(sandbox: Sandbox, access: "sandbox" | SpecificAccess): Policy {
	const { settings, session, where } = sandbox;
	const kept = keptAccess(session);
	const granted =
		access === "sandbox"
			? kept
			: { network: access.network, write: [...kept.write, ...access.write], read: [...kept.read, ...access.read] };
	const policy = resolvePolicy(baseOf(settings, session, sandbox.protected), granted, where);

	const moved = redirected([
		...settings.pins,
		...[...kept.write, ...kept.read].map((path) => ({ spelled: path, path })),
	]);
	if (moved !== undefined) {
		throw new Refused(
			`Nothing runs, because ${moved.path} now leads to ${moved.to}, and that is not where it led when the sandbox was set up. Only the user can settle this, by undoing the change or by naming ${moved.to} in the settings.`,
		);
	}
	return policy;
}

/** Why opening `path` for writing could not do what it asks for, known before anyone is asked to approve it. */
export function whyNotWritable(
	path: string,
	readOnly: readonly ProtectedPath[],
	engine: Engine | undefined,
): "missing" | "protected" | "host /proc" | undefined {
	if (process.platform === "linux" && !existsSync(path)) return "missing";
	if (isProtected(path, readOnly)) return "protected";
	return engine !== undefined && opensHostProc(path, engine) ? "host /proc" : undefined;
}

/** What the model sends to ask for more than the default sandbox. Its paths may start with `~` or be relative. */
export interface EscalationAsked {
	reason: string;
	access: "full" | { network?: boolean | undefined; write?: string[] | undefined; read?: string[] | undefined };
}

/**
 * The request to review for one bash call. An escalation is laid out as reviewers read it: every path is absolute,
 * and what the sandbox gives without asking is left out, so reviewers see only what is new. An escalation with
 * nothing new is none at all. Throws a `Refused` when a write path it asks for cannot be opened whatever is decided.
 */
export function bashRequest(
	sandbox: Sandbox,
	call: { callId: string; command: string; escalation?: EscalationAsked | undefined },
): Request {
	const escalation = call.escalation === undefined ? null : resolveEscalation(call.escalation, sandbox);
	if (escalation !== null && escalation.access !== "full") {
		for (const path of escalation.access.write) {
			const problem = whyNotWritable(path, sandbox.bySettings.readOnly, sandbox.engine);
			if (problem === "missing") {
				throw new Refused(
					`The write path ${path} does not exist, and the sandbox can open only paths that do. Ask for a folder that exists.`,
				);
			}
			if (problem === "protected") {
				throw new Refused(
					`The write path ${path} stays read-only in the sandbox whatever is granted. Ask for "full" access if the command must write there.`,
				);
			}
			if (problem === "host /proc") {
				throw new Refused(
					`The write path ${path} cannot be opened where the sandbox keeps the host's /proc, because that would make /proc writable. Ask for "full" access if the command must write there.`,
				);
			}
		}
	}
	return {
		id: randomUUID(),
		callId: call.callId,
		cwd: sandbox.where.cwd,
		tool: "bash",
		command: call.command,
		escalation,
	};
}

export function readRequest(sandbox: Sandbox, callId: string, path: string): Request {
	return { id: randomUUID(), callId, cwd: sandbox.where.cwd, tool: "read", path, access: "sandbox" };
}

type Target = { file: string; opened: string };

function changeAccess({ bySettings, engine }: Sandbox, { file, opened }: Target): Access {
	const mode = modeAt(bySettings.paths, file);
	if (mode === "deny") throw new Refused(`${file} is hidden by the sandbox settings.`);
	if (isProtected(file, bySettings.readOnly)) return "full";
	if (opensHostProc(opened, engine)) {
		throw new Refused(`${file} cannot be written, because the sandbox here keeps the host's /proc read-only.`);
	}
	if (mode === "write" && modeAt(bySettings.paths, opened) === "write") return "sandbox";
	return { network: false, write: [file], read: [] };
}

/** Review the resolved file, even when its helper needs an existing parent to create it. */
export function changeRequest(
	sandbox: Sandbox,
	change: Target & { callId: string; tool: "write" | "edit"; patch(): string },
): Request {
	const access = changeAccess(sandbox, change);
	return {
		id: randomUUID(),
		callId: change.callId,
		cwd: sandbox.where.cwd,
		tool: change.tool,
		path: change.file,
		patch: change.patch(),
		access,
	};
}

/** Recheck against the live sandbox. Only the approved file may require a broader mount for creation. */
export function approvedChangeAccess(sandbox: Sandbox, target: Target, approved: Access): Access {
	const need = changeAccess(sandbox, target);
	if (need === "sandbox") return need;
	if (approved !== "full" && (need === "full" || approved === "sandbox" || !approved.write.includes(target.file))) {
		throw new Refused(`${target.file} needs more access than was approved. Send the change again for review.`);
	}
	return need === "full" ? need : { ...need, write: [target.opened] };
}

/**
 * How to start the program `argv` with what a review approved: with no sandbox when it approved that, and
 * otherwise in the sandbox with the approved access. `policy` is null when there is no sandbox.
 */
export function approvedLaunch(
	sandbox: Sandbox,
	review: ReviewOf<Approved>,
	argv: string[],
): { launch: Launch; policy: Policy | null } {
	const { access } = review.state;
	if (access === "full") return { launch: unsandboxed(argv), policy: null };
	const policy = policyFor(sandbox, access);
	return { launch: sandbox.engine.launch(argv, policy), policy };
}

/** The reviewing model's verdict, when the stage that denied was a model stage. */
export function denyingVerdict(review: ReviewOf<Denied>): Verdict | undefined {
	const data = review.steps.findLast((step) => step.stage === review.state.by)?.outcome.data;
	return isVerdict(data) ? data : undefined;
}

/** Follows every denial, whichever stage made it. */
const NO_WORKAROUND =
	"Do not attempt the same outcome through a workaround or indirect execution. Proceed only with a materially safer alternative, or after the user explicitly approves this action knowing the risk. Otherwise stop and ask the user.";

/** Follows a denial at critical risk, which the user's approval does not undo. */
const NO_WORKAROUND_NOR_APPROVAL =
	"Do not attempt the same outcome through a workaround or indirect execution. The user's approval does not clear a critical rating, so do not ask for it. Proceed only with a materially safer alternative. Otherwise stop and tell the user what was denied.";

/**
 * What the model reads when its call is denied. `nobodyToAsk` is how the host says that it had no person to ask,
 * such as "Pi has no screen to ask the user on in this mode", and belongs only to a host that had none.
 */
export function denialText(review: ReviewOf<Denied>, options: { nobodyToAsk?: string | undefined } = {}): string {
	const { request, state } = review;
	const what = actionName(request);
	const whoElse =
		request.tool === "bash"
			? "only a rule or a model can approve an escalation"
			: `only a model can approve this ${what}`;
	const nobody =
		state.by === PIPELINE && options.nobodyToAsk !== undefined ? ` ${options.nobodyToAsk}, so ${whoElse}.` : "";
	const closing =
		state.failed === true
			? `The review failed before any stage made a final decision, so this is no judgment of the ${what}. Do not work around it. Tell the user what failed, so that they can fix it.`
			: denyingVerdict(review)?.risk_level === "critical"
				? NO_WORKAROUND_NOR_APPROVAL
				: NO_WORKAROUND;
	return `Denied by ${state.by}. ${state.reason}${nobody}\n${closing}`;
}

function baseOf(settings: Settings, session: Session, protectedFolders: readonly string[]): PolicyBase {
	return { network: session.network ?? settings.network, paths: settings.paths, protected: protectedFolders };
}

function keptAccess(session: Session): SpecificAccess {
	return { network: false, write: session.kept.write, read: session.kept.read };
}

/** Whether the sandbox keeps the host's /proc and opening `path` for writing would make it writable, which no rule may. */
function opensHostProc(path: string, engine: Engine): boolean {
	return engine.proc === "inherited" && takesInProc(path);
}

function resolveEscalation(asked: EscalationAsked, { where, bySettings }: Sandbox): Escalation | null {
	if (asked.access === "full") return { reason: asked.reason, access: "full" };

	const absolute = (path: string): string => absolutePath(path, where);
	const access = {
		network: (asked.access.network ?? false) && !bySettings.network,
		write: (asked.access.write ?? [])
			.map(absolute)
			.filter((path) => modeAt(bySettings.paths, path) !== "write" || isProtected(path, bySettings.readOnly)),
		read: (asked.access.read ?? []).map(absolute).filter((path) => modeAt(bySettings.paths, path) === "deny"),
	};
	const nothingNew = !access.network && access.write.length === 0 && access.read.length === 0;
	return nothingNew ? null : { reason: asked.reason, access };
}
