import { existsSync, lstatSync, statSync } from "node:fs";
import { dirname } from "node:path";
import {
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	defineTool,
	detectSupportedImageMimeTypeFromFile,
	type EditOperations,
	type ExtensionAPI,
	type ExtensionContext,
	type ReadOperations,
	type WriteOperations,
} from "@earendil-works/pi-coding-agent";
import { changeRequest, type Sandbox } from "../../src/index.ts";
import {
	type Access,
	absolutePath,
	type FileOperation,
	helperProgram,
	type Launch,
	modeAt,
	type Policy,
	runHelper,
	type SpecificAccess,
	streamHelper,
	unsandboxed,
} from "../../src/engine/index.ts";
import { editPatch, type Request, writePatch } from "../../src/pipeline/index.ts";

/** The parts of one tool call a review needs. */
export interface Call {
	ctx: ExtensionContext;
	signal: AbortSignal | undefined;
	/** Tells the user what the call is waiting for. */
	progress: (message: string) => void;
}

/** What the file tools need from the extension that holds the sandbox's switch, settings, and session. */
export interface FileToolHost {
	on(): boolean;
	/** Throws, for the model to read, when nothing can run. */
	ready(ctx: ExtensionContext): Sandbox;
	/** Has the stages decide a change, keeps what the user chose to keep, and throws their denial. */
	approve(request: Request, sandbox: Sandbox, call: Call): Promise<Access>;
	/** The policy a call runs under: `access` on top of what the session keeps open. */
	policyFor(sandbox: Sandbox, access: "sandbox" | SpecificAccess): Policy;
}

const READ_GUIDELINE =
	"read opens files inside the sandbox, so it cannot open a path the user's sandbox settings hide. Reading any other file needs nothing.";

const CHANGE_GUIDELINE = (tool: string): string =>
	`${tool} changes files inside the sandbox. A change outside the working directory, the repository's git folder, /tmp, and $TMPDIR is reviewed first, sometimes by the user. The review starts by itself, so send the call as usual. A path the user's sandbox settings hide cannot be changed.`;

/**
 * Registers `read`, `write`, and `edit` in place of Pi's own: Pi's tools with their file operations run by a helper
 * inside the sandbox. The returned function registers them for the sandbox being on or off. While it is off the
 * model is shown Pi's own tools, and both kinds run a call by the switch.
 */
export function fileTools(pi: ExtensionAPI, host: FileToolHost): (on: boolean) => void {
	const piRead = { ...createReadToolDefinition(process.cwd()), defaultActive: false };
	const piWrite = { ...createWriteToolDefinition(process.cwd()), defaultActive: false };
	const piEdit = { ...createEditToolDefinition(process.cwd()), defaultActive: false };

	const read = defineTool({
		...piRead,
		promptGuidelines: [...(piRead.promptGuidelines ?? []), READ_GUIDELINE],
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const own = createReadToolDefinition(ctx.cwd, {
				autoResizeImages: pi.getSettings().images?.autoResize ?? true,
				...(host.on() ? { operations: readOperations(host, ctx, signal) } : {}),
			});
			return own.execute(toolCallId, params, signal, onUpdate, ctx);
		},
	});

	const write = defineTool({
		...piWrite,
		promptGuidelines: [...(piWrite.promptGuidelines ?? []), CHANGE_GUIDELINE("write")],
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const operations = host.on()
				? changeOperations(host, "write", toolCallId, { ctx, signal, progress: progressOn(onUpdate) }, (file) =>
						writePatch(file, params.content, existsSync(file)),
					)
				: undefined;
			return createWriteToolDefinition(ctx.cwd, operations && { operations }).execute(
				toolCallId,
				params,
				signal,
				onUpdate,
				ctx,
			);
		},
	});

	const edit = defineTool({
		...piEdit,
		promptGuidelines: [...(piEdit.promptGuidelines ?? []), CHANGE_GUIDELINE("edit")],
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const operations = host.on()
				? changeOperations(host, "edit", toolCallId, { ctx, signal, progress: progressOn(onUpdate) }, (file) =>
						editPatch(file, params.edits),
					)
				: undefined;
			return createEditToolDefinition(ctx.cwd, operations && { operations }).execute(
				toolCallId,
				params,
				signal,
				onUpdate,
				ctx,
			);
		},
	});

	const plainRead = defineTool({ ...piRead, execute: (...call) => read.execute(...call) });
	const plainWrite = defineTool({ ...piWrite, execute: (...call) => write.execute(...call) });
	const plainEdit = defineTool({ ...piEdit, execute: (...call) => edit.execute(...call) });

	return (on) => {
		pi.registerTool(on ? read : plainRead);
		pi.registerTool(on ? write : plainWrite);
		pi.registerTool(on ? edit : plainEdit);
	};
}

/** Shows the user `message` as the call's progress. */
export function progressOn<Details>(
	onUpdate:
		| ((partial: { content: { type: "text"; text: string }[]; details: Details | undefined }) => void)
		| undefined,
): Call["progress"] {
	return (message) => onUpdate?.({ content: [{ type: "text", text: message }], details: undefined });
}

/**
 * Throws, for the model to read, when the settings hide `path` as spelled or as resolved. The message is the same
 * whether or not the path exists, so it tells nothing of what a hidden folder holds.
 */
