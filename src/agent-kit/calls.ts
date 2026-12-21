import { existsSync } from "node:fs";
import {
	createEngine,
	NO_GRANTS,
	type Engine,
	type ExecutionOptions,
	type ExecutionResult as EngineResult,
	type Operation,
	type Policy,
} from "../engine/index.ts";
import type { Problem } from "../engine/operations.ts";
import { executeOperation, prepareOperation, problem } from "../execution/execute.ts";
import { checkAccessShape } from "./pipeline/parse.ts";
import type { Access, Action, Approved } from "./pipeline/review.ts";

export type AccessCheck =
	| { status: "within-policy" | "needs-grant"; access: Extract<Access, { mode: "sandbox" }> }
	| { status: "needs-host-approval"; access: { mode: "host" } }
	| Problem;

export type ExecutionResult = EngineResult & { mode: Access["mode"] };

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

function operationFor(action: Action, options: Options): Operation | Extract<EngineResult, { status: "failed" }> {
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
	requested: Access = { mode: "sandbox", grant: NO_GRANTS },
	options: Options = {},
): Promise<AccessCheck> {
	try {
		checkAccessShape(requested);
	} catch (error) {
		return {
			status: "refused",
			reason: { code: "invalid_grant", message: error instanceof Error ? error.message : String(error) },
		};
	}
	const operation = operationFor(action, options);
	if (!("kind" in operation)) return operation;
	if (requested.mode === "host") {
		try {
			prepareOperation(operation);
			return { status: "needs-host-approval", access: { mode: "host" } };
		} catch (error) {
			return problem(error);
		}
	}
	const check = await (await getEngine(options)).checkAccess(policy, operation, requested.grant);
	if (check.status === "failed" || check.status === "refused") return check;
	const grant = check.status === "needs-grant" ? check.grant : NO_GRANTS;
	return { status: check.status, access: { mode: "sandbox", grant } };
}

async function executeOnHost(operation: Operation, options: ExecutionOptions): Promise<EngineResult> {
	try {
		const {
			argv: [file, ...args],
		} = prepareOperation(operation);
		return await executeOperation(operation, { file, args, inputs: [] }, options);
	} catch (error) {
		return problem(error);
	}
}

/** Runs only in the approved mode. The current sandbox policy applies only to sandbox approvals. */
export async function execute(
	policy: Policy,
	review: Approved,
	options: Options & ExecutionOptions = {},
): Promise<ExecutionResult> {
	if (review.status !== "approved") throw new Error("Only an approved review can be executed.");
	checkAccessShape(review.request.access);
	checkAccessShape(review.access);
	const operation = operationFor(review.request.action, options);
	const { access } = review;
	if (!("kind" in operation)) return { ...operation, mode: access.mode };
	const result =
		access.mode === "host"
			? await executeOnHost(operation, options)
			: await (await getEngine(options)).execute(policy, operation, access.grant, options);
	return { ...result, mode: access.mode };
}
