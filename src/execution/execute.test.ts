import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { executeOperation, prepareOperation } from "./execute.ts";
import type { ExecutionOptions, Operation } from "./operations.ts";

let project: string;

beforeEach(() => {
	project = realpathSync(mkdtempSync(join(tmpdir(), "execution-")));
});

afterEach(() => {
	rmSync(project, { recursive: true, force: true });
});

const command = (script: string): Operation => ({ kind: "run", argv: ["/bin/sh", "-c", script], cwd: project });

function execute(operation: Operation, options?: ExecutionOptions) {
	const {
		argv: [file, ...args],
	} = prepareOperation(operation);
	return executeOperation(operation, { file, args, inputs: [] }, options);
}

it("streams both complete command outputs and keeps the first and last 512 KiB of each", async () => {
	const head = Buffer.alloc(524288, 0x41);
	const tail = Buffer.alloc(524288, 0x42);
	const full = Buffer.concat([head, Buffer.alloc(700001, 0x43), tail]);
	writeFileSync(join(project, "large"), full);
	const stdout: Buffer[] = [];
	const stderr: Buffer[] = [];
	const result = await execute(command("cat large; printf x >&2; cat large >&2"), {
		onOutput: (chunk) => stdout.push(chunk),
		onErrorOutput: (chunk) => stderr.push(chunk),
	});
	expect(Buffer.concat(stdout).equals(full)).toBe(true);
	expect(Buffer.concat(stderr).equals(Buffer.concat([Buffer.from("x"), full]))).toBe(true);
	expect(result).toMatchObject({
		status: "completed",
		exitCode: 0,
		stdoutBytes: 1748577,
		stderrBytes: 1748578,
		stdoutTruncated: true,
		stderrTruncated: true,
	});
	if (result.status !== "completed") throw Error(result.status);
	expect(Buffer.concat([head, tail]).equals(result.stdout)).toBe(true);
	expect(Buffer.concat([Buffer.from("x"), head.subarray(1), tail]).equals(result.stderr)).toBe(true);
});

it("keeps every byte through the exact command output limit, including a partially filled tail", async () => {
	const full = Buffer.concat([Buffer.alloc(524288, 65), Buffer.alloc(524288, 66)]);
	const partial = Buffer.concat([Buffer.alloc(524288, 67), Buffer.of(0xff)]);
	writeFileSync(join(project, "full"), full);
	writeFileSync(join(project, "partial"), partial);
	const result = await execute(command("cat full; cat partial >&2"));
	expect(result).toMatchObject({
		status: "completed",
		exitCode: 0,
		stdoutBytes: 1_048_576,
		stderrBytes: 524_289,
		stdoutTruncated: false,
		stderrTruncated: false,
	});
	if (result.status !== "completed") throw Error(result.status);
	expect(full.equals(result.stdout)).toBe(true);
	expect(partial.equals(result.stderr)).toBe(true);
});

it("returns the entire file when streaming a large read", async () => {
	const path = join(project, "large");
	const content = Buffer.alloc(1_048_577, 0xff);
	writeFileSync(path, content);
	const chunks: Buffer[] = [];
	const result = await execute(
		{ kind: "read", path },
		{
			onOutput: (chunk) => chunks.push(chunk),
		},
	);
	expect(result).toMatchObject({ status: "completed", stdoutBytes: 1_048_577, stdoutTruncated: false });
	if (result.status !== "completed") throw Error(result.status);
	expect(content.equals(result.stdout)).toBe(true);
	expect(content.equals(Buffer.concat(chunks))).toBe(true);
});

it("treats file contents as data and keeps command environment settings out of the helper", async () => {
	const path = join(project, "reader's notes");
	const content = Buffer.from("process.exit(1);\n'\0`$HOME");
	const result = await execute({ kind: "write", path, content }, { env: { NODE_OPTIONS: "--unknown-option" } });
	expect(result).toMatchObject({ status: "completed", exitCode: 0 });
	expect(readFileSync(path)).toEqual(content);
});

it("does not block if a FIFO appears after a write was prepared", async () => {
	const path = join(project, "new");
	const operation = { kind: "write", path, content: Buffer.from("data") } as const;
	const {
		argv: [file, ...args],
	} = prepareOperation(operation);
	execFileSync("mkfifo", [path]);
	const result = await executeOperation(operation, { file, args, inputs: [] }, { timeoutSeconds: 2 });
	expect(result).toMatchObject({ status: "failed", reason: { code: "filesystem", path, causeCode: "ENXIO" } });
});

it("returns no bytes when the parent of a prepared read becomes a link", async () => {
	const folder = join(project, "folder");
	mkdirSync(folder);
	const operation = { kind: "read", path: join(folder, "notes") } as const;
	writeFileSync(operation.path, "original");
	const {
		argv: [file, ...args],
	} = prepareOperation(operation);
	renameSync(folder, join(project, "old"));
	writeFileSync(join(project, "notes"), "different");
	symlinkSync(project, folder);
	const chunks: Buffer[] = [];
	const result = await executeOperation(
		operation,
		{ file, args, inputs: [] },
		{
			onOutput: (chunk) => chunks.push(chunk),
		},
	);
	expect(result).toMatchObject({ status: "failed", reason: { path: operation.path, causeCode: "ELOOP" } });
	expect(chunks).toEqual([]);
});

it.each(["timed-out", "cancelled"] as const)("keeps partial output when %s", async (status) => {
	const controller = new AbortController();
	const result = await execute(command("printf partial; sleep 60"), {
		signal: controller.signal,
		timeoutSeconds: 0.75,
		onOutput: () => {
			if (status === "cancelled") controller.abort();
		},
	});
	expect(result).toEqual({
		status,
		stdout: Buffer.from("partial"),
		stdoutBytes: 7,
		stdoutTruncated: false,
		stderr: Buffer.alloc(0),
		stderrBytes: 0,
		stderrTruncated: false,
	});
});

it("starts nothing for a call already cancelled or given an invalid timeout", async () => {
	const op = command("touch unexpected");
	const cancelled = await execute(op, { signal: AbortSignal.abort() });
	expect(cancelled).toMatchObject({ status: "cancelled", stdoutBytes: 0, stderrBytes: 0 });
	for (const timeoutSeconds of [0, -1, NaN, Infinity, 2_147_484]) {
		const result = await execute(op, { timeoutSeconds });
		expect(result).toMatchObject({ status: "failed", reason: { code: "invalid_operation" } });
	}
	expect(existsSync(join(project, "unexpected"))).toBe(false);
});
