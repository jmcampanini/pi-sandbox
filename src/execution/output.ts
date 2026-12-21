import type { ExecutionOptions, Operation, Output } from "./operations.ts";

const HALF = 512 * 1024;

function capture(send: ((chunk: Buffer) => void) | undefined, complete = false) {
	const head: Buffer[] = [];
	let tail: Buffer | undefined;
	let bytes = 0;
	const write = (chunk: Buffer) => {
		const keep = complete ? chunk.length : Math.min(chunk.length, Math.max(0, HALF - bytes));
		if (keep > 0) head.push(Buffer.from(chunk.subarray(0, keep)));
		bytes += chunk.length;
		if (keep < chunk.length) {
			tail ??= Buffer.alloc(HALF);
			const end = chunk.subarray(Math.max(keep, chunk.length - HALF));
			const offset = (bytes - end.length) % HALF;
			const copied = end.copy(tail, offset);
			end.copy(tail, 0, copied);
		}
		send?.(chunk);
	};
	const value = () => {
		if (!tail) return Buffer.concat(head);
		if (bytes <= 2 * HALF) return Buffer.concat([...head, tail.subarray(0, bytes - HALF)]);
		const oldest = bytes % HALF;
		return Buffer.concat([...head, tail.subarray(oldest), tail.subarray(0, oldest)]);
	};
	return {
		write,
		value,
		get bytes() {
			return bytes;
		},
	};
}

export function captureOutput(options: ExecutionOptions, kind: Operation["kind"]) {
	const out = capture(options.onOutput, kind === "read");
	const err = capture(kind === "run" ? options.onErrorOutput : undefined);
	return {
		onOutput: out.write,
		onErrorOutput: err.write,
		result(): Output {
			const stdout = out.value();
			const stderr = err.value();
			return {
				stdout,
				stderr,
				stdoutBytes: out.bytes,
				stderrBytes: err.bytes,
				stdoutTruncated: out.bytes > stdout.length,
				stderrTruncated: err.bytes > stderr.length,
			};
		},
	};
}
