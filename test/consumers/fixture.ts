import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEngine } from "@jmcampanini/pi-sandbox/engine";
import { onTestFinished } from "vitest";

export const engine = await createEngine().catch((error: unknown) => {
	if (process.env.SANDBOX_TESTS === "required" || process.env.SANDBOX_PROC) throw error;
});

export function workspace() {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "sandbox-consumer-")));
	onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
	return cwd;
}
