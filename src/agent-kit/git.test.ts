import { execFileSync } from "node:child_process";
import {
	cpSync,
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
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createEngine, NO_GRANTS, type Grant, type PathRule, type Policy } from "../engine/index.ts";
import { checkAccess, execute } from "./calls.ts";
import { gitWorktree, type GitDirs } from "./git.ts";
import { type Action, type Approved, human, parseReview, resume, review, sandbox } from "./pipeline/index.ts";

/** Git with nothing of this machine's or this user's configuration, so a fixture is the same everywhere. */
const GIT_ENV = {
	PATH: process.env.PATH ?? "",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_SYSTEM: "/dev/null",
	GIT_AUTHOR_NAME: "Test",
	GIT_AUTHOR_EMAIL: "test@example.invalid",
	GIT_COMMITTER_NAME: "Test",
	GIT_COMMITTER_EMAIL: "test@example.invalid",
};

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function init(checkout: string): void {
	git(root, "init", "--quiet", "--template=", "--initial-branch=main", checkout);
	git(checkout, "commit", "--quiet", "--allow-empty", "--message=first");
	mkdirSync(join(checkout, ".git/hooks"));
}

/** Links a new checkout to `repo`, on a new branch. */
function addWorktree(checkout: string, branch: string): void {
	git(repo, "worktree", "add", "--quiet", "-b", branch, checkout);
}

/** Points `linked` at a copy of `repo`, as when the directory it shares has moved, and gives the copy. */
function repointAtCopy(): string {
	const second = join(root, "second");
	cpSync(repo, second, { recursive: true });
	writeFileSync(join(linked, ".git"), `gitdir: ${join(second, ".git/worktrees/linked")}\n`);
	return second;
}

const sorted = (rules: PathRule[]) => rules.toSorted((a, b) => (a.path < b.path ? -1 : 1));
const locked = (path: string): PathRule => ({ path, mode: "read", locked: true });
const hidden = (path: string): PathRule => ({ path, mode: "deny", locked: true });

function pointers(project: string, rule: typeof locked, name = "linked") {
	const directory = join(project, ".git/worktrees", name);
	return [rule(join(directory, "commondir")), rule(join(directory, "gitdir"))];
}

/** A denied Git directory, with its config, its hooks and the pointers of each worktree named hidden. */
function denied(project: string, ...worktrees: string[]): PathRule[] {
	return [
		{ path: join(project, ".git"), mode: "deny" },
		hidden(join(project, ".git/config")),
		hidden(join(project, ".git/hooks")),
		...worktrees.flatMap((name) => pointers(project, hidden, name)),
	];
}

/** The Git directories of a checkout linked to `project`. */
function linkedDirs(project: string, name = "linked"): GitDirs {
	return { gitDir: join(project, ".git/worktrees", name), commonDir: join(project, ".git") };
}

