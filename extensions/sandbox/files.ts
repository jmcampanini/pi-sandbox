import { existsSync, lstatSync, statSync } from "node:fs";
import { dirname } from "node:path";
import {
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	defineTool,
	detectSupportedImageMimeTypeFromFile,
	generateUnifiedPatch,
	type EditOperations,
	type ExtensionAPI,
	type ExtensionContext,
	type ReadOperations,
	type WriteOperations,
} from "@earendil-works/pi-coding-agent";
import { execute, write, writeAccess, type Approved, type ReviewOf, type ReviewRequest } from "../../src/index.ts";
import { absolutePath, lockedMode, modeAt, sandboxFiles } from "../../src/engine/index.ts";
import { failure } from "../../src/engine/helper.ts";
import { writePatch } from "../../src/pipeline/index.ts";
import type { Sandbox } from "./session.ts";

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
	/** Reviews one file call, keeps approved paths for the session when asked, and throws on denial. */
	approve(request: ReviewRequest, sandbox: Sandbox, call: Call): Promise<ReviewOf<Approved>>;
}

const READ_GUIDELINE =
	"read opens files inside the sandbox. Hidden paths are refused. The configured stages review each read automatically.";

const CHANGE_GUIDELINE = (tool: string): string =>
	`${tool} changes files inside the sandbox. Each change is reviewed first, sometimes by the user. The review starts by itself, so send the call as usual. A path the user's sandbox settings hide cannot be changed.`;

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
				...(host.on()
					? { operations: readOperations(host, toolCallId, { ctx, signal, progress: progressOn(onUpdate) }) }
					: {}),
			});
			return own.execute(toolCallId, params, signal, onUpdate, ctx);
		},
	});

	const write = defineTool({
		...piWrite,
		promptGuidelines: [...(piWrite.promptGuidelines ?? []), CHANGE_GUIDELINE("write")],
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const operations = host.on()
				? changeOperations(host, "write", toolCallId, { ctx, signal, progress: progressOn(onUpdate) })
				: undefined;
			const own = createWriteToolDefinition(ctx.cwd, operations && { operations });
			return own.execute(toolCallId, params, signal, onUpdate, ctx);
		},
	});

	const edit = defineTool({
		...piEdit,
		/** Pi's eager preview reads the file directly. Let the sandboxed result supply the diff. */
		renderCall(args, theme, context) {
			return piEdit.renderCall!(args, theme, { ...context, argsComplete: false });
		},
		promptGuidelines: [...(piEdit.promptGuidelines ?? []), CHANGE_GUIDELINE("edit")],
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const operations = host.on()
				? changeOperations(host, "edit", toolCallId, { ctx, signal, progress: progressOn(onUpdate) })
				: undefined;
			const own = createEditToolDefinition(ctx.cwd, operations && { operations });
			return own.execute(toolCallId, params, signal, onUpdate, ctx);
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
function visibleTarget(path: string, tool: "read" | "write" | "edit", { where, policy }: Sandbox): string {
	const target = absolutePath(path, where);
	for (const place of [path, target]) {
		if (modeAt(policy.paths, place) !== "deny") continue;
		if (lockedMode(policy.paths, place) === "deny")
			throw new Error(`${place} is locked and hidden by the sandbox settings.`);
		const verb = tool === "read" ? "open" : "change";
		const mode = tool === "read" ? "read" : "write";
		const missing = tool === "write" ? ", or with a folder above it that exists when the file is still to be made" : "";
		throw new Error(
			`${place} is hidden by the user's sandbox settings, so ${tool} cannot ${verb} it. Only the user can open it to ${tool}, by typing /sandbox ${mode} with the path${missing}.`,
		);
	}
	return target;
}

/**
 * The read tool's file operations, each run by a helper in the sandbox a command gets with no escalation. Pi tells
 * an image by its first bytes outside the sandbox, after the sandbox let the file be opened.
 */
function readOperations(host: FileToolHost, callId: string, call: Call): ReadOperations {
	const ready = host.ready(call.ctx);
	let approvedTarget: string | undefined;
	const checkedPath = (path: string) => {
		const target = visibleTarget(path, "read", host.ready(call.ctx));
		if (target !== approvedTarget) throw new Error("The file changed location during review. Send the read again.");
		return path.startsWith("/proc/") ? path : target;
	};
	const files = () => sandboxFiles(host.ready(call.ctx));

	return {
		access: async (path) => {
			const target = visibleTarget(path, "read", ready);
			const reviewedPath = path.startsWith("/proc/") ? path : target;
			if (!path.startsWith("/proc/") && (target !== path || !existsSync(path))) {
				const resolved = await files().inspect("resolve", path, call.signal);
				if (resolved.toString("utf8") !== reviewedPath)
					throw new Error("This file points to a different location inside the sandbox.");
			}
			await host.approve({ id: callId, action: { kind: "read", path: reviewedPath }, access: "sandbox" }, ready, call);
			approvedTarget = target;
			await files().inspect("access-read", checkedPath(path), call.signal);
		},
		readFile: (path) => files().inspect("read", checkedPath(path), call.signal),
		detectImageMimeType: (path) => detectSupportedImageMimeTypeFromFile(checkedPath(path)),
		createReadStream: (path, options) => files().stream(checkedPath(path), options.signal),
	};
}

/**
 * The file operations of one write or edit call. The first one finds the call's file by following the path in the
 * sandbox a command gets with no escalation, and every later one is done to that file. Review starts after Pi
 * matches an edit. An approved edit reads the file again and is refused if it changed during the review.
 */
function changeOperations(
	host: FileToolHost,
	tool: "write" | "edit",
	toolCallId: string,
	call: Call,
): WriteOperations & EditOperations {
	const ready = host.ready(call.ctx);
	const inSandbox = (operation: "resolve" | "access-read" | "read", file: string): Promise<Buffer> => {
		return sandboxFiles(host.ready(call.ctx)).inspect(operation, file, call.signal);
	};

	const resolveFile = async (path: string): Promise<string> => {
		visibleTarget(path, tool, ready);
		const file = (await inSandbox("resolve", path)).toString("utf8");
		visibleTarget(file, tool, ready);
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
	};

	let found: Promise<string> | undefined;
	const fileAt = (path: string): Promise<string> => (found ??= resolveFile(path));

	const writeFile = async (file: string, content: string) => {
		const exclusive = read === undefined && !existsSync(file);
		const diff =
			read === undefined
				? writePatch(file, content, !exclusive)
				: generateUnifiedPatch(file, read.toString("utf8"), content, 0);
		const approval = await host.approve(
			{
				id: toolCallId,
				access: writeAccess(ready.policy, file, ready.engine),
				action: { kind: "write", path: file, diff },
			},
			ready,
			call,
		);
		if (read !== undefined && !(await inSandbox("read", file)).equals(read)) {
			throw new Error(
				`${file} changed while this edit was reviewed, so nothing was written. Read it and send the edit again.`,
			);
		}
		const live = host.ready(call.ctx);
		const { exitCode, output } = await execute(live.policy, approval, write(file, content, { exclusive }), {
			engine: live.engine,
			where: live.where,
			signal: call.signal,
		});
		if (exitCode !== 0) throw failure(output.toString("utf8"));
	};
	let read: Buffer | undefined;
	return {
		access: async (path) => {
			await inSandbox("access-read", await fileAt(path));
		},
		readFile: async (path) => {
			read = await inSandbox("read", await fileAt(path));
			return read;
		},
		mkdir: async () => {},
		writeFile: async (path, content) => {
			const file = await fileAt(path);
			await writeFile(file, content);
		},
	};
}

/** `path` or the nearest folder above it that is a link, if any is. */
function linkOnTheWay(path: string): string | undefined {
	for (let at = path; ; at = dirname(at)) {
		if (lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink() === true) return at;
		if (dirname(at) === at) return undefined;
	}
}
