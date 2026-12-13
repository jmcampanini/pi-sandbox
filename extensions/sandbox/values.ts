import { isRecord } from "../../src/engine/access.ts";

export function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/**
 * Readers for values out of a settings file. Each throws an error that names the setting by `at`, because a value
 * that is silently dropped or widened changes what runs without a sandbox.
 */
export function object(raw: unknown, at: string, known: readonly string[]): Record<string, unknown> {
	if (!isRecord(raw)) throw new Error(`${at} must be an object`);

	const unknown = Object.keys(raw).find((key) => !known.includes(key));
	if (unknown !== undefined)
		throw new Error(`${at}.${unknown} is not a setting; the settings here are ${known.join(", ")}`);
	return raw;
}

export function array(raw: unknown, at: string): unknown[] {
	if (!Array.isArray(raw)) throw new Error(`${at} must be an array`);
	return raw;
}

export function optional<T>(raw: unknown, at: string, read: (raw: unknown, at: string) => T): T | undefined {
	return raw === undefined ? undefined : read(raw, at);
}

export function boolean(raw: unknown, at: string): boolean {
	if (typeof raw !== "boolean") {
		throw new Error(`${at} must be true or false${typeof raw === "string" ? ", written without quotes" : ""}`);
	}
	return raw;
}

export function strings(raw: unknown, at: string): string[] {
	if (!isStringArray(raw)) throw new Error(`${at} must be an array of strings`);
	return raw;
}

export function string(raw: unknown, at: string): string {
	if (typeof raw !== "string") throw new Error(`${at} must be a string`);
	return raw;
}
