import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { Diagnostic, RedirectedPath } from "./operations.ts";

export function invalidAbsolute(path: string): Diagnostic | undefined {
	if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0") || resolve(path) !== path) {
		const message = `Expected a normalized absolute path, got ${path}`;
		return typeof path === "string" ? { message, path } : { message };
	}
	return undefined;
}

export class RedirectedPathError extends Error {
	readonly reason: RedirectedPath;

	constructor(path: string) {
		super(
			`Path ${path} contains a symbolic link or may have changed since review. Resolve the path and review it again.`,
		);
		this.reason = { code: "redirected_path", path, message: this.message };
	}
}

export function checkCanonical(path: string): void {
	if (realpathSync.native(path) !== path) throw new RedirectedPathError(path);
}