function refuseHidden(path: string, tool: "read" | "write" | "edit", { where, bySettings }: Sandbox): void {
	for (const place of [path, absolutePath(path, where)]) {
		if (modeAt(bySettings.paths, place) !== "deny") continue;
		const [verb, mode, missing] =
			tool === "read"
				? ["open", "read", ""]
				: tool === "edit"
					? ["change", "write", ""]
					: ["change", "write", ", or with a folder above it that exists when the file is still to be made"];
		throw new Error(
			`${place} is hidden by the user's sandbox settings, so ${tool} cannot ${verb} it. Only the user can open it to ${tool}, by typing /sandbox ${mode} with the path${missing}.`,
		);
	}
}

/**
 * The read tool's file operations, each run by a helper in the sandbox a command gets with no escalation. Pi tells
 * an image by its first bytes outside the sandbox, after the sandbox let the file be opened.
 */
function readOperations(host: FileToolHost, ctx: ExtensionContext, signal: AbortSignal | undefined): ReadOperations {
	const ready = host.ready(ctx);
	const launch = (operation: FileOperation, path: string) => {
		refuseHidden(path, "read", ready);
		return ready.engine.launch(helperProgram(operation, path), host.policyFor(ready, "sandbox"));
	};

	return {
		access: async (path) => {
			await runHelper(launch("access-read", path), undefined, signal);
		},
		readFile: (path) => runHelper(launch("read", path), undefined, signal),
		detectImageMimeType: detectSupportedImageMimeTypeFromFile,
		createReadStream: (path, options) => streamHelper(launch("read", path), options.signal),
	};
}

/**
 * The file operations of one write or edit call. The first one finds the call's file by following the path in the
 * sandbox a command gets with no escalation, and every later one is done to that file. Only the write may need more
 * than that sandbox. It is reviewed when it does, after Pi matched an edit, so nobody is asked about one that cannot
 * be made. An approved edit reads the file again and is refused if it changed during the review.
 */
function changeOperations(
	host: FileToolHost,
	tool: "write" | "edit",
	toolCallId: string,
	call: Call,
	patch: (file: string) => string,
): WriteOperations & EditOperations {
	const ready = host.ready(call.ctx);
	const inSandbox = (operation: FileOperation, file: string, policy: Policy, input?: Buffer): Promise<Buffer> =>
		runHelper(ready.engine.launch(helperProgram(operation, file), policy), input, call.signal);
	const unescalated = () => host.policyFor(ready, "sandbox");

	let found: Promise<string> | undefined;
	const fileAt = (path: string): Promise<string> =>
		(found ??= (async () => {
			refuseHidden(path, tool, ready);
			const file = (await inSandbox("resolve", path, unescalated())).toString("utf8");
			refuseHidden(file, tool, ready);
			if (statSync(file, { throwIfNoEntry: false })?.isDirectory()) {
				throw new Error(`${file} is a folder, and ${tool} changes files only.`);
			}
			const link = linkOnTheWay(file);
			if (link !== undefined) {
				throw new Error(
					`${link} is a link that leads nowhere the sandbox can follow, so ${tool} cannot write through it. Write to the path it should lead to.`,
				);
			}
			return file;
		})());

	/** How the file may be written, with the review that takes when the sandbox does not give it. */
	const launchToWrite = async (file: string, read: Buffer | undefined): Promise<Launch> => {
		const program = helperProgram("write", file);
		const opened = (): string => (existsSync(file) ? file : openedToCreate(file));
		const request = changeRequest(ready, {
			callId: toolCallId,
			tool,
			file,
			opened: opened(),
			patch: () => patch(file),
		});
		if (request === null) {
			return ready.engine.launch(program, host.policyFor(ready, withWrite("sandbox", opened())));
		}
		const access = await host.approve(request, ready, call);
		if (read !== undefined && !(await inSandbox("read", file, unescalated())).equals(read)) {
			throw new Error(
				`${file} changed while this edit was reviewed, so nothing was written. Read it and send the edit again.`,
			);
		}
		if (access === "full") return unsandboxed(program);
		return ready.engine.launch(program, host.policyFor(ready, withWrite(access, opened())));
	};

	let read: Buffer | undefined;
	return {
		access: async (path) => {
			await inSandbox("access-read", await fileAt(path), unescalated());
		},
		readFile: async (path) => {
			read = await inSandbox("read", await fileAt(path), unescalated());
			return read;
		},
		// Pi makes the file's folder before it names the file. The helper makes it with the file instead.
		mkdir: async () => {},
		writeFile: async (path, content) => {
			const file = await fileAt(path);
			await runHelper(await launchToWrite(file, read), Buffer.from(content, "utf-8"), call.signal);
		},
	};
}

function withWrite(access: "sandbox" | SpecificAccess, path: string): SpecificAccess {
	if (access === "sandbox") return { network: false, write: [path], read: [] };
	return { ...access, write: [...access.write, path] };
}

/**
 * What a sandbox must open for writing so that a missing file can be made. Seatbelt can name the first missing path
 * on the way. Bubblewrap opens only what exists, so it gets the folder above that path.
 */
function openedToCreate(target: string): string {
	let missing = target;
	while (!existsSync(dirname(missing))) missing = dirname(missing);
	return process.platform === "darwin" ? missing : dirname(missing);
}

/** `path` or the nearest folder above it that is a link, if any is. */
function linkOnTheWay(path: string): string | undefined {
	for (let at = path; ; at = dirname(at)) {
		if (lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink() === true) return at;
		if (dirname(at) === at) return undefined;
	}
}
