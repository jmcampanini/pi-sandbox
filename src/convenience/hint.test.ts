import { describe, expect, it } from "vitest";
import { blockHint } from "./hint.ts";

describe("blockHint", () => {
	it.each([
		"npm error EACCES: permission denied, mkdir '/home/me/.npm/_cacache'",
		"cp: '/folder with spaces/file.': Operation not permitted",
		"/bin/bash: .pi/settings.json: Read-only file system",
		"error: could not write config file /repo/.git/config: Device or resource busy",
		"fatal: Permission denied",
	])("identifies a possible file block without guessing a path in %j", (line) => {
		expect(blockHint(`building\n${line}\ndone`, { network: false })).toBe("This looks like a sandbox block.");
	});
	it.each([
		"curl: (6) Could not resolve host: example.com",
		"curl: (7) Failed to connect to example.com:443 after 18 ms: Could not connect to server",
		"npm error code EAI_AGAIN\nnpm error request to https://registry.npmjs.org/vitest failed",
		"ssh: connect to host example.com port 22: Network is unreachable",
		"curl: (7) Failed to connect to 93.184.215.14 port 80 after 0 ms: Couldn't connect to server",
		"urllib.error.URLError: <urlopen error [Errno 8] nodename nor servname provided, or not known>",
	])("points at the network for %j", (output) => {
		expect(blockHint(output, { network: false })).toBe("This looks like a sandbox block on the network.");
	});

	it("does not blame the sandbox for a network error when the sandbox has the network", () => {
		expect(blockHint("curl: (6) Could not resolve host: example.com", { network: true })).toBeUndefined();
	});

	it("stays quiet for an ordinary failure", () => {
		expect(blockHint("FAIL src/a.test.ts\nexpected 1 to be 2", { network: false })).toBeUndefined();
	});
});
