import { spawn } from "node:child_process";
import { constants } from "node:os";
import type { Launch } from "./engine.ts";

const MAX_TIMEOUT_MS = 2_147_483_647;
/** How long the output may stay quiet after the program exits before a leftover background writer is given up on. */
const QUIET_AFTER_EXIT_MS = 100;

const running = new Set<number>();
const killRunning = (): void => running.forEach(killGroup);

export interface RunOptions {
	stdin?: Uint8Array | undefined;
	cwd: string;
	/** The program's whole environment. Left out, it inherits this process's. */
	env?: NodeJS.ProcessEnv | undefined;
	/** Seconds after which the program and everything it started are killed. */
	timeout?: number | undefined;
	/** Kills the program and everything it started when it aborts. */
	signal?: AbortSignal | undefined;
	/** Takes each piece of the program's output and error streams as it comes. */
	onOutput: (data: Buffer) => void;
	onErrorOutput?: (data: Buffer) => void;
}

/** Why a run ended with no exit code to report. */
export class RunStopped extends Error {
	readonly why: "timeout" | "cancelled";

	constructor(why: "timeout" | "cancelled", seconds?: number) {
		super(why === "timeout" ? `The program was stopped after ${seconds} seconds.` : "The program was cancelled.");
		this.name = "RunStopped";
		this.why = why;
	}
}

/**
 * Starts a launch in a process group of its own and resolves to its exit code. A program killed by a signal exits
 * with 128 plus the signal number. A timeout or a cancelled call kills the whole group and rejects with `RunStopped`.
 */
export async function run(launch: Launch, options: RunOptions): Promise<{ exitCode: number }> {
	const { cwd, onOutput, signal, timeout, env } = options;
	if (timeout !== undefined && !(Number.isFinite(timeout) && timeout > 0)) {
		throw new Error("Invalid timeout: must be a finite number of seconds");
	}
	if (timeout !== undefined && timeout * 1000 > MAX_TIMEOUT_MS) {
		throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_MS / 1000} seconds`);
	}
	if (signal?.aborted) throw new RunStopped("cancelled");

	return await new Promise((resolve, reject) => {
		const child = spawn(launch.file, launch.args, {
			cwd,
			detached: true,
			...(env === undefined ? {} : { env }),
			stdio: [options.stdin ? "pipe" : "ignore", "pipe", "pipe", ...launch.inputs.map(() => "pipe" as const)],
		});
		child.stdin?.on("error", () => {}).end(options.stdin);
		launch.inputs.forEach((input, index) => {
			const pipe = child.stdio[3 + index];
			if (pipe && "end" in pipe) pipe.on("error", () => {}).end(input);
		});
		const pid = child.pid;
		if (pid !== undefined) {
			if (running.size === 0) process.once("exit", killRunning);
			running.add(pid);
		}

		let timedOut = false;
		let exit: { exitCode: number } | undefined;
		let quiet: NodeJS.Timeout | undefined;
		let outputFailure: { error: unknown } | undefined;
		const stop = (): void => {
			if (pid !== undefined) killGroup(pid);
		};
		// A program that already ended keeps its result: the deadline then only cuts off what it left writing.
		const deadline =
			timeout === undefined
				? undefined
				: setTimeout(() => {
						timedOut = exit === undefined;
						stop();
					}, timeout * 1000);

		const finish = (error?: Error): void => {
			clearTimeout(deadline);
			clearTimeout(quiet);
			signal?.removeEventListener("abort", stop);
			if (pid !== undefined && running.delete(pid) && running.size === 0) process.removeListener("exit", killRunning);
			child.removeAllListeners();
			child.stdout?.destroy();
			child.stderr?.destroy();

			if (outputFailure) reject(outputFailure.error);
			else if (error) reject(error);
			else if (signal?.aborted) reject(new RunStopped("cancelled"));
			else if (timedOut) reject(new RunStopped("timeout", timeout));
			else resolve(exit ?? { exitCode: 1 });
		};
		const waitForQuiet = (): void => {
			clearTimeout(quiet);
			quiet = setTimeout(finish, QUIET_AFTER_EXIT_MS);
		};
		const forward =
			(send: (data: Buffer) => void) =>
			(data: Buffer): void => {
				if (outputFailure) return;
				try {
					send(data);
				} catch (error) {
					outputFailure = { error };
					stop();
					return;
				}
				if (exit !== undefined) waitForQuiet();
			};

		child.stdout?.on("data", forward(onOutput));
		child.stderr?.on("data", forward(options.onErrorOutput ?? onOutput));
		signal?.addEventListener("abort", stop, { once: true });
		child.once("error", finish);
		child.once("exit", (code, killedBy) => {
			exit = { exitCode: code ?? (killedBy === null ? 1 : 128 + constants.signals[killedBy]) };
			waitForQuiet();
		});
		child.once("close", () => finish());
	});
}

function killGroup(pid: number): void {
	if (process.platform === "darwin") {
		// macOS signals a group one member at a time, so a shell could start its next command when the
		// current one dies. Stopping the group first narrows that gap.
		try {
			process.kill(-pid, "SIGSTOP");
		} catch {
			// The kill below still runs.
		}
	}
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Already gone.
		}
	}
}
