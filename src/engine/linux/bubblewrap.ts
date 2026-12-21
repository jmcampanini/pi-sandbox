import { dirname } from "node:path";
import {
	type EffectivePolicy,
	type PathMode,
	type Permission,
	hostModeAt,
	isInside,
	modeAt,
	shallowFirst,
} from "../policy.ts";

export type PathKind = "folder" | "file" | "missing";

/**
 * Where the sandbox's /proc comes from. `"own"` mounts a fresh one for its PID namespace. `"inherited"` keeps the
 * host's, which the read-only bind of / leaves read-only, for hosts where the kernel refuses a fresh one.
 */
export type ProcMount = "own" | "inherited";

/** What a plan needs to know about the machine it is for. */
export interface Host {
	proc: ProcMount;
	kindOf: (path: string) => PathKind;
	/**
	 * Programs the sandbox itself runs. They stay read-only and in place whatever the policy grants. A hidden one is
	 * left hidden, since binding it would bring its contents back.
	 */
	kept: readonly string[];
}

/** Host devices require explicit grants. Reads in a private /proc use the sandbox's own files. */
export function privateMounts(proc: ProcMount): Permission[] {
	const mounts: Permission[] = [{ path: "/dev", mode: "deny" }];
	if (proc === "own") mounts.push({ path: "/proc", mode: "read" });
	return mounts;
}

/** How Bubblewrap reports that the kernel refused a fresh /proc. Releases before 0.12 name it /newroot/proc. */
const FRESH_PROC_REFUSED = /^bwrap: Can't mount proc on (?:\/newroot)?\/proc: /m;

/**
 * The /proc the sandbox can have, from a trial run with each: `trial` returns undefined when the run worked, else
 * its error. Only a refused fresh /proc leads to the host's, so any other failure stays a failure.
 */
export function chooseProcMount(trial: (proc: ProcMount) => string | undefined): ProcMount | { failure: string } {
	const failure = trial("own");
	if (failure === undefined) return "own";
	if (!FRESH_PROC_REFUSED.test(failure)) return { failure };
	return trial("inherited") === undefined ? "inherited" : { failure };
}

/**
 * Bubblewrap arguments that give a command the reach `policy` describes. The command goes after them.
 * A later mount covers an earlier one, so every path is mounted after the folders above it.
 *
 * The user namespace is asked for by name because a setuid Bubblewrap would otherwise leave it out, and it is what
 * keeps a command from reaching through a host process's entry in an inherited /proc.
 *
 * The sandbox's own /dev or /proc stands in for a host one that may be read or written, so a rule that opens
 * either one binds nothing.
 *
 * A folder that is a mount point cannot be renamed or removed, so every writable folder above a path that is not
 * writable is mounted too. Without that, the path could be moved aside whole and another put where the host
 * expects it.
 *
 * A rule the sandbox cannot hold throws: one that would make the host's /proc writable, or would bring part of
 * the host's /proc into the sandbox's own.
 */
export function planBubblewrap(policy: EffectivePolicy, host: Host): string[] {
	const { permissions } = policy;
	const defaults = privateMounts(host.proc);
	const ownMounts = defaults.map(({ path }) => path);
	const mounts = new Map<string, PathMode>();

	for (const { path, mode } of permissions) {
		if (mode !== "deny") refuseHostProc(path, mode, host.proc);
		if (mode === "deny" || !ownMounts.includes(path)) mounts.set(path, mode);
	}
	for (const path of host.kept) if (modeAt(permissions, path) !== "deny") mounts.set(path, "read");
	for (const [path, mount] of mounts) {
		if (mount === "write") continue;
		for (const above of foldersAbove(path)) {
			if (ownMounts.includes(above)) break;
			if (!mounts.has(above) && hostModeAt(permissions, above, defaults) === "write") mounts.set(above, "write");
		}
	}

	const args = ["--unshare-user", "--ro-bind", "/", "/", "--dev", "/dev", "--unshare-pid"];
	if (host.proc === "own") args.push("--proc", "/proc");
	args.push("--die-with-parent");
	if (!policy.network) args.push("--unshare-net");

	const hiddenDirectories: string[] = [];
	const hide = (path: string): void => {
		const kind = host.kindOf(path);
		if (kind === "missing") throw new Error(`Policy path ${path} does not exist.`);
		if (kind === "file") {
			args.push("--ro-bind", "/dev/null", path);
			return;
		}
		const isEntered =
			ownMounts.some((own) => own !== path && isInside(own, path)) ||
			[...mounts].some(([inner, mount]) => mount !== "deny" && inner !== path && isInside(inner, path));
		args.push("--perms", isEntered ? "0111" : "0000", "--tmpfs", path);
		hiddenDirectories.push(path);
	};

	for (const { path, mount } of shallowFirst([...mounts].map(([path, mount]) => ({ path, mount })))) {
		if (mount === "deny") hide(path);
		else args.push(mount === "write" ? "--bind" : "--ro-bind", path, path);
		for (const own of ownMounts)
			if (own !== path && isInside(own, path)) args.push(own === "/dev" ? "--dev" : "--proc", own);
	}
	for (const path of hiddenDirectories) args.push("--remount-ro", path);
	return args;
}

function refuseHostProc(path: string, mode: "read" | "write", proc: ProcMount): void {
	if (proc === "own") {
		if (path !== "/proc" && isInside(path, "/proc")) {
			throw new Error(
				`${path} cannot be opened in the sandbox, because the sandbox has a /proc of its own and the host's stays out of it.`,
			);
		}
	} else if (mode === "write" && (isInside("/proc", path) || isInside(path, "/proc"))) {
		throw new Error(
			`${path} cannot be writable in the sandbox on this machine, because that would make /proc writable. The kernel here refuses the sandbox a /proc of its own, so it keeps the host's, read-only.`,
		);
	}
}

function foldersAbove(path: string): string[] {
	const parent = dirname(path);
	return parent === path ? [] : [parent, ...foldersAbove(parent)];
}
