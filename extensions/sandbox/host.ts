import { createHash } from "node:crypto";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Ask, EvidenceEntry, ModelRef } from "../../src/model-reviewer/index.ts";

/** Custom session entry that marks one prompt as typed by the user or sent over RPC, by the hash of its text. */
export const PROMPT_ENTRY = "sandbox-user-prompt";

export function promptMark(text: string): { sha256: string } {
	return { sha256: createHash("sha256").update(text).digest("hex") };
}

/**
 * The text as one fenced block. T3 Code shows a question through a Markdown renderer, which formats emphasis,
 * links, and paths under the home folder, and it shows a fenced block as written. The fence outgrows any run of
 * backticks in the text, so nothing in it can close the block early.
 */
export function fencedForT3Code(text: string): string {
	const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
	const fence = "`".repeat(Math.max(3, longestRun + 1));
	return `${fence}text\n${text}\n${fence}`;
}

/**
 * What a reviewer may read of a session branch: the user's messages, the tool calls, and the tool results.
 * A mark vouches for one user message, the next one after it with exactly its text. A message with no mark
 * of its own is unverified: one an extension sent, one Pi expanded from a skill or a template, and a second
 * message that repeats what the user typed once. The call under review is left out, because the reviewer is
 * shown it apart.
 */
export function sessionEvidence(branch: readonly SessionEntry[], underReview: string): EvidenceEntry[] {
	const unused = new Map<unknown, number>();
	const evidence: EvidenceEntry[] = [];

	for (const entry of branch) {
		if (entry.type === "custom" && entry.customType === PROMPT_ENTRY) {
			const { sha256 } = entry.data as { sha256?: unknown };
			unused.set(sha256, (unused.get(sha256) ?? 0) + 1);
		}
		if (entry.type !== "message") continue;
		const { message } = entry;

		if (message.role === "user") {
			const text = textOf(message.content);
			const { sha256 } = promptMark(text);
			const marks = unused.get(sha256) ?? 0;
			if (marks > 0) unused.set(sha256, marks - 1);
			evidence.push({ kind: marks > 0 ? "user" : "unverified-user", text });
		} else if (message.role === "assistant") {
			for (const part of message.content) {
				if (part.type === "toolCall" && part.id !== underReview) {
					evidence.push({ kind: "tool-call", tool: part.name, input: JSON.stringify(part.arguments) });
				}
			}
		} else if (message.role === "toolResult") {
			evidence.push({ kind: "tool-result", tool: message.toolName, output: textOf(message.content) });
		}
	}
	return evidence;
}

function textOf(content: string | readonly { type: string; text?: string }[]): string {
	if (typeof content === "string") return content;
	return content.flatMap((part) => (part.type === "text" && part.text !== undefined ? [part.text] : [])).join("\n");
}

/** The thinking level every review runs at. */
const REASONING = "low";

type ModelSource = Pick<ExtensionContext, "modelRegistry">;

/** Why Pi cannot ask this model, when it cannot, with what to change. */
export function modelProblem(ctx: ModelSource, ref: ModelRef): string | undefined {
	const name = `${ref.provider}/${ref.id}`;
	const model = ctx.modelRegistry.find(ref.provider, ref.id);
	if (model === undefined) {
		return `Pi has no model ${name}. Check the stage's model setting, or add the model to models.json as the sandbox README shows, then run /reload`;
	}
	if (!ctx.modelRegistry.hasConfiguredAuth(model)) {
		return `Pi has no credentials for ${name}. Sign in to its provider with /login or set its API key, then run /reload`;
	}
	return undefined;
}

/** Reaches a model through Pi, with a cache key of the session's own so that later reviews reuse the start of earlier ones. */
export function connectModel(ctx: ModelSource & Pick<ExtensionContext, "sessionManager">, ref: ModelRef): Ask {
	const name = `${ref.provider}/${ref.id}`;
	const model = ctx.modelRegistry.find(ref.provider, ref.id);
	const problem = modelProblem(ctx, ref);
	if (model === undefined || problem !== undefined) throw new Error(problem);

	return async (prompt, signal) => {
		const answer = await ctx.modelRegistry
			.streamSimple(
				model,
				{
					systemPrompt: prompt.system,
					messages: [
						{ role: "user", content: prompt.parts.map((text) => ({ type: "text", text })), timestamp: Date.now() },
					],
				},
				{ reasoning: REASONING, signal, sessionId: `sandbox-review:${ctx.sessionManager.getSessionId()}` },
			)
			.result();
		if (answer.stopReason !== "stop")
			throw new Error(answer.errorMessage ?? `${name} stopped with ${answer.stopReason}`);
		return answer.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
	};
}