let root: string;
/** An ordinary checkout. */
let repo: string;
/** A checkout linked to `repo`, on the branch `side`. */
let linked: string;

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "sandbox-git-")));
	repo = join(root, "repo");
	linked = join(root, "linked");
	init(repo);
	addWorktree(linked, "side");
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("a pinned checkout", () => {
	it.each(["read", "write"] as const)(
		"gives the Git directory of an ordinary checkout the %s mode, with its config and hooks locked",
		(mode) => {
			const checkout = gitWorktree(repo);

			expect(checkout).toMatchObject({ gitDir: join(repo, ".git"), commonDir: join(repo, ".git") });
			expect(sorted(checkout.rules({ mode }))).toEqual([
				{ path: join(repo, ".git"), mode },
				locked(join(repo, ".git/config")),
				locked(join(repo, ".git/hooks")),
				...pointers(repo, locked),
			]);
			expect(checkout.moved()).toBeUndefined();
		},
	);

	it("gives a linked checkout the directory it shares, and locks each config and its .git file too", () => {
		writeFileSync(join(repo, ".git/config.worktree"), "");
		writeFileSync(join(repo, ".git/worktrees/linked/config.worktree"), "");

		const checkout = gitWorktree(linked);

		expect(checkout).toMatchObject(linkedDirs(repo));
		expect(sorted(checkout.rules({ mode: "write" }))).toEqual([
			locked(join(linked, ".git")),
			{ path: join(repo, ".git"), mode: "write" },
			locked(join(repo, ".git/config")),
			locked(join(repo, ".git/config.worktree")),
			locked(join(repo, ".git/hooks")),
			locked(join(repo, ".git/worktrees/linked/commondir")),
			locked(join(repo, ".git/worktrees/linked/config.worktree")),
			locked(join(repo, ".git/worktrees/linked/gitdir")),
		]);
		expect(checkout.moved()).toBeUndefined();
	});

	it("locks existing per-worktree configuration even from another checkout", () => {
		addWorktree(join(root, "other"), "other");
		const config = join(repo, ".git/worktrees/other/config.worktree");
		writeFileSync(config, "");
		for (const project of [repo, linked]) {
			expect(gitWorktree(project).rules({ mode: "write" })).toContainEqual(locked(config));
		}
	});

	it("reads pointers that are relative to the file that holds them", () => {
		writeFileSync(join(linked, ".git"), "gitdir: ../repo/.git/worktrees/linked\n");
		writeFileSync(join(repo, ".git/worktrees/linked/gitdir"), "../../../../linked/.git\n");

		expect(gitWorktree(linked)).toMatchObject(linkedDirs(repo));
	});

	it("looks again on every call, so a config that appears later is locked from then on", () => {
		const checkout = gitWorktree(repo);
		rmSync(join(repo, ".git/hooks"), { recursive: true });
		writeFileSync(join(repo, ".git/config.worktree"), "");

		expect(sorted(checkout.rules({ mode: "write" }))).toEqual([
			{ path: join(repo, ".git"), mode: "write" },
			locked(join(repo, ".git/config")),
			locked(join(repo, ".git/config.worktree")),
			...pointers(repo, locked),
		]);
	});

	it("takes no mode but read or write", () => {
		expect(() => gitWorktree(repo).rules({ mode: "deny" as "read" })).toThrow('"read" or "write"');
	});

	it.each<[string, () => string]>([
		[
			"a folder with no .git",
			() => {
				mkdirSync(join(root, "plain"));
				return join(root, "plain");
			},
		],
		[
			"a .git that is a link",
			() => {
				mkdirSync(join(root, "borrower"));
				symlinkSync(join(repo, ".git"), join(root, "borrower/.git"));
				return join(root, "borrower");
			},
		],
		[
			"a Git directory with no HEAD",
			() => {
				mkdirSync(join(root, "empty/.git"), { recursive: true });
				return join(root, "empty");
			},
		],
		[
			"a Git directory that borrows another",
			() => {
				writeFileSync(join(repo, ".git/commondir"), "../../linked\n");
				return repo;
			},
		],
		[
			"a project named through a link",
			() => {
				symlinkSync(repo, join(root, "alias"));
				return join(root, "alias");
			},
		],
		["a relative project", () => "repo"],
		[
			"a .git file that is no pointer",
			() => {
				writeFileSync(join(linked, ".git"), `${join(repo, ".git/worktrees/linked")}\n`);
				return linked;
			},
		],
		[
			"a .git file that names no path",
			() => {
				writeFileSync(join(linked, ".git"), "gitdir: \n");
				return linked;
			},
		],
		[
			"a .git file that leads to a Git directory of its own",
			() => {
				const apart = join(root, "apart");
				git(root, "init", "--quiet", "--template=", `--separate-git-dir=${join(root, "apart.git")}`, apart);
				return apart;
			},
		],
		[
			"a linked Git directory that names another checkout",
			() => {
				mkdirSync(join(root, "elsewhere"));
				writeFileSync(join(root, "elsewhere/.git"), `gitdir: ${join(repo, ".git/worktrees/linked")}\n`);
				return join(root, "elsewhere");
			},
		],
		[
			"a linked Git directory whose checkout is gone",
			() => {
				writeFileSync(join(repo, ".git/worktrees/linked/gitdir"), `${join(root, "removed/.git")}\n`);
				return linked;
			},
		],
		[
			"a linked Git directory outside the worktrees of the directory it shares",
			() => {
				writeFileSync(join(repo, ".git/worktrees/linked/commondir"), `${root}\n`);
				return linked;
			},
		],
	])("refuses %s", (_what, arrange) => {
		const project = arrange();

		expect(() => gitWorktree(project)).toThrow(`Cannot use ${project} as a Git checkout`);
	});

	it("builds no rules while a config or hooks is a link a command could replace", () => {
		const checkout = gitWorktree(repo);
		mkdirSync(join(root, "shared-hooks"));
		rmSync(join(repo, ".git/hooks"), { recursive: true });
		symlinkSync(join(root, "shared-hooks"), join(repo, ".git/hooks"));

		expect(() => checkout.rules({ mode: "write" })).toThrow(
			`leads through ${join(repo, ".git/hooks")}, a link a command could replace`,
		);
	});

	it("builds no rules and reports no move once its files stop agreeing", () => {
		const checkout = gitWorktree(linked);
		mkdirSync(join(root, "elsewhere"));
		writeFileSync(join(root, "elsewhere/.git"), "");
		writeFileSync(join(repo, ".git/worktrees/linked/gitdir"), `${join(root, "elsewhere/.git")}\n`);

		expect(() => checkout.rules({ mode: "write" })).toThrow("belongs to another checkout");
		expect(() => checkout.moved()).toThrow("belongs to another checkout");
	});
});

