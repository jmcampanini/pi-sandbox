import { existsSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { matchesFileAccess, type Access, type SpecificAccess } from "./engine/access.ts";
import { checkPath, findEngine, inShell, type Engine } from "./engine/engine.ts";
import { failure, helperProgram } from "./engine/helper.ts";
import { takesInProc } from "./engine/linux/bubblewrap.ts";
import { isProtected, lockedMode, modeAt, resolvePolicy, type Policy, type ResolvedPolicy } from "./engine/policy.ts";
import { run as runLaunch, type RunOptions } from "./engine/run.ts";
import { isVerdict, type Verdict } from "./model-reviewer/model.ts";
import { actionName, PIPELINE, type Approved, type Denied, type Action, type ReviewOf } from "./pipeline/review.ts";

type Options = Partial<Pick<RunOptions, "onOutput" | "signal" | "timeout" | "env">> & {
	engine?: Engine;
	shellPath?: string;
};

export class Refused extends Error {
	override name = "Refused";
}

function executionFor(action: Action, options: Options) {
	if (action.kind === "run") {
		return { argv: inShell(action.command, options.shellPath), cwd: action.cwd, env: options.env };
	}
	const operation = action.kind === "write" && action.exclusive ? "create" : action.kind;
	const input =
		action.kind === "read" ? undefined : action.kind === "edit" ? JSON.stringify(action.edits) : action.content;
	return {
		argv: helperProgram(operation, action.path),
		cwd: "/",
		env: { BUN_BE_BUN: "1" },
		stdin: input === undefined ? undefined : Buffer.from(input),
	};
}

export function opensHostProc(path: string, engine: Engine): boolean {
	return engine.proc === "inherited" && takesInProc(path);
}

export function whyNotWritable(
	path: string,
	policy: ResolvedPolicy,
	engine?: Engine,
): "missing" | "protected" | "host /proc" | undefined {
	if (isProtected(path, policy.readOnly) || lockedMode(policy.paths, path) === "deny") return "protected";
	if (!existsSync(path)) return "missing";
	return engine && opensHostProc(path, engine) ? "host /proc" : undefined;
}

/** Only the host knows why the command needs extra access. Paths here are already absolute. */
export function additionalAccess(policy: ResolvedPolicy, access: SpecificAccess, engine?: Engine): Access {
	const network = access.network && !policy.network;
	const write = access.write.filter(
		(path) => modeAt(policy.paths, path) !== "write" || isProtected(path, policy.readOnly),
	);
	const read = access.read.filter((path) => modeAt(policy.paths, path) === "deny");
	for (const path of read)
		if (lockedMode(policy.paths, path) === "deny") throw new Refused(`${path} is locked and hidden.`);
	for (const path of write) {
		const problem = whyNotWritable(path, policy, engine);
		if (problem === "protected") throw new Refused(`The write path ${path} is locked in the sandbox.`);
		if (problem === "missing")
			throw new Refused(
				`The write path ${path} does not exist, and the sandbox can open only paths that do. Ask for a folder that exists.`,
			);
		if (problem === "host /proc")
			throw new Refused(
				`The write path ${path} cannot be opened where the sandbox keeps the host's /proc, because that would make /proc writable.`,
			);
	}
	return network || write.length || read.length ? { network, write, read } : "sandbox";
}

function openedForWrite(file: string): string {
	if (!isAbsolute(file) || resolve(file) !== file) throw new Refused("A write requires an absolute, resolved path.");
	if (existsSync(file)) return file;
	let missing = file;
	while (!existsSync(dirname(missing))) missing = dirname(missing);
	return dirname(missing);
}

export function writeAccess(policy: ResolvedPolicy, file: string, engine?: Engine): Access {
	const opened = openedForWrite(file);
	if (lockedMode(policy.paths, file) === "deny") throw new Refused(`${file} is locked and hidden.`);
	if (isProtected(file, policy.readOnly)) throw new Refused(`${file} is locked read-only in the sandbox.`);
	if (engine && opensHostProc(opened, engine))
		throw new Refused(`${file} cannot be written, because the sandbox here keeps the host's /proc read-only.`);
	if (modeAt(policy.paths, file) === "write" && modeAt(policy.paths, opened) === "write") return "sandbox";
	return { network: false, write: [file], read: [] };
}

function launchAccess(base: ResolvedPolicy, review: ReviewOf<Approved>, engine: Engine): Access {
	const { action } = review.request;
	const approved = review.state.access;
	if (action.kind === "run") return approved;
	const { kind, path } = action;
	const notApproved = `${path} needs more access than was approved. Send the change again for review.`;
	if (!matchesFileAccess(approved, kind, path)) throw new Refused(notApproved);
	const need =
		kind === "read"
			? additionalAccess(base, { network: false, read: [path], write: [] }, engine)
			: writeAccess(base, path, engine);
	if (need === "sandbox") return need;
	if (approved === "sandbox") throw new Refused(notApproved);
	return kind === "read" ? need : { ...need, write: [openedForWrite(path)] };
}

/** Execute the approved action under the current policy. */
export async function execute(policy: Policy, review: ReviewOf<Approved>, options: Options = {}) {
	if (review.state.is !== "approved") throw new Refused("Execution requires approval.");
	const { action, id } = review.request;
	if (action.kind === "write" && typeof action.content !== "string") throw new Refused("A write requires content.");
	const base = resolvePolicy(policy, "sandbox");
	const engine = options.engine ?? findEngine(base.paths.filter((r) => r.mode === "write").map((r) => r.path));
	if ("problem" in engine) throw new Refused(engine.problem);
	const access = launchAccess(base, review, engine);
	const effective = access === "sandbox" ? base : resolvePolicy(policy, access);
	const atLaunch = new Set(effective.paths.map((rule) => rule.path));
	for (const { path } of policy.paths) if (!atLaunch.has(path)) checkPath(path);
	if (access !== "sandbox") {
		for (const path of [...access.read, ...access.write]) if (!atLaunch.has(path)) checkPath(path);
	}
	const target =
		action.kind === "run" ? action.cwd : action.kind === "write" ? openedForWrite(action.path) : action.path;
	if (!atLaunch.has(target)) checkPath(target);

	const execution = executionFor(action, options);
	const launch = engine.launch(execution.argv, effective);
	const output: Buffer[] = [];
	const diagnostics: Buffer[] = [];
	const { exitCode } = await runLaunch(launch, {
		cwd: execution.cwd,
		env: execution.env,
		stdin: execution.stdin,
		signal: options.signal,
		timeout: options.timeout,
		onOutput: options.onOutput ?? ((part) => output.push(part)),
		...(action.kind === "run" ? {} : { onErrorOutput: (part: Buffer) => diagnostics.push(part) }),
	});
	if (exitCode !== 0 && action.kind !== "run") throw failure(Buffer.concat(diagnostics).toString("utf8"));
	return { requestId: id, exitCode, output: Buffer.concat(output) };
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
		request.action.kind === "run"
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
