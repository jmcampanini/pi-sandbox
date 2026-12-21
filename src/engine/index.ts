export { createEngine, type Engine } from "./engine.ts";
export type { Edit, ExecutionOptions, Failure, Operation, Output } from "../execution/operations.ts";
export type { AccessCheck, ExecutionResult, Limitation, Refusal } from "./operations.ts";
export {
	type Grant,
	type PathMode,
	type PathRule,
	type Policy,
	NO_GRANTS,
	hasGrant,
	isInside,
	matchesFileGrant,
} from "./policy.ts";