describe("a pinned checkout that now leads elsewhere", () => {
	it("rejects a shared directory moved inside the pinned one before emitting conflicting rules", () => {
		const checkout = gitWorktree(linked);
		const nested = join(repo, ".git/worktrees/nested");
		mkdirSync(nested);
		writeFileSync(join(nested, "config"), "");
		const inside = join(nested, "worktrees/linked");
		cpSync(checkout.gitDir, inside, { recursive: true });
		writeFileSync(join(linked, ".git"), `gitdir: ${inside}\n`);
		expect(() => checkout.moved()).toThrow(/overlap/);
		expect(() => checkout.rules({ mode: "write" })).toThrow(/overlap/);
	});

	it("denies the shared directory once when only the checkout's own Git directory changed", () => {
		addWorktree(join(root, "other"), "other");
		const checkout = gitWorktree(linked);
		writeFileSync(join(linked, ".git"), `gitdir: ${join(repo, ".git/worktrees/other")}\n`);
		writeFileSync(join(repo, ".git/worktrees/other/gitdir"), `${join(linked, ".git")}\n`);

		expect(checkout.moved()).toEqual(linkedDirs(repo, "other"));
		expect(sorted(checkout.rules({ mode: "write" }))).toEqual([
			locked(join(linked, ".git")),
			...denied(repo, "linked", "other"),
		]);
		expect(checkout.gitDir).toBe(join(repo, ".git/worktrees/linked"));
	});

	it("denies the pinned and the new shared directory, and keeps the locks of both", () => {
		const checkout = gitWorktree(linked);
		const second = repointAtCopy();

		expect(checkout.moved()).toEqual(linkedDirs(second));
		expect(sorted(checkout.rules({ mode: "write" }))).toEqual([
			locked(join(linked, ".git")),
			...denied(repo, "linked"),
			...denied(second, "linked"),
		]);
	});

	it("has nothing to say about a pinned directory that is gone, after Git repaired a moved repository", () => {
		const checkout = gitWorktree(linked);
		const renamed = join(root, "renamed");
		renameSync(repo, renamed);
		git(renamed, "worktree", "repair");

		expect(checkout.moved()).toEqual(linkedDirs(renamed));
		expect(sorted(checkout.rules({ mode: "read" }))).toEqual([
			locked(join(linked, ".git")),
			...denied(renamed, "linked"),
		]);
	});

	it("locks the .git file an ordinary checkout turned into, and denies the directory it now shares", () => {
		const plain = join(root, "plain");
		init(plain);
		const checkout = gitWorktree(plain);
		rmSync(plain, { recursive: true });
		addWorktree(plain, "plain");

		expect(sorted(checkout.rules({ mode: "write" }))).toEqual([
			locked(join(plain, ".git")),
			...denied(repo, "linked", "plain"),
		]);
	});

	it("denies the Git directory a linked checkout's .git file turned into, with its config and hooks locked", () => {
		const checkout = gitWorktree(linked);
		rmSync(linked, { recursive: true });
		init(linked);

		expect(checkout.moved()).toEqual({ gitDir: join(linked, ".git"), commonDir: join(linked, ".git") });
		expect(sorted(checkout.rules({ mode: "write" }))).toEqual([...denied(linked), ...denied(repo, "linked")]);
	});
});

const engine = await createEngine().catch((error: unknown) => {
	if (process.env.SANDBOX_TESTS === "required") throw error;
	return undefined;
});

