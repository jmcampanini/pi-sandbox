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
export function blockHint(output: string, sandbox: { network: boolean }): string | undefined {
	if (FILE_SIGNS.some((sign) => sign.test(output))) return "This looks like a sandbox block.";
	if (!sandbox.network && NETWORK_SIGNS.some((sign) => sign.test(output)))
		return "This looks like a sandbox block on the network.";
	return undefined;
}
