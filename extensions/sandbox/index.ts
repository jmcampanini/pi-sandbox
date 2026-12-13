import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	CONFIG_DIR_NAME,
	createBashToolDefinition,
	defineTool,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	parseArgs,
	ProjectTrustStore,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	bashRequest,
	denialText,
	denyingVerdict,
	keeping,
	newSession,
	openSandbox,
	policyFor,
	readSettings,
	type Sandbox,
	sandboxEnabled,
	type Session,
	type Settings,
	stagesFor,
	type StartProblem,
	whyNotWritable,
} from "../../src/index.ts";
import {
	type Access,
	absolutePath,
	blockHint,
	type Engine,
	findEngine,
	inShell,
	isInside,
	modeAt,
	type Place,
	run,
	RunStopped,
} from "../../src/engine/index.ts";
import {
	DEFAULT_INSTRUCTION_FILE,
	type ModelSettings,
	readTrustedFiles,
	type TrustedFiles,
} from "../../src/model-reviewer/index.ts";
import {
	accessAsked,
	actionName,
	type Answer,
	APPROVE,
	type Question,
	type QuestionLimits,
	type Request,
	resume,
	review,
} from "../../src/pipeline/index.ts";
import { type Call, fileTools, progressOn } from "./files.ts";
import { connectModel, fencedForT3Code, modelProblem, PROMPT_ENTRY, promptMark, sessionEvidence } from "./host.ts";
import { settingsFileProblem } from "./settings-files.ts";
import { launchedByT3Code, parentFlags } from "./t3.ts";

/** Custom session entry that records each decision with the context the stages left. */
export const DECISION_ENTRY = "sandbox-decision";

/** Custom session entry that records each time the user switches the sandbox on or off with /sandbox. */
export const SWITCH_ENTRY = "sandbox-switch";

/** Custom session entry that records the paths the user opened for the rest of the session. */
export const GRANT_ENTRY = "sandbox-grant";

/** Custom session entry that records each time the user switches the network on or off with /sandbox network. */
export const NETWORK_ENTRY = "sandbox-network";

const COMMAND_WORDS = ["on", "off", "write", "read", "network", "network off", "network on"];

/** How much of a request a question holds, so that the question and its choices stay on screen. The whole command or change is in the tool call itself. */
const QUESTION_LIMITS: QuestionLimits = {
	subject: { lines: 10, chars: 600 },
	reason: { lines: 3, chars: 300 },
	note: { lines: 1, chars: 300 },
	notes: 5,
};

/** The choice this extension adds to a question that approves access to paths. */
const APPROVE_AND_KEEP = { id: "approve-and-keep", label: "Approve, and keep the paths for this session" };

const ON_MACOS = process.platform === "darwin";

const SANDBOX_DESCRIPTION = [
	`Commands run inside a sandbox. Unless the user's settings say otherwise, a sandboxed command has no network access, can write only inside the working directory, the repository's git folder, /tmp, and $TMPDIR, and cannot read the paths those settings hide.`,
	`To run a command the sandbox would block, send \`escalation\` with a \`reason\` and the \`access\` it needs. Ask for specific access where you can: \`network\`, \`write\` paths, and \`read\` paths${ON_MACOS ? "" : ", where every write path must already exist"}. Ask for "full" only when the command cannot work inside a sandbox at all.`,
	"The git folder's `config` and `hooks` and the project's `.pi` folder can be written only with \"full\".",
	...(ON_MACOS
		? [
				'`open`, `pbcopy`, `pbpaste`, and an `osascript` script that controls another app fail in the sandbox and need "full" too. Such a script may fail as a syntax error.',
				'The keychain is closed in the sandbox, so a tool that keeps its login there, such as `gh` or git\'s `osxkeychain` credential helper, is signed out and may call its token invalid or ask for a username: what it can do signed out needs only `network`, and what needs the login needs "full".',
				'Other system services are closed too, and a program that needs one fails in its own words with no sandbox hint. Two of those failures go away with `network`: an `osascript` scripting addition such as `do shell script` fails as a syntax error, and `codesign -v` or `security verify-cert` can fail as untrusted, as a modified signature, or as `No error.` with a failing exit code. `display notification` is not among them: with `network` it exits 0 and shows nothing, and it needs "full".',
			]
		: []),
	"A process a sandboxed command leaves running in the background may be stopped when the command returns, so keep work that must finish in the foreground.",
	"An escalation is reviewed before the command runs, sometimes by the user. A denial comes back with the reviewer's reason.",
	"Only the user can switch the sandbox itself, by typing /sandbox off or /sandbox on.",
].join(" ");