describe.skipIf(!engine)("Git rules in a sandbox", () => {
	const text = (bytes: Uint8Array) => Buffer.from(bytes).toString();
	const COMMIT = "git add item && git commit --quiet --message=second";

	function approved(action: Action, { network, unixSockets, read, write }: Grant = NO_GRANTS): Approved {
		const access = { network, unixSockets, read: [...read], write: [...write] };
		return { request: { action, access }, steps: [], status: "approved", access, by: "test", reason: "test" };
	}

	async function run(policy: Policy, command: string, access?: Grant) {
		const action: Action = { kind: "run", command, cwd: linked };
		const result = await execute(policy, approved(action, access), { env: GIT_ENV });
		if (result.status !== "completed") throw new Error(`expected a completed execution, got ${result.status}`);
		return { exitCode: result.exitCode, stdout: text(result.stdout), stderr: text(result.stderr) };
	}

	it("commits from a linked checkout through its rules, and leaves config, hooks and .git as they were", async () => {
		const checkout = gitWorktree(linked);
		const policy = (mode: "read" | "write"): Policy => ({
			network: false,
			unixSockets: false,
			paths: [{ path: linked, mode: "write" }, ...checkout.rules({ mode })],
		});
		const config = readFileSync(join(repo, ".git/config"), "utf8");
		const pointer = readFileSync(join(linked, ".git"), "utf8");
		writeFileSync(join(linked, "item"), "new");

		expect(await run(policy("read"), "git status --short")).toEqual({ exitCode: 0, stdout: "?? item\n", stderr: "" });
		expect((await run(policy("read"), COMMIT)).exitCode).not.toBe(0);
		expect(await run(policy("write"), COMMIT)).toEqual({ exitCode: 0, stdout: "", stderr: "" });
		expect(git(repo, "log", "--format=%s", "side")).toBe("second\nfirst\n");

		const refused = { status: "refused", reason: { code: "locked" } };
		for (const name of ["gitdir", "commondir"]) {
			const path = join(checkout.gitDir, name);
			const before = readFileSync(path, "utf8");
			const action: Action = { kind: "write", path, content: "changed" };
			expect(await checkAccess(policy("write"), action)).toMatchObject(refused);
			expect(await execute(policy("write"), approved(action, { ...NO_GRANTS, write: [path] }))).toMatchObject(refused);
			expect(readFileSync(path, "utf8")).toBe(before);
		}

		await run(
			policy("write"),
			`echo '[core]' >> ${repo}/.git/config; echo true > ${repo}/.git/hooks/pre-commit; echo 'gitdir: /' > .git`,
		);
		expect(readFileSync(join(repo, ".git/config"), "utf8")).toBe(config);
		expect(existsSync(join(repo, ".git/hooks/pre-commit"))).toBe(false);
		expect(readFileSync(join(linked, ".git"), "utf8")).toBe(pointer);
	});

	it("gives a moved checkout's metadata below a writable folder to one reviewed call, and keeps locks", async () => {
		const checkout = gitWorktree(linked);
		const second = repointAtCopy();
		const policy = (approvedMove?: GitDirs): Policy => ({
			network: false,
			unixSockets: false,
			paths: [{ path: root, mode: "write" }, ...checkout.rules({ mode: "write", approvedMove })],
		});
		const config = readFileSync(join(second, ".git/config"), "utf8");
		writeFileSync(join(linked, "item"), "new");

		const moved = checkout.moved();
		if (!moved) throw new Error("expected a moved checkout");
		expect(() => policy({ gitDir: moved.gitDir } as GitDirs)).toThrow("both gitDir and commonDir");
		expect(() => policy({ ...moved, gitDir: checkout.gitDir })).toThrow(/changed/);
		for (const folder of [second, repo]) {
			expect((await run(policy(), `cat ${folder}/.git/config`)).exitCode).not.toBe(0);
		}
		expect((await run(policy(), COMMIT)).exitCode).not.toBe(0);
		await run(policy(), `echo x > ${second}/.git/written; echo x > ${repo}/.git/written`);
		expect(existsSync(join(second, ".git/written"))).toBe(false);
		expect(existsSync(join(repo, ".git/written"))).toBe(false);

		const action: Action = { kind: "run", command: COMMIT, cwd: linked };
		const access: Grant = { ...NO_GRANTS, write: [join(second, ".git")] };
		expect(await checkAccess(policy(), action, access)).toEqual({ status: "needs-grant", grant: access });
		for (const path of [join(second, ".git/config"), join(second, ".git/hooks")]) {
			expect(await checkAccess(policy(), action, { ...NO_GRANTS, write: [path] })).toMatchObject({
				status: "refused",
				reason: { code: "locked", path },
			});
		}

		const stages = [sandbox(), human()];
		const pending = await review({ action, access }, stages, { policy: policy() });
		const waiting = parseReview(JSON.parse(JSON.stringify(pending)));
		if (waiting.status !== "waiting") throw new Error(`expected a waiting review, got ${waiting.status}`);
		const grant = await resume(waiting, { choice: "approve" }, stages, { policy: policy() });
		if (grant.status !== "approved") throw new Error(`expected an approval, got ${grant.status}`);

		expect(await execute(policy(moved), grant, { env: GIT_ENV })).toMatchObject({ status: "completed", exitCode: 0 });
		expect(git(second, "log", "--format=%s", "side")).toBe("second\nfirst\n");

		await run(
			policy(moved),
			`echo '[core]' >> ${second}/.git/config; echo true > ${second}/.git/hooks/pre-commit`,
			access,
		);
		expect(readFileSync(join(second, ".git/config"), "utf8")).toBe(config);
		expect(existsSync(join(second, ".git/hooks/pre-commit"))).toBe(false);

		expect((await run(policy(), "git status --short")).exitCode).not.toBe(0);
		expect(checkout.moved()).toEqual(linkedDirs(second));
	});
});
