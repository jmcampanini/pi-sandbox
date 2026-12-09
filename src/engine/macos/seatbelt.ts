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

/** The devices a command writes to as a matter of course, such as /dev/null. No protected path takes them away. */
const DEVICES = "/dev";

/**
 * A `sandbox-exec` profile that gives a command the reach `policy` describes. Later rules win over earlier ones,
 * so every path is named after the folders above it, and the protected paths last.
 * Seatbelt matches a path as it is spelled at the time of the call, so a folder above a path a command cannot
 * write must stay where it is: once moved, everything in it would be reached under a path no rule names.
 */
export function seatbeltProfile(policy: Policy): string {
	const subpath = (path: string): string => `(subpath ${quote(path)})`;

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
			`(${mode === "write" ? "allow" : "deny"} file-write* ${subpath(path)})`,
		]),
		...policy.readOnly.flatMap(({ path, except }) => {
			if (path === DEVICES) return [];
			const left = [...(except === undefined ? [] : [except]), ...(isInside(DEVICES, path) ? [DEVICES] : [])];
			return left.length === 0
				? [`(deny file-write* ${subpath(path)})`]
				: [
						`(deny file-write* (require-all ${subpath(path)} ${left.map((out) => `(require-not ${subpath(out)})`).join(" ")}))`,
					];
		}),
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