const parameters = Type.Object({
	command: Type.String({ description: "Shell command to execute" }),
	timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (optional, no default timeout)" })),
	escalation: Type.Optional(
		Type.Object(
			{
				reason: Type.String({
					description: "Why the command needs more than the default sandbox. The reviewer reads this.",
				}),
				access: Type.Union([
					Type.Literal("full", { description: "Run with no sandbox" }),
					Type.Object(
						{
							network: Type.Optional(Type.Boolean({ description: "Reach the network" })),
							write: Type.Optional(
								Type.Array(Type.String(), {
									description: ON_MACOS ? "Paths to make writable" : "Existing paths to make writable",
								}),
							),
							read: Type.Optional(
								Type.Array(Type.String(), {
									description: "Hidden paths to make readable. A write path does not open a hidden path inside it.",
								}),
							),
						},
						{ description: "Stay in the sandbox with these additions" },
					),
				]),
			},
			{ description: "Ask to run this command with more access than the default sandbox" },
		),
	),
});

export default function sandboxExtension(pi: ExtensionAPI) {
	const piBash = createBashToolDefinition(process.cwd());
	const underT3Code = launchedByT3Code(process.env, parentFlags(process.argv.slice(2), process.cwd()));
	let engine: Engine | { problem: string } | undefined;
	/** This machine's sandbox, found the first time it is needed. */
	const findOnce = (writable: readonly string[]): Engine | { problem: string } => (engine ??= findEngine(writable));

	// Pi loads its settings once for each time it loads this extension, so they are read once here as well. What
	// was wrong then stays wrong until the next /reload, even after a file is fixed on disk, and a path the
	// settings name keeps the place it led to then, however a command rearranges links afterwards.
	let loaded: Settings | { problem: string } | undefined;
	const load = (ctx: { cwd: string; isProjectTrusted(): boolean }): Settings | { problem: string } => {
		const problem = settingsFileProblem(settingsFiles(ctx));
		if (problem !== undefined) return { problem: `${problem}. Fix the file, then run /reload.` };
		try {
			return readSettings(sandboxSection(pi), placeOf(ctx));
		} catch (error) {
			const wrong = error instanceof Error ? error.message : String(error);
			return {
				problem: `the sandbox settings are wrong: ${wrong}. Fix the sandbox section of ~/.pi/agent/settings.json or the project's .pi/settings.json, then run /reload.`,
			};
		}
	};
	const settingsFor = (ctx: { cwd: string; isProjectTrusted(): boolean }): Settings | { problem: string } =>
		(loaded ??= load(ctx));

	const instructionFiles = new Map<string, TrustedFiles>();
	const instructionFilesOf = (files: readonly string[], ctx: ExtensionContext): TrustedFiles => {
		const key = JSON.stringify(files);
		const known = instructionFiles.get(key);
		if (known !== undefined) return known;
		const read = readTrustedFiles(files, placeOf(ctx), () => userTrustsProject(ctx));
		instructionFiles.set(key, read);
		return read;
	};
	const modelStages = (settings: Settings): ({ id: string } & ModelSettings)[] =>
		settings.stages.flatMap((stage) =>
			stage.type === "model" ? [{ id: stage.id, ...(stage.own as ModelSettings) }] : [],
		);

	// The `enabled` setting and /sandbox move this switch. Every call reads it as the call starts, because Pi can
	// still be holding the tool it was given before a switch.
	let on = true;

	/** The paths opened with /sandbox write, /sandbox read, or an approval kept for the session, and the network as /sandbox network switched it. */
	let session: Session = newSession();
	const keep = (opened: { write: string[]; read: string[] }): void => {
		session = keeping(session, opened);
		pi.appendEntry(GRANT_ENTRY, { write: opened.write, read: opened.read });
	};
	/** Whether sandboxed commands reach the network without asking. */
	const networkOn = (settings: Settings): boolean => session.network ?? settings.network;

	/** Whether the user has been told that the sandbox keeps the host's /proc, on the first command or by /sandbox. */
	let saidHostProc = false;

	const open = (settings: Settings, ctx: ExtensionContext): Sandbox | StartProblem =>
		openSandbox(settings, session, placeOf(ctx), { protected: [CONFIG_DIR_NAME], engine: findOnce });

	/** What a call runs with while the sandbox is on. Throws, for the model to read, when nothing can run. */
	const ready = (ctx: ExtensionContext): Sandbox => {
		const settings = settingsFor(ctx);
		if ("problem" in settings) throw new Error(`Nothing runs, because ${settings.problem}`);
		const sandbox = open(settings, ctx);
		if ("problem" in sandbox) {
			const withoutIt =
				sandbox.problem === "no-engine" ? " The user can run commands without it with /sandbox off." : "";
			throw new Error(`Nothing runs, because ${whyNothingStarts(sandbox)}${withoutIt}`);
		}

		if (sandbox.engine.proc === "inherited" && !saidHostProc) {
			saidHostProc = true;
			tell(ctx, HOST_PROC, "info");
		}
		return sandbox;
	};

	/**
	 * Asks the user a stage's question. A question that approves access to paths also offers to keep them for the
	 * session, and `keep` says that the user took that. With no screen, nobody is asked.
	 */
	const ask = async (
		question: Question,
		request: Request,
		{ ctx, signal }: Call,
	): Promise<{ answer: Answer; keep: boolean }> => {
		if (!ctx.hasUI) return { answer: { unanswered: "nobody" }, keep: false };
		const dismissedBy = signal === undefined ? {} : { signal };
		const title = question.detail === undefined ? question.prompt : `${question.prompt}\n\n${question.detail}`;
		const shown = underT3Code ? fencedForT3Code(title) : title;
		if (question.choices.length === 0) {
			const text = await ctx.ui.input(shown, undefined, dismissedBy);
			return { answer: text === undefined ? { unanswered: "dismissed" } : { text }, keep: false };
		}

		const access = accessAsked(request);
		const namesPaths = typeof access === "object" && access.write.length + access.read.length > 0;
		const choices = question.choices.flatMap((choice) =>
			choice.id === APPROVE && namesPaths ? [choice, APPROVE_AND_KEEP] : [choice],
		);
		const label = await ctx.ui.select(
			shown,
			choices.map((choice) => choice.label),
			dismissedBy,
		);
		if (label === undefined) return { answer: { unanswered: "dismissed" }, keep: false };
		if (label === APPROVE_AND_KEEP.label) return { answer: { choice: APPROVE }, keep: true };

		// T3 Code lets the user type an answer of their own, which is no choice and takes a note as a denial does.
		const choice = choices.find((offered) => offered.label === label)?.id ?? label;
		const offered = question.choices.some((known) => known.id === choice);
		const takesNote = question.note !== undefined && (question.note.with?.includes(choice) ?? true);
		if (offered && !takesNote) return { answer: { choice }, keep: false };
		const text = await ctx.ui.input(question.note?.prompt ?? "Tell the model why (optional)", undefined, dismissedBy);
		return { answer: text === undefined ? { choice } : { choice, text }, keep: false };
	};

	/**
	 * Has the stages decide a request and saves the review. Resolves to the access that was approved, with whether
	 * the user chose to keep its paths for the session, and throws a denial for the model to read.
	 */
	const decide = async (request: Request, sandbox: Sandbox, call: Call): Promise<{ access: Access; kept: boolean }> => {
		const { ctx, signal, progress } = call;
		const what = actionName(request);
		const toDoIt = what === "command" ? "run" : what === "read" ? "read" : "make";
		const stages = stagesFor(sandbox.settings, {
			evidence: () => sessionEvidence(ctx.sessionManager.getBranch(), request.callId),
			trustedFiles: (files) => {
				const read = instructionFilesOf(files, ctx);
				if ("problem" in read) throw new Error(read.problem);
				return read.files;
			},
			connect: (model) => connectModel(ctx, model),
			progress,
			cancelled: signal,
			questionLimits: QUESTION_LIMITS,
		});

		let reviewed = await review(request, stages);
		let kept = false;
		for (let { state } = reviewed; state.is === "waiting"; { state } = reviewed) {
			const { answer, keep: keepPaths } = await ask(state.question, request, call);
			kept = keepPaths;
			reviewed = await resume({ ...reviewed, state }, answer, stages);
		}
		if (signal?.aborted) throw new Error(request.tool === "bash" ? "Command aborted" : "Operation aborted");
		if ("patch" in request && request.access === "sandbox") {
			const { patch: _patch, ...summary } = request;
			pi.appendEntry(DECISION_ENTRY, { ...reviewed, request: summary });
		} else {
			pi.appendEntry(DECISION_ENTRY, reviewed);
		}

		const { state } = reviewed;
		if (state.is === "approved") return { access: state.access, kept };
		if (state.is === "waiting") throw new Error("The review stopped at a question nobody was asked.");

		const denied = { ...reviewed, state };
		const verdict = denyingVerdict(denied);
		if (verdict !== undefined) {
			const wayPast =
				verdict.risk_level === "critical"
					? `Telling the model you approve it does not clear a critical rating. To ${toDoIt} it anyway, turn the sandbox off with /sandbox off.`
					: `To ${toDoIt} it anyway, tell the model you approve it. The retry is reviewed again, and a rule of yours that forbids it still holds.`;
			tell(
				ctx,
				`${state.by} denied a ${what} (risk ${verdict.risk_level}, authorization ${verdict.user_authorization}). ${state.reason}\n${wayPast}`,
				"warning",
			);
		}
		throw new Error(
			denialText(denied, {
				nobodyToAsk: ctx.hasUI ? undefined : "Pi has no screen to ask the user on in this mode",
			}),
		);
	};

	/** The sandbox as it stands now, with what the session has come to hold since `sandbox` was put together. */
	const live = (sandbox: Sandbox): Sandbox => ({ ...sandbox, session });

	const sandboxedBash = defineTool({
		...piBash,
		description: `${piBash.description} ${SANDBOX_DESCRIPTION}`,
		promptGuidelines: [
			...(piBash.promptGuidelines ?? []),
			"Any bash command may be sent without `escalation`: the sandbox blocks only what it must, and the error usually says so. Reading files outside the working directory needs no escalation. An `escalation` is never required before a first try. Sending one up front saves a failed try when the command plainly needs the network or writes outside the working directory, /tmp, and $TMPDIR. Otherwise add it after the sandbox blocked the command.",
		],
		parameters,
		async execute(toolCallId, { command, timeout, escalation }, signal, onUpdate, ctx) {
			const call = { command, ...(timeout === undefined ? {} : { timeout }) };
			if (!on) return bashWithoutSandbox(pi, ctx.cwd).execute(toolCallId, call, signal, onUpdate, ctx);

			const sandbox = ready(ctx);
			const request = bashRequest(sandbox, { callId: toolCallId, command, escalation });
			const decision = await decide(request, sandbox, { ctx, signal, progress: progressOn(onUpdate) });
			if (decision.access === "full") {
				return bashWithoutSandbox(pi, ctx.cwd).execute(toolCallId, call, signal, onUpdate, ctx);
			}
			const keptNow = decision.kept && decision.access !== "sandbox" ? decision.access : undefined;
			if (keptNow !== undefined) keep(keptNow);

			const { shellPath, commandPrefix } = shellOptions(pi);
			const policy = policyFor(live(sandbox), decision.access);
			const sandboxed = createBashToolDefinition(ctx.cwd, {
				...(commandPrefix === undefined ? {} : { commandPrefix }),
				operations: {
					exec: async (prefixedCommand, cwd, options) => {
						const launch = sandbox.engine.launch(inShell(prefixedCommand, shellPath), policy);
						try {
							return await run(launch, {
								cwd,
								env: options.env,
								timeout: options.timeout,
								signal: options.signal,
								onOutput: options.onData,
							});
						} catch (error) {
							// Pi's bash tool tells a timeout and a cancelled call by these two messages.
							if (!(error instanceof RunStopped)) throw error;
							throw new Error(error.why === "timeout" ? `timeout:${options.timeout}` : "aborted", { cause: error });
						} finally {
							launch.cleanUp();
						}
					},
				},
			});
			const result = await sandboxed.execute(toolCallId, call, signal, onUpdate, ctx);

			// The switch may have gone off while the command ran, and then there is no escalation to send.
			const hint = result.isError && on ? blockHint(textOf(result.content), policy) : undefined;
			const notes: string[] = [];
			if (keptNow !== undefined) {
				notes.push(
					`The user keeps these paths open for the rest of this session, so later commands need no escalation for them:${listed(
						[...keptNow.write.map((path) => `write ${path}`), ...keptNow.read.map((path) => `read ${path}`)],
					)}`,
				);
			}
			if (hint !== undefined) notes.push(hint);
			return { ...result, content: [...result.content, ...notes.map((text) => ({ type: "text" as const, text }))] };
		},
	});

	pi.registerTool(sandboxedBash);

	const registerFileTools = fileTools(pi, {
		on: () => on,
		ready,
		policyFor: (sandbox, access) => policyFor(live(sandbox), access),
		approve: async (request, sandbox, call) => {
			const { access, kept } = await decide(request, sandbox, call);
			// A file that became a folder during the review would open everything in it, so it is not kept.
			const folder = (path: string) => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
			if (kept && typeof access !== "string" && !access.write.some(folder)) keep(access);
			return access;
		},
	});
	registerFileTools(true);

	// While the sandbox is off, the model is shown Pi's own tool: no `escalation`, and nothing about a sandbox.
	// Both tools run a call the same way, by the switch.
	const plainBash = defineTool({
		...piBash,
		execute: (toolCallId, params, signal, onUpdate, ctx) =>
			sandboxedBash.execute(toolCallId, params, signal, onUpdate, ctx),
	});

	const showStatus = (ctx: ExtensionContext): void => {
		const settings = settingsFor(ctx);
		const network = !("problem" in settings) && networkOn(settings);
		ctx.ui.setStatus("sandbox", on ? (network ? "sandbox network on" : undefined) : "sandbox off");
	};

	const switchTo = (next: boolean, ctx: ExtensionContext): void => {
		on = next;
		pi.registerTool(on ? sandboxedBash : plainBash);
		registerFileTools(on);
		showStatus(ctx);
	};

	// A host can start one loaded copy of the extension more than once. Only the first start reads the setting,
	// so a later one keeps what the user switched to.
	let started = false;
	pi.on("session_start", (_event, ctx) => {
		const offBySetting = !started && !sandboxEnabled(sandboxSection(pi));
		switchTo(started ? on : !offBySetting, ctx);
		started = true;

		// Asked for here even with no screen to show a problem on, so that the settings files are looked at now.
		const settings = settingsFor(ctx);
		instructionFiles.clear();
		const notes: string[] = [];
		for (const stage of "problem" in settings ? [] : modelStages(settings)) {
			const read = instructionFilesOf(stage.files, ctx);
			const failsBecause = (problem: string): void =>
				tell(ctx, `The ${stage.id} stage will fail every review, because ${problem}.`, "warning");
			const unusableModel = modelProblem(ctx, stage.model);
			if (unusableModel !== undefined) failsBecause(unusableModel);
			if ("problem" in read) {
				failsBecause(read.problem);
				continue;
			}
			if (read.untrusted.length > 0) {
				notes.push(
					`The ${stage.id} stage reviews without these instruction files, because you have not trusted this project:${listed(read.untrusted)}\nTrust the project with /trust, and it reads them from the next /reload or session on.`,
				);
			}
			const misnamed = read.missing.filter((path) => path !== DEFAULT_INSTRUCTION_FILE);
			if (misnamed.length > 0) {
				notes.push(
					`The ${stage.id} stage reviews without these instruction files, because nothing has their name, so check their spelling:${listed(misnamed)}`,
				);
			}
		}
		if (!ctx.hasUI) {
			if (notes.length > 0) console.error(notes.join("\n"));
			return;
		}
		if ("problem" in settings && on) {
			ctx.ui.notify(`Nothing runs, because ${settings.problem}`, "error");
		} else if ("problem" in settings) {
			ctx.ui.notify(`The sandbox is off. Switched on, it would run nothing, because ${settings.problem}`, "warning");
		} else if (offBySetting) {
			ctx.ui.notify(
				'The sandbox is off, because the settings say "enabled": false. bash commands and the file tools run with your full access, and nothing is reviewed. /sandbox on switches it on for this session.',
				"warning",
			);
		}
		if ("problem" in settings) return;
		if (notes.length > 0) ctx.ui.notify(notes.join("\n"), "info");
	});

	pi.on("input", (event, ctx) => {
		if (event.source === "extension") return;
		const settings = settingsFor(ctx);
		if (!("problem" in settings) && modelStages(settings).length > 0) {
			pi.appendEntry(PROMPT_ENTRY, promptMark(event.text));
		}
	});

	/**
	 * What a call would run with now, or why none can run, while the sandbox is on and the settings are right. Found
	 * here when no command has run yet, so that /sandbox already says what a command will meet.
	 */
	const sandboxNow = (ctx: ExtensionContext): Sandbox | StartProblem | undefined => {
		const settings = on ? settingsFor(ctx) : undefined;
		return settings === undefined || "problem" in settings ? undefined : open(settings, ctx);
	};

	/**
	 * Says whether the sandbox is on, and when it is on with nothing able to run, says that too. `rules` follows
	 * the reason a sandbox that the settings allow cannot run.
	 */
	const report = (ctx: ExtensionContext, whenFine: string, rules = ""): void => {
		const settings = on ? settingsFor(ctx) : undefined;
		const now = sandboxNow(ctx);
		if (settings !== undefined && "problem" in settings) {
			ctx.ui.notify(`The sandbox is on. Nothing runs, because ${settings.problem}`, "error");
		} else if (now !== undefined && "problem" in now) {
			ctx.ui.notify(`The sandbox is on. Nothing runs, because ${whyNothingStarts(now)}${rules}`, "error");
		} else {
			ctx.ui.notify(whenFine, "info");
		}
	};

	/** The network where it differs from the default, as text that follows the state of the switch. */
	const networkNote = (ctx: ExtensionContext): string => {
		if (session.network !== null) return ` The network is ${session.network ? "on" : "off"} for this session.`;
		const settings = settingsFor(ctx);
		return !("problem" in settings) && settings.network ? " The network is on, as the settings say." : "";
	};

	/** What a sandboxed command has beyond the defaults while the sandbox is on: the network and what the session added. */
	const beyondDefaults = (ctx: ExtensionContext): string =>
		[
			networkNote(ctx),
			...(session.kept.write.length > 0 ? [`\nThis session can also write:${listed(session.kept.write)}`] : []),
			...(session.kept.read.length > 0 ? [`\nThis session can also read:${listed(session.kept.read)}`] : []),
		].join("");

	/** Every path rule, one to a line: the settings' entries as they were written, then what the session opened. */
	const pathRules = (ctx: ExtensionContext): string => {
		const settings = settingsFor(ctx);
		if ("problem" in settings) return "";
		const absent = (path: string): string =>
			existsSync(path) ? "" : ON_MACOS ? "missing" : "missing, in force once it exists";
		const row = (mode: string, from: string, path: string, note: string): string =>
			`${mode.padEnd(5)}  ${from.padEnd(8)}  ${path}${note === "" ? "" : `  (${note})`}`;
		return `\nPaths:${listed([
			...settings.entries.map(({ spelling, mode, builtIn, target }) =>
				row(mode, builtIn ? "built in" : "settings", spelling, "unset" in target ? "not set" : absent(target.path)),
			),
			...session.kept.write.map((path) => row("write", "session", path, absent(path))),
			...session.kept.read.map((path) => row("read", "session", path, absent(path))),
		])}`;
	};

	const state = (ctx: ExtensionContext): string => {
		const held = `${networkNote(ctx)}${pathRules(ctx)}`;
		const now = sandboxNow(ctx);
		const hostProc =
			now !== undefined && ("problem" in now ? now.problem === "opens-host-proc" : now.engine.proc === "inherited");
		if (hostProc) saidHostProc = true;
		if (on) return `The sandbox is on. /sandbox off switches it.${hostProc ? ` ${HOST_PROC}` : ""}${held}`;
		return `The sandbox is off. /sandbox on switches it.${held === "" ? "" : ` This holds once it is on again.${held}`}`;
	};

	const whileOff = (): string => (on ? "" : " The sandbox is off now, so this counts once it is on again.");

	const openPath = (mode: "write" | "read", asked: string, ctx: ExtensionContext): void => {
		if (asked === "") {
			const example = mode === "write" ? "~/.cache/pip" : "~/.ssh/known_hosts";
			ctx.ui.notify(`/sandbox ${mode} takes a path, as in /sandbox ${mode} ${example}.`, "warning");
			return;
		}
		const settings = settingsFor(ctx);
		if ("problem" in settings) {
			ctx.ui.notify(`Nothing changed, because ${settings.problem}`, "error");
			return;
		}

		const where = placeOf(ctx);
		const path = absolutePath(asked, where);
		const now = open(settings, ctx);
		const sandbox = "problem" in now && now.problem === "no-engine" ? undefined : now.engine;
		const problem = mode === "write" ? whyNotWritable(path, now.bySettings.readOnly, sandbox) : undefined;
		const reach = modeAt(now.bySettings.paths, path);
		const exists = existsSync(path);
		if (problem === "protected") {
			ctx.ui.notify(
				`${path} stays read-only in the sandbox whatever is opened. Only a command run with no sandbox can write there.`,
				"warning",
			);
		} else if (problem === "missing") {
			ctx.ui.notify(
				`${path} does not exist, and the sandbox can open only paths that do, so nothing was opened.`,
				"warning",
			);
		} else if (problem === "host /proc") {
			ctx.ui.notify(
				`${path} cannot be opened for writing where the sandbox keeps the host's /proc, because that would make /proc writable. Only a command run with no sandbox can write there.`,
				"warning",
			);
		} else if (mode === "read" && !exists) {
			ctx.ui.notify(`${path} does not exist, so nothing was opened.`, "warning");
		} else if (reach === "write" || reach === mode) {
			ctx.ui.notify(
				`Sandboxed commands and the file tools can already ${mode} ${path}.${exists ? "" : " It does not exist yet."}`,
				"info",
			);
		} else {
			keep({ write: [], read: [], [mode]: [path] });
			const holdsHome = mode === "write" && isInside(where.home, path);
			ctx.ui.notify(
				`Sandboxed commands and the file tools can ${mode} ${path} for the rest of this session.${
					holdsHome
						? " That takes in your home folder, with the files that run when a shell starts. A restart, /reload, /new, or /resume returns the session to what the settings say."
						: ""
				}${exists ? "" : " It does not exist yet, so a command can create it."}${whileOff()}`,
				holdsHome ? "warning" : "info",
			);
		}
	};

	const switchNetwork = (word: string, ctx: ExtensionContext): void => {
		const settings = settingsFor(ctx);
		if ("problem" in settings) {
			ctx.ui.notify(`Nothing changed, because ${settings.problem}`, "error");
			return;
		}

		const network = networkOn(settings) ? "on" : "off";
		if (word === "") {
			ctx.ui.notify(
				`The network is ${network} for sandboxed commands. /sandbox network ${networkOn(settings) ? "off" : "on"} switches it for this session.${
					on ? "" : " The sandbox is off now, so bash commands reach the network whatever this says."
				}`,
				"info",
			);
		} else if (word !== "on" && word !== "off") {
			ctx.ui.notify(`/sandbox network takes on or off, and the network is ${network} now.`, "warning");
		} else if (word === network) {
			ctx.ui.notify(`The network is already ${word} for sandboxed commands.`, "info");
		} else {
			const network = word === "on";
			session = { ...session, network };
			pi.appendEntry(NETWORK_ENTRY, { on: network });
			showStatus(ctx);
			if (network) {
				ctx.ui.notify(
					`The network is on for this session. Every sandboxed command can reach it, and nothing asks first. /sandbox network off switches it back, and a restart, /reload, /new, or /resume returns it to what the settings say.${whileOff()}`,
					"warning",
				);
			} else {
				ctx.ui.notify(
					`The network is off by default for this session.${on ? " A command can still reach it through an approval rule or an approved escalation." : whileOff()}`,
					"info",
				);
			}
		}
	};

	pi.registerCommand("sandbox", {
		description: "Switch the sandbox for bash and the file tools, or open a path or the network, for this session",
		getArgumentCompletions: (prefix) => {
			// A command typed in full, with or without a space after it, is offered nothing more, or Enter would
			// take an offer where it should send the command, and `/sandbox network` would become one that
			// switches the network.
			if (COMMAND_WORDS.includes(prefix.trimEnd())) return null;
			const words = COMMAND_WORDS.filter((word) => word.startsWith(prefix));
			const takesPath = (word: string): boolean => word === "write" || word === "read";
			return words.length > 0
				? words.map((word) => ({ value: takesPath(word) ? `${word} ` : word, label: word }))
				: null;
		},
		handler: async (args, ctx) => {
			const [, typed = "", rest = ""] = /^(\S*)\s*(.*)$/s.exec(args.trim()) ?? [];
			const word = typed.toLowerCase();
			if (word === "") {
				report(ctx, state(ctx), pathRules(ctx));
			} else if (word === "write" || word === "read") {
				openPath(word, unquoted(rest), ctx);
			} else if (word === "network") {
				switchNetwork(rest.toLowerCase(), ctx);
			} else if ((word !== "on" && word !== "off") || rest !== "") {
				ctx.ui.notify(
					`/sandbox takes nothing, on, off, write <path>, read <path>, network, or network on|off, and the sandbox is ${on ? "on" : "off"} now.`,
					"warning",
				);
			} else if (word === (on ? "on" : "off")) {
				report(ctx, `The sandbox is already ${word}.`);
			} else {
				switchTo(word === "on", ctx);
				pi.appendEntry(SWITCH_ENTRY, { on });
				if (on) report(ctx, `The sandbox is on.${beyondDefaults(ctx)}`);
				else {
					ctx.ui.notify(
						"The sandbox is off. bash commands and the file tools run with your full access, and nothing is reviewed. /sandbox on switches it back on, and a restart, /reload, /new, or /resume returns it to what the settings say.",
						"warning",
					);
				}
			}
		},
	});
}

