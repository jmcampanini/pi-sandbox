import type { ModelRef } from "../../src/model-reviewer/index.ts";
/** A model id may hold slashes of its own, so the provider ends at the first one. */
export function readModel(raw: unknown, at: string): ModelRef {
	const [provider, ...rest] = typeof raw === "string" ? raw.split("/") : [];
	const id = rest.join("/");
	if (!provider || id === "") {
		throw new Error(`${at} must name the model that reviews, written provider/id, such as "openai/codex-auto-review"`);
	}
	return { provider, id };
}
