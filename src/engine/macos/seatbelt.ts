import { dirname } from "node:path";
import { isInside, type Policy, shallowFirst } from "../policy.ts";

/**
 * The Mach services every sandboxed command may look up: user and group names, group membership, file watching,
 * and the process list `pgrep` reads. The profile denies all the others, because a service runs outside the
 * sandbox and can act there for the command: LaunchServices starts programs for `open`, the pasteboard holds
 * the user's clipboard, and the security server hands out keychain secrets.
 */
const SERVICES = [
	"com.apple.system.opendirectoryd.libinfo",
	"com.apple.system.opendirectoryd.membership",
	"com.apple.FSEvents",
	"com.apple.sysmond",
];

/** The services a command with network access may look up as well: certificate checks, and DNS and proxy settings. */
const NETWORK_SERVICES = [
	"com.apple.trustd.agent",
	"com.apple.SystemConfiguration.DNSConfiguration",
	"com.apple.SystemConfiguration.configd",
];

/**
 * The devices a command writes to as a matter of course, such as /dev/null. A rule or a protection for a folder
 * above them leaves them as they are, and only one that names them changes them.
 */
const DEVICES = "/dev";

/**
 * A `sandbox-exec` profile that gives a command the reach `policy` describes. Later rules win over earlier ones,
 * so every path is named after the folders above it, and the protected paths last.
 * Seatbelt matches a path as it is spelled at the time of the call, so a folder above a path a command cannot
 * write must stay where it is: once moved, everything in it would be reached under a path no rule names.
 */
export function seatbeltProfile(policy: Policy): string {
	const subpath = (path: string): string => `(subpath ${quote(path)})`;
	const denyWrite = (path: string, except?: string): string => {
		const left = [
			...(except === undefined ? [] : [except]),
			...(path !== DEVICES && isInside(DEVICES, path) ? [DEVICES] : []),
		];
		if (left.length === 0) return `(deny file-write* ${subpath(path)})`;
		return `(deny file-write* (require-all ${subpath(path)} ${left.map((out) => `(require-not ${subpath(out)})`).join(" ")}))`;
	};

	const services = policy.network ? [...SERVICES, ...NETWORK_SERVICES] : SERVICES;
	const rules = shallowFirst(policy.paths);
	const fixed = [...rules.filter((rule) => rule.mode !== "write"), ...policy.readOnly].map((entry) => entry.path);
	const held = [...new Set(fixed.flatMap(foldersAbove))];

	return [
		"(version 1)",
		"(allow default)",
		"(deny mach-lookup)",
		`(allow mach-lookup ${services.map((name) => `(global-name ${quote(name)})`).join(" ")})`,
		"(deny appleevent-send)",
		...(policy.network ? [] : ["(deny network*)"]),
		"(deny file-write*)",
		`(allow file-write* ${subpath(DEVICES)})`,
		...rules.flatMap(({ path, mode }) => [
			`(${mode === "deny" ? "deny" : "allow"} file-read* ${subpath(path)})`,
			mode === "write" ? `(allow file-write* ${subpath(path)})` : denyWrite(path),
		]),
		...policy.readOnly.map(({ path, except }) => denyWrite(path, except)),
		...(held.length > 0
			? [`(deny file-write-unlink ${held.map((path) => `(literal ${quote(path)})`).join(" ")})`]
			: []),
	].join("\n");
}

function foldersAbove(path: string): string[] {
	const parent = dirname(path);
	return parent === dirname(parent) ? [] : [parent, ...foldersAbove(parent)];
}

function quote(text: string): string {
	return `"${text.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}
