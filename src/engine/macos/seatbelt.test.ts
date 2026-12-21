import { describe, expect, it } from "vitest";
import type { EffectivePolicy } from "../policy.ts";
import { seatbeltProfile } from "./seatbelt.ts";

const SERVICES =
	'(global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.system.opendirectoryd.membership") (global-name "com.apple.FSEvents") (global-name "com.apple.sysmond")';
const NETWORK_SERVICES =
	'(global-name "com.apple.trustd.agent") (global-name "com.apple.SystemConfiguration.DNSConfiguration") (global-name "com.apple.SystemConfiguration.configd")';
const head = (services: string) => [
	"(version 1)",
	"(allow default)",
	"(deny mach-lookup)",
	`(allow mach-lookup ${services})`,
	"(deny appleevent-send)",
	"(deny signal)",
	"(allow signal (target same-sandbox))",
	"(deny network*)",
];
const IP_NETWORK = ["(allow network* (local ip) (remote ip))"];
const FILES = ["(deny file-write*)", '(allow file-write* (subpath "/dev"))'];
const CLOSED: EffectivePolicy = { network: false, unixSockets: false, permissions: [] };

describe("seatbeltProfile", () => {
	it("denies the network, signals to other programs, every write except the writable paths, and every Mach service except a few", () => {
		const profile = seatbeltProfile(
			{
				...CLOSED,
				permissions: [
					{ path: "/repo", mode: "write" },
					{ path: "/private/tmp", mode: "write" },
				],
			},
			[],
		);

		expect(profile.split("\n")).toEqual([
			...head(SERVICES),
			...FILES,
			'(allow file-read* (subpath "/repo"))',
			'(allow file-write* (subpath "/repo"))',
			'(allow file-read* (subpath "/private/tmp"))',
			'(allow file-write* (subpath "/private/tmp"))',
		]);
	});

	it("allows more Mach services with network access, and names a path after every folder above it, with its own programs last", () => {
		const profile = seatbeltProfile(
			{
				network: true,
				unixSockets: false,
				permissions: [
					{ path: "/Users/me/.ssh/known_hosts", mode: "write" },
					{ path: "/Users/me/.ssh/config", mode: "read" },
					{ path: "/Users/me/.ssh", mode: "deny" },
					{ path: "/repo", mode: "write" },
				],
			},
			["/repo/tools/node"],
		);

		expect(profile.split("\n")).toEqual([
			...head(`${SERVICES} ${NETWORK_SERVICES}`),
			...IP_NETWORK,
			'(allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))',
			...FILES,
			'(allow file-read* (subpath "/repo"))',
			'(allow file-write* (subpath "/repo"))',
			'(deny file-read* (subpath "/Users/me/.ssh"))',
			'(deny file-write* (subpath "/Users/me/.ssh"))',
			'(allow file-read* (subpath "/Users/me/.ssh/config"))',
			'(deny file-write* (subpath "/Users/me/.ssh/config"))',
			'(allow file-read* (subpath "/Users/me/.ssh/known_hosts"))',
			'(allow file-write* (subpath "/Users/me/.ssh/known_hosts"))',
			'(allow file-read-metadata (literal "/Users/me/.ssh"))',
			'(deny file-write* (subpath "/repo/tools/node"))',
			'(deny file-write-unlink (literal "/Users/me") (literal "/Users") (literal "/Users/me/.ssh") (literal "/repo/tools") (literal "/repo"))',
		]);
	});

	it("allows metadata only at hidden ancestors of visible paths", () => {
		const profile = seatbeltProfile(
			{
				...CLOSED,
				permissions: [
					{ path: "/home", mode: "deny" },
					{ path: "/home/code/project", mode: "write" },
					{ path: "/home/docs/note", mode: "read" },
					{ path: "/home/hidden/data", mode: "deny" },
				],
			},
			[],
		);
		expect(profile.split("\n").filter((line) => line.includes("file-read-metadata"))).toEqual([
			'(allow file-read-metadata (literal "/home/docs") (literal "/home") (literal "/home/code"))',
		]);
	});

	it("keeps an explicitly hidden resolver closed even with IP networking", () => {
		const profile = seatbeltProfile(
			{ ...CLOSED, network: true, permissions: [{ path: "/private/var/run", mode: "deny" }] },
			[],
		);
		expect(profile).not.toContain("mDNSResponder");
	});

	it.each([true, false])("allows connections to visible Unix sockets, with network access %s", (network) => {
		const profile = seatbeltProfile(
			{
				network,
				unixSockets: true,
				permissions: [
					{ path: "/repo", mode: "write" },
					{ path: "/repo/.host", mode: "read" },
				],
			},
			[],
		);

		expect(profile.split("\n")).toEqual([
			...head(network ? `${SERVICES} ${NETWORK_SERVICES}` : SERVICES),
			...(network ? IP_NETWORK : []),
			"(allow system-socket (socket-domain AF_UNIX))",
			"(allow network-bind (local unix-socket))",
			"(allow network-outbound (remote unix-socket))",
			...FILES,
			'(allow file-read* (subpath "/repo"))',
			'(allow file-write* (subpath "/repo"))',
			'(allow network-outbound (remote unix-socket (subpath "/repo")))',
			'(allow file-read* (subpath "/repo/.host"))',
			'(deny file-write* (subpath "/repo/.host"))',
			'(allow network-outbound (remote unix-socket (subpath "/repo/.host")))',
			'(deny file-write-unlink (literal "/repo"))',
		]);
	});

	it("holds in place the folders above a path that can only be read, so moving one cannot make it writable", () => {
		const profile = seatbeltProfile(
			{
				...CLOSED,
				permissions: [
					{ path: "/repo", mode: "write" },
					{ path: "/repo/third-party/vendor", mode: "read" },
				],
			},
			[],
		);

		expect(profile.split("\n").at(-1)).toBe('(deny file-write-unlink (literal "/repo/third-party") (literal "/repo"))');
	});

	it("escapes quotes and backslashes in a path", () => {
		const profile = seatbeltProfile({ ...CLOSED, permissions: [{ path: '/a "b"\\c', mode: "write" }] }, []);

		expect(profile).toContain('(subpath "/a \\"b\\"\\\\c")');
	});
});