/** Paths one to a line, since a path can hold a space or a comma itself. */
function listed(paths: readonly string[]): string {
	return paths.map((path) => `\n  ${path}`).join("");
}

/** The path as it was typed, without the pair of quotes people put around one that holds a space. */
function unquoted(text: string): string {
	return /^(["'])(.*)\1$/s.exec(text)?.[2] ?? text;
}

function placeOf(ctx: { cwd: string }): Place {
	return { cwd: ctx.cwd, home: homedir() };
}

/** Pi's own bash tool for this folder, as Pi builds it from the user's settings. */
function bashWithoutSandbox(pi: ExtensionAPI, cwd: string) {
	return createBashToolDefinition(cwd, shellOptions(pi));
}

/** The user's shell and command prefix, as Pi's bash tool takes them. Like Pi, a leading `~` in the shell's path is expanded. */
function shellOptions(pi: ExtensionAPI): { shellPath?: string; commandPrefix?: string } {
	const { shellPath, shellCommandPrefix } = pi.getSettings();
	const fromHome = shellPath === "~" || shellPath?.startsWith("~/");
	return {
		...(shellCommandPrefix === undefined ? {} : { commandPrefix: shellCommandPrefix }),
		...(shellPath === undefined ? {} : { shellPath: fromHome ? join(homedir(), shellPath.slice(1)) : shellPath }),
	};
}

/** Why no command can run, in words for the user. Only the user can change either. */
function whyNothingStarts(problem: StartProblem): string {
	if (problem.problem === "no-engine") return `the sandbox cannot start. ${problem.why}`;
	return `the settings open ${problem.path} for writing, and that would make /proc writable where the sandbox keeps the host's /proc. Only the user can settle this, by changing that entry of sandbox.paths and running /reload, or by running commands without the sandbox with /sandbox off.`;
}

/** The `sandbox` section of Pi's merged settings, as it was written. */
function sandboxSection(pi: ExtensionAPI): unknown {
	return (pi.getSettings() as Record<string, unknown>).sandbox;
}

/** What the user is told when the sandbox keeps the host's /proc. */
export const HOST_PROC =
	"The kernel here refuses the sandbox a /proc of its own, so sandboxed commands see the host's /proc, read-only, and can list every process it shows. They still cannot signal those processes, and no path that takes in /proc can be made writable.";

/** Says something to the user: on the screen when Pi has one, and otherwise on the error stream, as in print mode. */
function tell(ctx: ExtensionContext, message: string, level: "info" | "warning"): void {
	if (ctx.hasUI) ctx.ui.notify(message, level);
	else console.error(message);
}

/**
 * Whether the user decided to trust this project: Pi saved their yes for it, or they started Pi in it with
 * --approve. Pi's own answer is not enough. It is also yes for a folder that holds nothing needing the
 * decision, such as a fresh clone with only an AGENTS.md, and for a subagent child, which runs in this process
 * with its parent's answer and may be in another folder altogether.
 */
function userTrustsProject(ctx: { cwd: string; isProjectTrusted(): boolean }): boolean {
	if (!ctx.isProjectTrusted()) return false;
	const where = placeOf(ctx);
	const approvedAtStart =
		parseArgs(process.argv.slice(2)).projectTrustOverride === true &&
		isInside(absolutePath(".", where), absolutePath(process.cwd(), where));
	return approvedAtStart || new ProjectTrustStore(getAgentDir()).get(ctx.cwd) === true;
}

/** The settings files Pi loads here. It leaves out the project's file until the user trusts the project. */
function settingsFiles(ctx: { cwd: string; isProjectTrusted(): boolean }): string[] {
	const global = join(getAgentDir(), "settings.json");
	return ctx.isProjectTrusted() ? [global, join(ctx.cwd, CONFIG_DIR_NAME, "settings.json")] : [global];
}

function textOf(content: readonly { type: string; text?: string }[]): string {
	return content.map((part) => part.text ?? "").join("\n");
}
