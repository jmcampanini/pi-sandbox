import { spawnSync } from "node:child_process";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { chooseProcMount, type PathKind, planBubblewrap, privateMounts, type ProcMount } from "./linux/bubblewrap.ts";
import { seccompFilter } from "./linux/seccomp.ts";
import { seatbeltProfile } from "./macos/seatbelt.ts";
import type { EffectivePolicy, Permission } from "./policy.ts";

/**
 * Where a system installs each launcher. A launcher is only ever taken from these, and only when nobody but root
 * can change it: one found through PATH could be anybody's, and finding out what it is would mean running it.
 */
const BUBBLEWRAP = ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"];
const SEATBELT = ["/usr/bin/sandbox-exec"];

/**
 * The program this process runs as, which also runs the file helper inside the sandbox. It stays read-only in every
 * sandbox, so no write grant lets a command replace what a later helper would run as.
 */
export const RUNTIME = realpathSync(process.execPath);

/** A program to start directly, with no shell in between, that runs another program inside the sandbox. */
export interface Launch {
	file: string;
	args: string[];
	/** What the program reads from descriptors 3 and up, in order. */
	inputs: Buffer[];
}

export type Backend = {
	/** On Linux, where the sandbox's /proc comes from. */
	proc?: ProcMount;
	privateMounts?: readonly Permission[];
	/**
	 * How to run the program `argv` inside a sandbox with the reach `policy` describes. It starts nothing, and it
	 * throws when this machine's sandbox cannot hold the policy or one of its own programs has changed.
	 */
	launch(argv: string[], policy: EffectivePolicy): Launch;
};

/** The sandbox this machine has. Throws with the reason when it has none. */
export function discoverBackend(): Backend {
	if (process.platform === "darwin") return discoverSeatbelt();
	if (process.platform === "linux") return discoverBubblewrap();
	throw new Error(`There is no sandbox for ${process.platform}. Only Linux and macOS are supported.`);
}

function discoverSeatbelt(): Backend {
	const seatbelt = systemProgram(SEATBELT);
	if (seatbelt === undefined) {
		throw new Error(
			`${SEATBELT.join(" or ")} is missing or not root's alone, and macOS commands are sandboxed with it.`,
		);
	}
	const checkUnchanged = sealed([seatbelt, RUNTIME]);

	return {
		launch: (argv, policy) => {
			checkUnchanged();
			return { file: seatbelt, args: ["-p", seatbeltProfile(policy, [RUNTIME]), ...argv], inputs: [] };
		},
	};
}

function discoverBubblewrap(): Backend {
	const closed = seccompFilter(process.arch, false);
	const open = seccompFilter(process.arch, true);
	if (closed === undefined || open === undefined) {
		throw new Error(`There is no seccomp filter for ${process.arch}. Only x64 and arm64 are supported on Linux.`);
	}
	const bubblewrap = systemProgram(BUBBLEWRAP);
	if (bubblewrap === undefined) {
		throw new Error(
			`Bubblewrap was not found. Install the bubblewrap package so that bwrap is at ${BUBBLEWRAP.join(" or ")}, where only root can change it.`,
		);
	}
	const checkUnchanged = sealed([bubblewrap, RUNTIME]);
	const plan = (policy: EffectivePolicy, proc: ProcMount): string[] =>
		planBubblewrap(policy, {
			proc,
			kindOf,
			kept: [bubblewrap, RUNTIME],
		});

	const nothing = { network: false, unixSockets: false, permissions: [] };
	const proc = chooseProcMount((tried) => {
		const inSandbox = ["--seccomp", "0", ...plan(nothing, tried), "--", bubblewrap, "--version"];
		const trial = spawnSync(bubblewrap, inSandbox, { input: closed, encoding: "utf8" });
		return trial.status === 0 ? undefined : (trial.error?.message ?? trial.stderr).trim();
	});
	if (typeof proc === "object") {
		throw new Error(
			`Bubblewrap could not build a sandbox (${proc.failure}). It needs unprivileged user namespaces, which some systems turn off through AppArmor or the kernel.unprivileged_userns_clone setting.`,
		);
	}

	return {
		proc,
		privateMounts: privateMounts(proc),
		launch: (argv, policy) => {
			checkUnchanged();
			return {
				file: bubblewrap,
				args: ["--seccomp", "3", ...plan(policy, proc), "--", ...argv],
				inputs: [policy.unixSockets ? open : closed],
			};
		},
	};
}

/** The first of `candidates` that is a program only root can change or put another in the place of. */
function systemProgram(candidates: readonly string[]): string | undefined {
	return candidates.flatMap(resolved).find((path) => {
		const program = statSync(path);
		if (!program.isFile() || (program.mode & 0o111) === 0) return false;
		for (let at = path; ; at = dirname(at)) {
			const { uid, mode } = statSync(at);
			if (uid !== 0 || (mode & 0o022) !== 0) return false;
			if (at === dirname(at)) return true;
		}
	});
}

/** A check, to make before each use, that every one of `programs` is still the file it is now. */
function sealed(programs: readonly string[]): () => void {
	const identity = (path: string): string => {
		const { dev, ino, size, mtimeMs, ctimeMs } = statSync(path);
		return [dev, ino, size, mtimeMs, ctimeMs].join();
	};
	const first = programs.map(identity);
	return () => {
		programs.forEach((path, index) => {
			if (identity(path) !== first[index]) {
				throw new Error(`${path} changed after the sandbox was set up with it. Start again to use the new one.`);
			}
		});
	};
}

function resolved(path: string): string[] {
	try {
		return [realpathSync.native(path)];
	} catch {
		return [];
	}
}

function kindOf(path: string): PathKind {
	const found = lstatSync(path, { throwIfNoEntry: false });
	if (found === undefined) return "missing";
	return found.isDirectory() ? "folder" : "file";
}
