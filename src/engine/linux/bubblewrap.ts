import { dirname } from "node:path";
import {
	isInside,
	isProtected,
	modeAt,
	type PathRule,
	type ProtectedPath,
	type ResolvedPolicy as Policy,
	shallowFirst,
} from "../policy.ts";

export type PathKind = "folder" | "file" | "missing";

export interface BubblewrapPlan {
	args: string[];
	/** Mount points Bubblewrap creates on the host for protected paths that did not exist, to remove once the command is done. */
	leftovers: { path: string; kind: "file" | "folder" }[];
}

/**
 * Where the sandbox's /proc comes from. `"own"` mounts a fresh one for its PID namespace. `"inherited"` keeps the
 * host's, which the read-only bind of / leaves read-only, for hosts where the kernel refuses a fresh one.
 */
export type ProcMount = "own" | "inherited";

/** The sandbox's own /dev and /proc, which the host's must never take the place of. */
const OWN_MOUNTS = [
	{ flag: "--dev", path: "/dev" },
	{ flag: "--proc", path: "/proc" },
];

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

/** Whether making `path` writable would make /proc, or part of it, writable. */
export function takesInProc(path: string): boolean {
	return isInside("/proc", path) || isInside(path, "/proc");
}

/**
 * Bubblewrap arguments that give a command the reach `policy` describes. The command goes after them.
 * A later mount covers an earlier one, so every path is mounted after the folders above it.
 * With the host's /proc, a rule that would make /proc or a mount under it writable throws instead.
 */
export function planBubblewrap(
	policy: Policy,
	kindOf: (path: string) => PathKind,
	proc: ProcMount = "own",
): BubblewrapPlan {
	const ownMounts = proc === "own" ? OWN_MOUNTS : OWN_MOUNTS.filter((own) => own.path !== "/proc");
	const args = ["--ro-bind", "/", "/", "--dev", "/dev", "--unshare-pid"];
	if (proc === "own") args.push("--proc", "/proc");
	args.push("--die-with-parent");
	const leftovers: BubblewrapPlan["leftovers"] = [];
	if (!policy.network) args.push("--unshare-net");

	const hide = (path: string): void => {
		const kind = kindOf(path);
		if (kind === "file") args.push("--ro-bind", "/dev/null", path);
		if (kind === "folder") {
			const holdsOpened = policy.paths.some(
				(other) => other.mode !== "deny" && other.path !== path && isInside(other.path, path),
			);
			args.push("--perms", holdsOpened ? "0111" : "0000", "--tmpfs", path);
		}
	};

	const mount = ({ path, mode, locked }: PathRule): void => {
		if (locked && mode !== "write" && kindOf(path) === "missing") {
			let existing = dirname(path);
			while (existing !== "/" && kindOf(existing) === "missing") existing = dirname(existing);
			if (modeAt(policy.paths, existing) !== "write") return;
			if (existing !== dirname(path) || kindOf(existing) !== "folder")
				throw new Error(`Cannot lock ${path} until its parent exists.`);
			if (mode === "deny") {
				args.push("--perms", "0000", "--tmpfs", path, "--remount-ro", path);
				leftovers.push({ path, kind: "folder" });
			}
			return;
		}
		if (locked && mode === "read") return;
		if (mode === "deny") return hide(path);
		if (OWN_MOUNTS.some((own) => own.path === path)) return;
		if (proc === "inherited" && mode === "write" && takesInProc(path)) {
			throw new Error(
				`${path} cannot be writable in the sandbox on this machine, because that would make /proc writable. The kernel here refuses the sandbox a /proc of its own, so it keeps the host's, read-only.`,
			);
		}

		args.push(mode === "write" ? "--bind-try" : "--ro-bind-try", path, path);
		for (const own of ownMounts) if (isInside(own.path, path)) args.push(own.flag, own.path);
	};

	/** Keeps a protected path read-only. A hidden one is left hidden, since binding it would bring its contents back. */
	const protect = ({ path, placeholder, except }: ProtectedPath): void => {
		if (
			ownMounts.some(
				(own) =>
					isInside(path, own.path) &&
					!policy.paths.some(
						(r) => r.path !== own.path && isInside(r.path, own.path) && isInside(path, r.path) && r.mode !== "deny",
					),
			)
		)
			return;
		if (kindOf(path) === "missing") {
			const creatable = kindOf(dirname(path)) === "folder" && modeAt(policy.paths, dirname(path)) === "write";
			if (placeholder !== "none" && creatable) {
				// Something empty and read-only in its place, so the command cannot create the path either.
				args.push(
					...(placeholder === "folder" ? ["--tmpfs", path, "--remount-ro", path] : ["--ro-bind", "/dev/null", path]),
				);
				leftovers.push({ path, kind: placeholder });
			}
			return;
		}
		if (modeAt(policy.paths, path) === "deny") return;

		args.push("--ro-bind", path, path);
		for (const own of ownMounts) if (isInside(own.path, path)) args.push(own.flag, own.path);
		if (except !== undefined && modeAt(policy.paths, except) !== "deny") {
			args.push(
				modeAt(policy.paths, except) === "write" && !isProtected(except, policy.readOnly)
					? "--bind-try"
					: "--ro-bind-try",
				except,
				except,
			);
		}
	};

	const steps = shallowFirst([
		...policy.paths.map((rule) => ({ path: rule.path, apply: () => mount(rule) })),
		...policy.readOnly.map((kept) => ({ path: kept.path, apply: () => protect(kept) })),
	]);
	for (const step of steps) step.apply();

	return { args, leftovers };
}
