import { spawnSync } from "node:child_process";
import { accessSync, constants, realpathSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { chooseProcMount, type PathKind, planBubblewrap, type ProcMount } from "./linux/bubblewrap.ts";
import { isInside, type ProtectedPath, type ResolvedPolicy as Policy } from "./policy.ts";
import { unixSocketFilter } from "./linux/seccomp.ts";
import { seatbeltProfile } from "./macos/seatbelt.ts";

const SEATBELT = "/usr/bin/sandbox-exec";

/**
 * The program this process runs as, which also runs the file helper inside the sandbox. It stays read-only in every
 * sandbox, so no write grant lets a command replace what a later helper would run as.
 */
export const RUNTIME = realpathSync(process.execPath);
const KEPT_RUNTIME: ProtectedPath = { path: RUNTIME, placeholder: "none" };

/** A program to start directly, with no shell in between, that runs another program inside the sandbox. */
export interface Launch {
	file: string;
	args: string[];
	/** What the program reads from descriptors 3 and up, in order. */
	inputs: Buffer[];
	/** Removes what the sandbox left on the host. Call it once the program has finished. */
	cleanUp(): void;
}

export interface Engine {
	/** How to run the program `argv` inside a sandbox with the reach `policy` describes. */
	launch(argv: string[], policy: Policy): Launch;
	/** On Linux, where the sandbox's /proc comes from. */
	proc?: ProcMount;
}

/**
 * The sandbox this machine has, or why it has none. `writable` are the folders a sandboxed command can write to
 * by default: a launcher found inside one could have been planted by an earlier command, so it is passed over.
 */
export function findEngine(writable: readonly string[]): Engine | { problem: string } {
	if (process.platform === "darwin") {
		if (kindOf(SEATBELT) !== "file")
			return { problem: `${SEATBELT} is missing, and macOS commands are sandboxed with it.` };
		return {
			launch: (argv, policy) => ({
				file: SEATBELT,
				args: ["-p", seatbeltProfile({ ...policy, readOnly: [...policy.readOnly, KEPT_RUNTIME] }), ...argv],
				inputs: [],
				cleanUp: () => {},
			}),
		};
	}
	if (process.platform !== "linux")
		return { problem: `There is no sandbox for ${process.platform}. Only Linux and macOS are supported.` };

	const filter = unixSocketFilter(process.arch);
	if (filter === undefined)
		return {
			problem: `There is no Unix socket filter for ${process.arch}. Only x64 and arm64 are supported on Linux.`,
		};
	const bubblewrap = findOnPath("bwrap", writable);
	if (bubblewrap === undefined) {
		return {
			problem:
				"Bubblewrap was not found. Install the bubblewrap package so that bwrap is on PATH, outside the project and /tmp.",
		};
	}
	// Bubblewrap itself stays read-only in every sandbox, so no write grant lets a command replace it.
	const plan = (policy: Policy, proc: ProcMount) =>
		planBubblewrap(
			{ ...policy, readOnly: [...policy.readOnly, { path: bubblewrap, placeholder: "none" }, KEPT_RUNTIME] },
			kindOf,
			proc,
		);

	const empty = { network: false, paths: [], readOnly: [] };
	const proc = chooseProcMount((tried) => {
		const inSandbox = ["--seccomp", "0", ...plan(empty, tried).args, "--", bubblewrap, "--version"];
		const trial = spawnSync(bubblewrap, inSandbox, {
			input: filter,
			encoding: "utf8",
		});
		return trial.status === 0 ? undefined : (trial.error?.message ?? trial.stderr).trim();
	});
	if (typeof proc === "object") {
		return {
			problem: `Bubblewrap could not build a sandbox (${proc.failure}). It needs unprivileged user namespaces, which some systems turn off through AppArmor or the kernel.unprivileged_userns_clone setting.`,
		};
	}

	// A placeholder one launch left can hold up the protection of another that is still running, so the
	// placeholders are removed only once no launch is running.
	let running = 0;
	const left: ReturnType<typeof planBubblewrap>["leftovers"] = [];
	return {
		proc,
		launch: (argv, policy) => {
			const { args, leftovers } = plan(policy, proc);
			running += 1;
			let cleaned = false;
			return {
				file: bubblewrap,
				args: ["--seccomp", "3", ...args, "--", ...argv],
				inputs: [filter],
				cleanUp: () => {
					if (cleaned) return;
					cleaned = true;
					running -= 1;
					left.push(...leftovers);
					if (running > 0) return;
					for (const { path, kind } of left.splice(0)) {
						try {
							if (kind === "folder") rmdirSync(path);
							else if (statSync(path).size === 0) unlinkSync(path);
						} catch {
							// Something else changed the path since, so it is no longer ours to remove.
						}
					}
				},
			};
		},
	};
}

/** The program that runs `command` under `shellPath`, or under the default shell. */
export function inShell(command: string, shellPath?: string): string[] {
	return [shellPath ?? defaultShell(), "-c", command];
}

/**
 * The default shell (`/bin/bash`, else bash on PATH, else sh), chosen without running anything on the host:
 * a bare name is looked up again inside the sandbox.
 */
function defaultShell(): string {
	if (kindOf("/bin/bash") === "file") return "/bin/bash";
	return findOnPath("bash", []) === undefined ? "sh" : "bash";
}

function findOnPath(name: string, writable: readonly string[]): string | undefined {
	for (const folder of (process.env.PATH ?? "").split(delimiter)) {
		if (!isAbsolute(folder)) continue;
		try {
			const found = realpathSync(join(folder, name));
			if (writable.some((root) => isInside(found, root))) continue;
			accessSync(found, constants.X_OK);
			return found;
		} catch {
			// Not in this folder.
		}
	}
	return undefined;
}

function kindOf(path: string): PathKind {
	try {
		return statSync(path).isDirectory() ? "folder" : "file";
	} catch {
		return "missing";
	}
}
