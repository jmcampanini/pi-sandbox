import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { matchesFileAccess, type Access, type SpecificAccess } from "./engine/access.ts";
import { findEngine, inShell, type Engine } from "./engine/engine.ts";
import { helperProgram } from "./engine/helper.ts";
import { takesInProc } from "./engine/linux/bubblewrap.ts";
import {
	absolutePath,
	isProtected,
	lockedMode,
	modeAt,
	resolvePolicy,
	type Policy,
	type ResolvedPolicy,
	type Place,
} from "./engine/policy.ts";
import { run as runLaunch, type RunOptions } from "./engine/run.ts";
import { isVerdict, type Verdict } from "./model-reviewer/model.ts";
import {
	actionName,
	PIPELINE,
	type Approved,
	type Denied,
	type ReviewRequest,
	type ReviewOf,
} from "./pipeline/review.ts";

export type Execution = { argv: string[]; cwd: string; stdin?: Uint8Array; env?: NodeJS.ProcessEnv };
export type Request = { review: ReviewRequest; execution: Execution };
type Options = Partial<Omit<RunOptions, "cwd" | "env" | "stdin">> & { engine?: Engine; where?: Place };

export class Refused extends Error {
	override name = "Refused";
}

export function run(
	command: string,
	options: { cwd: string; shellPath?: string | undefined; env?: NodeJS.ProcessEnv | undefined },
): Execution {
	return { argv: inShell(command, options.shellPath), cwd: options.cwd, ...(options.env ? { env: options.env } : {}) };
}

export function read(path: string): Execution {
	return { argv: helperProgram("read", path), cwd: "/", env: { BUN_BE_BUN: "1" } };
}

export function write(path: string, content: string | Uint8Array, options: { exclusive?: boolean } = {}): Execution {
	return {
		argv: helperProgram(options.exclusive ? "create" : "write", path),
		cwd: "/",
		env: { BUN_BE_BUN: "1" },
		stdin: Buffer.from(content),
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
	const mode = modeAt(policy.paths, file);
	if (lockedMode(policy.paths, file) === "deny") throw new Refused(`${file} is locked and hidden.`);
	if (isProtected(file, policy.readOnly)) throw new Refused(`${file} is locked read-only in the sandbox.`);
	if (engine && opensHostProc(opened, engine))
		throw new Refused(`${file} cannot be written, because the sandbox here keeps the host's /proc read-only.`);
	if (mode === "write" && modeAt(policy.paths, opened) === "write") return "sandbox";
	return { network: false, write: [file], read: [] };
}

function launchAccess(base: ResolvedPolicy, review: ReviewOf<Approved>, engine: Engine): Access {
	const { action } = review.request;
	const approved = review.state.access;
	if (action.kind === "run") return approved;
	const { kind, path } = action;
	if (!matchesFileAccess(approved, kind, path))
		throw new Refused(`${path} needs more access than was approved. Send the change again for review.`);
	const need =
		kind === "read"
			? additionalAccess(base, { network: false, read: [path], write: [] }, engine)
			: writeAccess(base, path, engine);
	if (need === "sandbox") return need;
	if (approved === "sandbox") {
		throw new Refused(`${path} needs more access than was approved. Send the change again for review.`);
	}
	return kind === "read" ? need : { ...need, write: [openedForWrite(path)] };
}

/** Run only an approved call. The caller is responsible for matching the payload to the reviewed action. */
export async function execute(policy: Policy, review: ReviewOf<Approved>, execution: Execution, options: Options = {}) {
	if (review.state.is !== "approved") throw new Refused("Execution requires approval.");
	const { action, id } = review.request;
	const where = options.where ?? { cwd: action.kind === "run" ? execution.cwd : dirname(action.path), home: homedir() };
	for (const { path } of policy.paths) {
		if (absolutePath(path, where) !== path)
			throw new Refused(`Policy path ${path} must be absolute with links resolved.`);
		if (!existsSync(path)) throw new Refused(`Policy path ${path} does not exist.`);
	}
	const base = resolvePolicy(policy, "sandbox", where);
	const engine = options.engine ?? findEngine(base.paths.filter((r) => r.mode === "write").map((r) => r.path));
	if ("problem" in engine) throw new Refused(engine.problem);
	const access = launchAccess(base, review, engine);
	if (access !== "sandbox") {
		for (const path of [...access.read, ...access.write]) {
			if (absolutePath(path, where) !== path)
				throw new Refused(`ELOOP: a link now stands on the way to ${path}. Send the request again.`);
			if (!existsSync(path)) throw new Refused(`Access path ${path} does not exist.`);
		}
	}
	const effective = access === "sandbox" ? base : resolvePolicy(policy, access, where);
	const launch = engine.launch(execution.argv, effective);
	const output: Buffer[] = [];
	try {
		const { exitCode } = await runLaunch(launch, {
			cwd: execution.cwd,
			env: execution.env,
			stdin: execution.stdin,
			signal: options.signal,
			timeout: options.timeout,
			onOutput: options.onOutput ?? ((part) => output.push(part)),
		});
		return { requestId: id, exitCode, output: Buffer.concat(output) };
	} finally {
		launch.cleanUp();
	}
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
