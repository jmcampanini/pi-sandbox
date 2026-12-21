import { dirname, resolve } from "node:path";
import { executeOperation, prepareOperation, problem } from "../execution/execute.ts";
import { RUNTIME } from "../execution/helper.ts";
import { diagnostic, type ExecutionOptions, type Operation, OperationError } from "../execution/operations.ts";
import { checkCanonical, RedirectedPathError } from "../execution/paths.ts";
import { type Backend, discoverBackend } from "./backend.ts";
import { type AccessCheck, type ExecutionResult, type Limitation, type Problem, RefusalError } from "./operations.ts";
import {
	applyGrant,
	ceiling,
	compilePolicy,
	type EffectivePolicy,
	type Grant,
	hasGrant,
	matchesFileGrant,
	modeAt,
	NO_GRANTS,
	type Policy,
	validateGrant,
} from "./policy.ts";

export interface Engine {
	/** Properties of this host's sandbox that the caller must account for. */
	readonly limitations: readonly Limitation[];
	/** Check a proposed operation and its requested extras without executing it or granting access. */
	checkAccess(policy: Policy, operation: Operation, requested: Grant): Promise<AccessCheck>;
	/** Recheck the current policy, then apply the caller-authorized grant for this invocation. */
	execute(policy: Policy, operation: Operation, grant: Grant, options?: ExecutionOptions): Promise<ExecutionResult>;
}

function planningProblem(error: unknown): Problem {
	if (error instanceof RefusalError) return { status: "refused", reason: error.reason };
	if (error instanceof OperationError || error instanceof RedirectedPathError) return problem(error);
	return { status: "refused", reason: { code: "unsupported_policy", ...diagnostic(error) } };
}

function checkPath(path: string, role: "policy" | "grant"): void {
	try {
		checkCanonical(path);
	} catch (error) {
		if (error instanceof RedirectedPathError) throw error;
		const detail = diagnostic(error);
		const code =
			role === "grant" ? "invalid_grant" : detail.causeCode === "ENOENT" ? "missing_policy_path" : "unsupported_policy";
		throw new RefusalError({ code, path, ...detail });
	}
}

function checkVisible(policy: EffectivePolicy, program: string, path: string): void {
	if (modeAt(policy.permissions, program) === "deny") {
		throw new OperationError({ code: "unavailable_runtime", path, message: `The sandbox hides ${program}.` });
	}
}

function plan(backend: Backend, policy: Policy, operation: Operation, requested: Grant) {
	const base = compilePolicy(policy);
	for (const { path } of base.permissions) checkPath(path, "policy");
	validateGrant(requested);
	if (operation && operation.kind !== "run" && !matchesFileGrant(requested, operation.kind, operation.path)) {
		const { path, kind } = operation;
		throw new RefusalError({
			code: "invalid_grant",
			path,
			message: `The grant must contain only ${kind === "read" ? "read" : "write"} access to ${path}.`,
		});
	}
	const { argv, target, createFrom, program } = prepareOperation(operation);

	let grant: Grant;
	if (operation.kind === "run") {
		for (const path of [...requested.read, ...requested.write]) checkPath(path, "grant");
		grant = requested;
	} else {
		const { kind, path } = operation;
		if (program) checkVisible(base, program, RUNTIME);
		grant = { ...NO_GRANTS, [kind === "read" ? "read" : "write"]: [createFrom ? path : target] };
	}

	const { effective, additional } = applyGrant(policy, base, grant, backend.privateMounts);
	if (operation.kind === "write" && createFrom && additional.write.length > 0) {
		const path = dirname(operation.path);
		throw new OperationError({
			code: "missing_path",
			causeCode: "ENOENT",
			path,
			message: `Parent directory ${path} is missing and cannot be created under the current policy.`,
		});
	}
	if (hasGrant(additional)) backend.launch(argv, base);
	const launch = backend.launch(argv, effective);
	for (const path of grant.write) {
		if (path === RUNTIME || path === launch.file) {
			throw new RefusalError({ code: "locked", path, message: `${path} is a locked executable.` });
		}
	}
	if (operation.kind === "run") {
		if (modeAt(effective.permissions, operation.cwd) === "deny") {
			throw new RefusalError({
				code: ceiling(policy.paths, operation.cwd) === "deny" ? "locked" : "denied_path",
				path: operation.cwd,
				message: `The sandbox hides working directory ${operation.cwd}.`,
			});
		}
		if (program) checkVisible(effective, program, resolve(operation.cwd, operation.argv[0]));
	} else if (additional.write.length > 0) {
		additional.write = [operation.path];
	}
	return { launch, additional };
}

export async function createEngine(): Promise<Engine> {
	const backend = discoverBackend();
	const limitations: Limitation[] = [];
	if (backend.proc === "inherited" || process.platform === "darwin") limitations.push("host_process_visibility");
	if (process.platform === "darwin") limitations.push("best_effort_descendant_cleanup");
	return {
		limitations: Object.freeze(limitations),
		async checkAccess(policy, operation, requested) {
			try {
				const { additional } = plan(backend, policy, operation, requested);
				return hasGrant(additional) ? { status: "needs-grant", grant: additional } : { status: "within-policy" };
			} catch (error) {
				return planningProblem(error);
			}
		},
		async execute(policy, operation, grant, options = {}) {
			let launch;
			try {
				const planned = plan(backend, policy, operation, grant);
				if (operation.kind !== "run" && hasGrant(planned.additional) && !hasGrant(grant)) {
					return {
						status: "refused",
						reason: {
							code: "invalid_grant",
							path: operation.path,
							message: `${operation.path} needs more access than was approved.`,
						},
					};
				}
				launch = planned.launch;
			} catch (error) {
				return planningProblem(error);
			}

			return executeOperation(operation, launch, options);
		},
	};
}
