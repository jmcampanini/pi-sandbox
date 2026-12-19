import { dirname } from "node:path";
import { type EffectivePolicy, modeAt, shallowFirst } from "../policy.ts";

const RESOLVER = "/private/var/run/mDNSResponder";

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
 * A `sandbox-exec` profile that gives a command the reach `policy` describes. Later rules win over earlier ones,
 * so every path is named after the folders above it, and the `kept` programs, which the sandbox itself runs, last.
 * Seatbelt matches a path as it is spelled at the time of the call, so a folder above a path a command cannot
 * write must stay where it is: once moved, everything in it would be reached under a path no rule names.
 */
export function seatbeltProfile(policy: EffectivePolicy, kept: readonly string[]): string {
	const subpath = (path: string): string => `(subpath ${quote(path)})`;

	const services = policy.network ? [...SERVICES, ...NETWORK_SERVICES] : SERVICES;
	const rules = shallowFirst(policy.permissions);
	const fixed = [...rules.filter((rule) => rule.mode !== "write").map((rule) => rule.path), ...kept];
	const held = [...new Set(fixed.flatMap(foldersAbove))];
	const ancestors = new Set(rules.flatMap(({ path, mode }) => (mode === "deny" ? [] : foldersAbove(path))));
	const hidden = [...ancestors].filter((path) => modeAt(rules, path) === "deny");
	const literal = (path: string): string => `(literal ${quote(path)})`;

	return [
		"(version 1)",
		"(allow default)",
		"(deny mach-lookup)",
		`(allow mach-lookup ${services.map((name) => `(global-name ${quote(name)})`).join(" ")})`,
		"(deny appleevent-send)",
		"(deny signal)",
		"(allow signal (target same-sandbox))",
		"(deny network*)",
		...(policy.network ? ["(allow network* (local ip) (remote ip))"] : []),
		...(policy.network && !policy.unixSockets && modeAt(rules, RESOLVER) !== "deny"
			? [`(allow network-outbound (remote unix-socket (path-literal "${RESOLVER}")))`]
			: []),
		...(policy.unixSockets
			? [
					"(allow system-socket (socket-domain AF_UNIX))",
					"(allow network-bind (local unix-socket))",
					"(allow network-outbound (remote unix-socket))",
				]
			: []),
		"(deny file-write*)",
		`(allow file-write* ${subpath("/dev")})`,
		...rules.flatMap(({ path, mode }) => [
			`(${mode === "deny" ? "deny" : "allow"} file-read* ${subpath(path)})`,
			`(${mode === "write" ? "allow" : "deny"} file-write* ${subpath(path)})`,
			...(policy.unixSockets
				? [`(${mode === "deny" ? "deny" : "allow"} network-outbound (remote unix-socket ${subpath(path)}))`]
				: []),
		]),
		...(hidden.length > 0 ? [`(allow file-read-metadata ${hidden.map(literal).join(" ")})`] : []),
		...kept.map((path) => `(deny file-write* ${subpath(path)})`),
		...(held.length > 0 ? [`(deny file-write-unlink ${held.map(literal).join(" ")})`] : []),
	].join("\n");
}

function foldersAbove(path: string): string[] {
	const parent = dirname(path);
	return parent === dirname(parent) ? [] : [parent, ...foldersAbove(parent)];
}

function quote(text: string): string {
	return `"${text.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}
