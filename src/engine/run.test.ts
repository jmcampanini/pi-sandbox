import { setTimeout as wait } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import type { Launch } from "./backend.ts";
import { run, RunStopped } from "./run.ts";

const sh = (script: string): Launch => ({ file: "sh", args: ["-c", script], inputs: [] });
const collect = () => {
	const chunks: Buffer[] = [];
	return { onOutput: (data: Buffer) => void chunks.push(data), text: () => Buffer.concat(chunks).toString() };
};
const isRunning = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
const hasEnded = async (pid: number): Promise<boolean> => {
	for (let tries = 0; tries < 100 && isRunning(pid); tries++) await wait(20);
	return !isRunning(pid);
};
/** A script whose first line of output is the process ID of a background job that would outlive the test. */
const withJob = (job: string, then: string): string => `${job} & echo $!; ${then}`;
function jobOf(output: string): number {
	const pid = Number(output.split("\n")[0]);
	if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("Missing background process ID");
	return pid;
}

describe("run", () => {
	it.each([
		["quiet", "sleep 60"],
		["noisy", "while true; do echo tick; done"],
	])("stops a %s background job when the program exits, and keeps the program's exit code", async (_, job) => {
		const output = collect();
		const started = Date.now();

		const result = await run(sh(withJob(job, "echo done; exit 7")), {
			cwd: process.cwd(),
			onOutput: output.onOutput,
			timeout: 30,
		});

		expect(result).toEqual({ exitCode: 7 });
		expect(Date.now() - started).toBeLessThan(10_000);
		expect(output.text()).toContain("done\n");
		expect(await hasEnded(jobOf(output.text()))).toBe(true);
	});

	it("gives up on output a job in another process group holds open, and keeps the exit code through a late cancel", async () => {
		const output = collect();
		const started = Date.now();
		const cancel = new AbortController();
		const job = `
			setTimeout(() => process.exit(0), 20000);
			process.stdout.on("error", () => {});
			setInterval(() => {
				try {
					process.kill(process.argv[1], 0);
				} catch {
					console.log("the program is gone");
				}
			}, 20);`;
		const program = `
			const options = { detached: true, stdio: "inherit" };
			console.log(require("node:child_process").spawn(process.execPath, ["-e", process.argv[1], process.pid], options).pid);
			process.exit(7);`;

		const ending = run(
			{ file: process.execPath, args: ["-e", program, job], inputs: [] },
			{
				cwd: process.cwd(),
				onOutput: (data) => {
					output.onOutput(data);
					if (output.text().includes("gone")) cancel.abort();
				},
				signal: cancel.signal,
			},
		);
		const result = await ending.catch((error: unknown) => error);
		const left = jobOf(output.text());
		const outlived = isRunning(left);
		if (outlived) process.kill(left, "SIGKILL");

		expect(result).toEqual({ exitCode: 7 });
		expect(cancel.signal.aborted).toBe(true);
		expect(Date.now() - started).toBeLessThan(10_000);
		expect(outlived).toBe(true);
	});

	it("stops the program and what it started at the timeout", async () => {
		const output = collect();

		const stopped = run(sh(withJob("sleep 60", "sleep 60")), {
			cwd: process.cwd(),
			onOutput: output.onOutput,
			timeout: 0.5,
		});

		await expect(stopped).rejects.toEqual(new RunStopped("timeout", 0.5));
		expect(await hasEnded(jobOf(output.text()))).toBe(true);
	});

	it("stops the program and what it started when the call is cancelled", async () => {
		const output = collect();
		const cancel = new AbortController();

		const stopped = run(sh(withJob("sleep 60", "sleep 60")), {
			cwd: process.cwd(),
			onOutput: (data) => {
				output.onOutput(data);
				cancel.abort();
			},
			signal: cancel.signal,
		});

		await expect(stopped).rejects.toEqual(new RunStopped("cancelled"));
		expect(await hasEnded(jobOf(output.text()))).toBe(true);
	});

	it.each(["onOutput", "onErrorOutput"] as const)(
		"stops the command and rejects with the original %s error",
		async (callback) => {
			const error = new Error("output failed");
			let calls = 0;
			await expect(
				run(sh("echo output >&2; exec sleep 10"), {
					cwd: process.cwd(),
					onOutput: () => {},
					[callback]() {
						calls++;
						throw error;
					},
				}),
			).rejects.toBe(error);
			expect(calls).toBe(1);
		},
	);
});
