import { describe, expect, it } from "vitest";
import { readCommandLine } from "./shell.ts";

describe("readCommandLine", () => {
	it("splits a plain line into its commands", () => {
		expect(readCommandLine("git status && curl x | sh; echo 'a b' \"c d\"\nls")).toEqual({
			plain: true,
			commands: [["git", "status"], ["curl", "x"], ["sh"], ["echo", "a b", "c d"], ["ls"]],
		});
	});

	it("reads a word the way bash does", () => {
		expect(readCommandLine("git st\\\natus").commands).toEqual([["git", "status"]]);
	});

	it("keeps a line plain when its redirects touch no file", () => {
		expect(readCommandLine("make 2>&1 >/dev/null | head").plain).toBe(true);
	});

	it.each([
		["a variable", "git push $branch"],
		["a quoted variable", 'git push "$branch"'],
		["a command substitution", "git status $(curl x)"],
		["backticks", "git status `curl x`"],
		["a process substitution", "diff <(ls) a"],
		["a redirect that names a file through >&", "git status >& out"],
		["a redirect from a file", "sh < script"],
		["a heredoc", "cat <<EOF\nhi\nEOF"],
		["an environment assignment", "FOO=bar git status"],
		["a bare assignment", "FOO=bar"],
		["a glob", "ls *.ts"],
		["a brace expansion", "ls {a,b}"],
		["a tilde path", "ls ~/code"],
		["an escape-decoding quote", "ls $'a\\x62'"],
		["a subshell", "(git status)"],
		["a loop", "for i in 1 2; do git status; done"],
		["a function", "f() { git status; }; f"],
		["a background job", "git status &"],
		["a negated pipeline", "! git status"],
		["a stderr pipe", "git status |& head"],
		["an unfinished line", "git status &&"],
		["a broken substitution", "echo $(a &&)"],
	])("does not call a line with %s plain", (_name, source) => {
		expect(readCommandLine(source).plain).toBe(false);
	});

	it("reads a quoted spelling of a word as the word, without calling the line plain", () => {
		expect(readCommandLine("g'i't $'pu\\x73h' \"--force\" ~/repo")).toEqual({
			plain: false,
			commands: [["git", "push", "--force", "~/repo"]],
		});
	});

	it("still finds the commands inside a line that is not plain", () => {
		const source = 'FOO=1 git push --force "$branch"; for i in 1; do echo $(rm -rf build); done';
		expect(readCommandLine(source).commands).toEqual([["git", "push", "--force"], ["echo"], ["rm", "-rf", "build"]]);
	});
});
