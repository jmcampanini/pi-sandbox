import type { Reviewer, Stage } from "./review.ts";
import { array, boolean, object, optional } from "./values.ts";

/** Resolves a path the user wrote in the setting `at`, or names the variable in it that is not set. */
export type PathReader = (written: string, at: string) => { path: string } | { unset: string };

export interface ReadContext {
	/** The stage's place in the settings, for naming a wrong field. */
	at: string;
	path: PathReader;
}

/**
 * A kind of stage that settings can name. `Settings` is what its own fields read as, and `Call` is what its stages
 * need from the host for one tool call.
 */
export interface StageType<Settings = unknown, Call = unknown> {
	/** The name settings use. */
	type: string;
	/** The settings only this kind takes. */
	fields: readonly string[];
	/** Reads those settings, and throws an error that names a wrong one. */
	read(fields: Record<string, unknown>, context: ReadContext): Settings;
	build(settings: Settings, call: Call): Reviewer;
}

/** Stage types of any settings, as a list of them holds. `Call` is what every one of them can be built with. */
export type AnyStageType<Call = never> = StageType<any, Call>;

/** One entry of a `stages` setting, read. `own` is what the stage's type read from its own fields. */
export interface StageSettings {
	id: string;
	type: string;
	onError: "deny" | "pass";
	advisory: boolean;
	own: unknown;
}

const COMMON = ["id", "type", "onError", "advisory"];

/** Reads a `stages` setting. A stage with no `id` gets its type as one, and no two stages may share an id. */
export function readStages(raw: unknown, types: readonly AnyStageType[], { at, path }: ReadContext): StageSettings[] {
	const stages = array(raw, at).map((stage, index) => readStage(stage, types, { at: `${at}[${index}]`, path }));

	if (stages.length === 0)
		throw new Error(`${at} is empty, so nothing could ever be approved; list at least one stage`);
	const duplicate = stages.find((stage, index) => stages.findIndex((other) => other.id === stage.id) !== index);
	if (duplicate)
		throw new Error(`${at} has two stages with the id "${duplicate.id}"; give one of them an id of its own`);
	return stages;
}

function readStage(
	raw: unknown,
	types: readonly StageType<unknown, never>[],
	{ at, path }: ReadContext,
): StageSettings {
	if (typeof raw === "object" && raw !== null && "contextOnly" in raw) {
		throw new Error(`${at}.contextOnly is now called advisory; rename it`);
	}
	const stage = object(raw, at, [...COMMON, ...types.flatMap((type) => type.fields)]);

	const type =
		types.find((known) => known.type === stage.type) ??
		(stage.type === "sandbox-by-default" ? types.find((known) => known.type === "sandbox") : undefined);
	if (type === undefined) {
		throw new Error(`${at}.type must be ${listed(types.map((known) => JSON.stringify(known.type)))}`);
	}
	for (const other of types) {
		const misplaced = other.fields.find((field) => stage[field] !== undefined && !type.fields.includes(field));
		if (misplaced !== undefined) throw new Error(`${at}.${misplaced} belongs only on a "${other.type}" stage`);
	}

	const id = stage.id === undefined ? type.type : stage.id;
	if (typeof id !== "string" || id.length === 0) throw new Error(`${at}.id must be a non-empty string`);
	const onError = stage.onError === undefined ? "deny" : stage.onError;
	if (onError !== "deny" && onError !== "pass") throw new Error(`${at}.onError must be "deny" or "pass"`);

	const own = Object.fromEntries(type.fields.flatMap((field) => (field in stage ? [[field, stage[field]]] : [])));
	return {
		id,
		type: type.type,
		onError,
		advisory: optional(stage.advisory, `${at}.advisory`, boolean) ?? false,
		own: type.read(own, { at, path }) as unknown,
	};
}

/** Builds the pipeline settings describe, for one tool call. */
export function buildStages<Call>(
	stages: readonly StageSettings[],
	types: readonly AnyStageType<NoInfer<Call>>[],
	call: Call,
): Stage[] {
	return stages.map((stage) => {
		const type = types.find((known) => known.type === stage.type);
		if (type === undefined)
			throw new Error(`No stage type is called "${stage.type}", which the stage ${stage.id} needs.`);
		return {
			id: stage.id,
			onError: stage.onError,
			advisory: stage.advisory,
			review: type.build(stage.own, call),
		};
	});
}

function listed(names: readonly string[]): string {
	return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")}, or ${names.at(-1)}`;
}
