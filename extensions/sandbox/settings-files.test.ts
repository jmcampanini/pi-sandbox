import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { settingsFileProblem } from "./settings-files.ts";

describe("settingsFileProblem", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) {
			chmodSync(dir, 0o755);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	function fileHolding(text: string | undefined): string {
		const dir = mkdtempSync(join(tmpdir(), "sandbox-settings-"));
		dirs.push(dir);
		const file = join(dir, "settings.json");
		if (text !== undefined) writeFileSync(file, text);
		return file;
	}

	it("finds nothing wrong with files Pi loads: missing, empty, an object, an object after a byte order mark", () => {
		const files = [fileHolding(undefined), fileHolding(""), fileHolding('{ "sandbox": {} }'), fileHolding("\uFEFF{}")];

		expect(settingsFileProblem(files)).toBeUndefined();
	});

	it("reads a file linked to /dev/null as empty, as Pi does", () => {
		const file = fileHolding(undefined);
		symlinkSync("/dev/null", file);

		expect(settingsFileProblem([file])).toBeUndefined();
	});

	it("names a file whose lock Pi cannot make because a file has the lock's name", () => {
		const file = fileHolding("{}");
		writeFileSync(`${file}.lock`, "");

		expect(settingsFileProblem([file])).toBe(
			`Pi cannot load ${file}, so it uses nothing in it (${file}.lock is in the way of Pi's lock)`,
		);
	});

	it("names a file that is not JSON", () => {
		const file = fileHolding('{ "sandbox": { "stages": [], } }');

		expect(settingsFileProblem([fileHolding("{}"), file])).toContain(
			`Pi cannot load ${file}, so it uses nothing in it (`,
		);
	});

	it("names a file that holds JSON other than an object", () => {
		const file = fileHolding("null");

		expect(settingsFileProblem([file])).toBe(
			`Pi cannot load ${file}, so it uses nothing in it (it does not hold a JSON object)`,
		);
	});

	it.skipIf(process.getuid?.() === 0)("names a file in a folder Pi cannot put its lock in", () => {
		const file = fileHolding("{}");
		chmodSync(join(file, ".."), 0o555);

		expect(settingsFileProblem([file])).toContain(`Pi cannot load ${file}, so it uses nothing in it (EACCES`);
	});

	it("names a pipe where the file should be, without waiting on it", () => {
		const file = fileHolding(undefined);
		execFileSync("mkfifo", [file]);

		expect(settingsFileProblem([file])).toBe(
			`Pi cannot load ${file}, so it uses nothing in it (it is not a regular file)`,
		);
	});

	it("names a folder where the file should be", () => {
		const file = fileHolding(undefined);
		mkdirSync(file);

		expect(settingsFileProblem([file])).toContain(`Pi cannot load ${file}, so it uses nothing in it (`);
	});
});
