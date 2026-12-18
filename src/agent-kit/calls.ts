import { existsSync } from "node:fs";
import {
	createEngine,
	NO_GRANTS,
	type AccessCheck,
	type Engine,
	type ExecutionOptions,
	type ExecutionResult,
	type Grant,
	type Operation,
	type Policy,
} from "../engine/index.ts";
import type { Action, Approved } from "./pipeline/review.ts";

type Options = {
	engine?: Engine;
	shellPath?: string;
};

let shared: Promise<Engine> | undefined;

function getEngine(options: Options) {
	return (
		options.engine ??
		(shared ??= createEngine().catch((error: unknown) => {
			shared = undefined;
			throw error;
		}))
	);
}

function operationFor(action: Action, options: Options): Operation | Extract<ExecutionResult, { status: "failed" }> {
	switch (action?.kind) {
		case "run": {
			const shell = options.shellPath ?? (existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh");
			return { kind: "run", argv: [shell, "-c", action.command], cwd: action.cwd };
		}
		case "write":
			if (typeof action.content !== "string") {
				return {
					status: "failed",
					reason: { code: "invalid_operation", path: action.path, message: "A write requires text content." },
				};
			}
			return { ...action, content: Buffer.from(action.content) };
		case "edit":
		case "read":
			return action;
		default:
			return { status: "failed", reason: { code: "invalid_operation", message: "Unknown action." } };
	}
}

export async function checkAccess(
	policy: Policy,
	action: Action,
	requested: Grant = NO_GRANTS,
	options: Options = {},
): Promise<AccessCheck> {
	const operation = operationFor(action, options);
	if (!("kind" in operation)) return operation;
	return (await getEngine(options)).checkAccess(policy, operation, requested);
}

/** Carries out an approved review under the policy in force now, with the access its approval gave. */
export async function execute(
	policy: Policy,
	review: Approved,
	options: Options & ExecutionOptions = {},
): Promise<ExecutionResult> {
	if (review.status !== "approved") throw new Error("Only an approved review can be executed.");
	const operation = operationFor(review.request.action, options);
	if (!("kind" in operation)) return operation;
	return (await getEngine(options)).execute(policy, operation, review.access, options);
}
