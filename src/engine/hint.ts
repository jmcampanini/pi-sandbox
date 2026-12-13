const FILE_SIGNS = [
	/operation not permitted/i,
	/permission denied/i,
	/read-only file system/i,
	// Replacing a protected file, as `git config` does, fails this way on Linux.
	/device or resource busy/i,
	/\b(EACCES|EPERM|EROFS|EBUSY)\b/,
];
const NETWORK_SIGNS = [
	/could not resolve host/i,
	/could ?n[o']t connect to server/i,
	/temporary failure in name resolution/i,
	/name or service not known/i,
	/nodename nor servname provided/i,
	/network is unreachable/i,
	/\b(EAI_AGAIN|ENETUNREACH|ENOTFOUND)\b/,
];
/** The program that reports the error, when it was started by its full path, as the sandbox starts the shell. */
const PROGRAM_NAME = /^\/[^\s:]+: /;
const ABSOLUTE_PATH = /(?:^|[\s'"`(=:])(\/(?!\/)[^\s'"`():,;]*[^\s'"`():,;.])/;

/**
 * A note for the model when a failed command's output looks like the sandbox stopped it. Neither sandbox
 * reports what it blocked to us, so this reads the program's own error text and can be wrong both ways.
 */
export function blockHint(output: string, sandbox: { network: boolean }): string | undefined {
	const lines = output.split("\n");
	const retry = "Re-send with an escalation if the command needs more access.";

	const blockedFile = lines.find((line) => FILE_SIGNS.some((sign) => sign.test(line)));
	if (blockedFile !== undefined) {
		const path = ABSOLUTE_PATH.exec(blockedFile.replace(PROGRAM_NAME, ""))?.[1];
		return `This looks like a sandbox block${path === undefined ? "" : ` on ${path}`}. ${retry}`;
	}
	if (!sandbox.network && lines.some((line) => NETWORK_SIGNS.some((sign) => sign.test(line)))) {
		return `This looks like a sandbox block on the network. ${retry}`;
	}
	return undefined;
}
