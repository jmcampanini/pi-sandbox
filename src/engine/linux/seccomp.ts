const AF_UNIX = 1;
const SOCK_STREAM = 1;
const SOCK_SEQPACKET = 5;
const SOCKET_TYPE_BITS = 0xf;
const EPERM = 1;
const ENOSYS = 38;
const X32_SYSCALL_BIT = 0x40000000;

/** Audit architecture value and syscall numbers the filter needs, per `process.arch`. */
const ARCHITECTURES: Partial<
	Record<NodeJS.Architecture, { audit: number; socket: number; socketpair: number; ioUringSetup: number }>
> = {
	x64: { audit: 0xc000003e, socket: 41, socketpair: 53, ioUringSetup: 425 },
	arm64: { audit: 0xc00000b7, socket: 198, socketpair: 199, ioUringSetup: 425 },
};

const LOAD = 0x20;
const AND = 0x54;
const IF_EQUAL = 0x15;
const IF_AT_LEAST = 0x35;
const RETURN = 0x06;
const ALLOW = 0x7fff0000;
const KILL_PROCESS = 0x80000000;
const FAIL_WITH = 0x00050000;
/** Byte offsets into the kernel's `seccomp_data`, on a little-endian machine. */
const SYSCALL_NUMBER = 0;
const ARCHITECTURE = 4;
const FIRST_ARGUMENT = 16;
const SECOND_ARGUMENT = 24;

/** One instruction. A jump names the labels it goes to; `next` falls through. */
type Step = { label?: string; code: number; value: number; yes?: string; no?: string };

/**
 * A seccomp program for Bubblewrap's `--seccomp`, or undefined when this architecture has none. It kills a call
 * made under another architecture's numbers, which the rules below would not recognise, and refuses io_uring,
 * which makes calls no filter sees.
 *
 * Without `unixSockets` it also keeps a command away from Unix sockets. A read-only mount does not stop a
 * connection to a socket file, and services that listen on one, such as the user's systemd and D-Bus, would run
 * commands outside the sandbox. `socket` may not open a Unix socket. `socketpair` may make only the connected
 * kinds, stream and seqpacket, which programs use to talk to their own children: a datagram socket, which is also
 * what a raw one becomes, can be pointed at a socket file after it is made.
 */
export function seccompFilter(arch: NodeJS.Architecture, unixSockets: boolean): Buffer | undefined {
	const target = ARCHITECTURES[arch];
	if (target === undefined) return undefined;

	const everyCall: Step[] = [
		{ code: LOAD, value: ARCHITECTURE },
		{ code: IF_EQUAL, value: target.audit, yes: "known architecture", no: "next" },
		{ code: RETURN, value: KILL_PROCESS },
		{ label: "known architecture", code: LOAD, value: SYSCALL_NUMBER },
		{ code: IF_AT_LEAST, value: X32_SYSCALL_BIT, yes: "next", no: "native call" },
		{ code: RETURN, value: KILL_PROCESS },
		{ label: "native call", code: IF_EQUAL, value: target.ioUringSetup, yes: "next", no: "not io_uring" },
		{ code: RETURN, value: FAIL_WITH | ENOSYS },
	];
	if (unixSockets) return assemble([...everyCall, { label: "not io_uring", code: RETURN, value: ALLOW }]);

	return assemble([
		...everyCall,
		{ label: "not io_uring", code: IF_EQUAL, value: target.socket, yes: "next", no: "not socket" },
		{ code: LOAD, value: FIRST_ARGUMENT },
		{ code: IF_EQUAL, value: AF_UNIX, yes: "refuse", no: "allow" },
		{ label: "not socket", code: IF_EQUAL, value: target.socketpair, yes: "next", no: "allow" },
		{ code: LOAD, value: FIRST_ARGUMENT },
		{ code: IF_EQUAL, value: AF_UNIX, yes: "next", no: "allow" },
		{ code: LOAD, value: SECOND_ARGUMENT },
		{ code: AND, value: SOCKET_TYPE_BITS },
		{ code: IF_EQUAL, value: SOCK_STREAM, yes: "allow", no: "next" },
		{ code: IF_EQUAL, value: SOCK_SEQPACKET, yes: "allow", no: "next" },
		{ label: "refuse", code: RETURN, value: FAIL_WITH | EPERM },
		{ label: "allow", code: RETURN, value: ALLOW },
	]);
}

function assemble(steps: readonly Step[]): Buffer {
	const bytes = Buffer.alloc(steps.length * 8);
	const distance = (from: number, label: string | undefined): number => {
		if (label === undefined || label === "next") return 0;
		const to = steps.findIndex((step) => step.label === label);
		if (to <= from) throw new Error(`seccomp jump to "${label}" does not go forward`);
		return to - from - 1;
	};

	steps.forEach((step, index) => {
		bytes.writeUInt16LE(step.code, index * 8);
		bytes.writeUInt8(distance(index, step.yes), index * 8 + 2);
		bytes.writeUInt8(distance(index, step.no), index * 8 + 3);
		bytes.writeUInt32LE(step.value >>> 0, index * 8 + 4);
	});
	return bytes;
}
