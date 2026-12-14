import { describe, expect, it } from "vitest";
import type { Launch } from "./engine.ts";
import { run } from "./run.ts";

const sh = (script: string): Launch => ({ file: "sh", args: ["-c", script], inputs: [], cleanUp: () => {} });
const collect = () => {
	const chunks: Buffer[] = [];
	return { onOutput: (data: Buffer) => void chunks.push(data), text: () => Buffer.concat(chunks).toString() };
};

describe("run", () => {
	it("keeps the exit code of a program that ended, and cuts off what it left writing at the timeout", async () => {
		const output = collect();
		const started = Date.now();

		const result = await run(sh("(while true; do echo tick; done) & echo done; exit 7"), {
			cwd: process.cwd(),
			onOutput: output.onOutput,
			timeout: 1,
		});

		expect(result).toEqual({ exitCode: 7 });
		expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
		expect(output.text()).toContain("done\n");
	});
});

it("stops the command and rejects with the original output error", async () => {
	const error = new Error("output failed");
	let calls = 0;
	await expect(
		run(sh("echo output; exec sleep 10"), {
			cwd: process.cwd(),
			onOutput() {
				calls++;
				throw error;
			},
		}),
	).rejects.toBe(error);
	expect(calls).toBe(1);
});
