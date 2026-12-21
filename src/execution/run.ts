import { spawn } from "node:child_process";
import { constants } from "node:os";
import { OperationError } from "./operations.ts";

const MAX_TIMEOUT_MS = 2_147_483_647;
/**
 * How long output is still read after the program exits. Everything left in its process group is killed at that
 * moment, so only a process that left the group can hold the output open, and it is given up on after this long.
 */
const DRAIN_AFTER_EXIT_MS = 1_000;

const running = new Set<number>();
const killRunning = (): void => running.forEach((pid) => killGroup(pid, "running"));

export interface Launch {
	file: string;
	args: string[];
	/** What the program reads from descriptors 3 and up, in order. */
	inputs: Buffer[];
}

export interface RunOptions {
	stdin?: Uint8Array | undefined;
	cwd: string;
	/** The program's whole environment. Left out, it inherits this process's. */
	env?: NodeJS.ProcessEnv | undefined;
	/** Seconds after which the program and its process group are killed. */
	timeoutSeconds?: number | undefined;
	/** Kills the program and its process group when it aborts. */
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
 * The program's exit kills the rest of the group too, and what the program had already written is still handed over.
 */
export async function run(launch: Launch, options: RunOptions): Promise<{ exitCode: number }> {
	const { cwd, onOutput, signal, timeoutSeconds, env } = options;
	if (timeoutSeconds !== undefined && !(Number.isFinite(timeoutSeconds) && timeoutSeconds > 0)) {
		throw new OperationError({
			code: "invalid_operation",
			message: "timeoutSeconds must be a positive finite number.",
		});
	}
	if (timeoutSeconds !== undefined && timeoutSeconds * 1000 > MAX_TIMEOUT_MS) {
		throw new OperationError({
			code: "invalid_operation",
			message: `timeoutSeconds cannot exceed ${MAX_TIMEOUT_MS / 1000}.`,
		});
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

		let stopped: "timeout" | "cancelled" | undefined;
		let exit: { exitCode: number } | undefined;
		let drain: NodeJS.Timeout | undefined;
		let outputFailure: { error: unknown } | undefined;
		const kill = (): void => {
			if (pid !== undefined) killGroup(pid, exit === undefined ? "running" : "exited");
		};
		// A program that already ended keeps its exit code: a deadline or a cancel after that has nothing to stop.
		const stop = (why: "timeout" | "cancelled") => (): void => {
			if (exit !== undefined) return;
			stopped ??= why;
			kill();
		};
		const cancel = stop("cancelled");
		const deadline = timeoutSeconds === undefined ? undefined : setTimeout(stop("timeout"), timeoutSeconds * 1000);
		const forget = (): void => {
			clearTimeout(deadline);
			if (pid !== undefined && running.delete(pid) && running.size === 0) process.removeListener("exit", killRunning);
		};

		const finish = (error?: Error): void => {
			forget();
			clearTimeout(drain);
			signal?.removeEventListener("abort", cancel);
			child.removeAllListeners();
			child.stdout?.destroy();
			child.stderr?.destroy();

			if (outputFailure) reject(outputFailure.error);
			else if (error) reject(error);
			else if (stopped !== undefined) reject(new RunStopped(stopped, timeoutSeconds));
			else resolve(exit ?? { exitCode: 1 });
		};
		const forward =
			(send: (data: Buffer) => void) =>
			(data: Buffer): void => {
				if (outputFailure) return;
				try {
					send(data);
				} catch (error) {
					outputFailure = { error };
					kill();
				}
			};

		child.stdout?.on("data", forward(onOutput));
		child.stderr?.on("data", forward(options.onErrorOutput ?? onOutput));
		signal?.addEventListener("abort", cancel, { once: true });
		child.once("error", finish);
		child.once("exit", (code, killedBy) => {
			exit = { exitCode: code ?? (killedBy === null ? 1 : 128 + constants.signals[killedBy]) };
			forget();
			kill();
			drain = setTimeout(finish, DRAIN_AFTER_EXIT_MS);
		});
		child.once("close", () => finish());
	});
}

/**
 * Kills the process group `pid` leads. Once the leader has exited its number can pass to an unrelated process, so
 * only a leader still running is ever signalled by that number alone.
 */
function killGroup(pid: number, leader: "running" | "exited"): void {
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
		if (leader === "exited") return;
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Already gone.
		}
	}
}
