import { type ChildProcess, spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Backend, discoverBackend, RUNTIME } from "./backend.ts";
import type { EffectivePolicy } from "./policy.ts";
import { run, RunStopped } from "./run.ts";

const backend = ((): Backend | { problem: unknown } => {
	try {
		return discoverBackend();
	} catch (problem) {
		return { problem };
	}
})();
const noSandbox = "problem" in backend;

it.runIf(process.env.SANDBOX_TESTS === "required")("finds a sandbox where the tests must run in one", () => {
	expect(backend).not.toHaveProperty("problem");
});

it.runIf(Boolean(process.env.SANDBOX_PROC))("gives the sandbox the /proc this machine is expected to allow", () => {
	expect(backend).toHaveProperty("proc", process.env.SANDBOX_PROC);
});

describe.skipIf(noSandbox)("a launch", () => {
	let root: string;
	let project: string;
	let outside: string;
	const path = process.env.PATH;
	const started: (ChildProcess | Server)[] = [];

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "sbx-")));
		project = join(root, "project");
		outside = join(root, "outside");
		mkdirSync(project);
		mkdirSync(outside);
		writeFileSync(join(outside, "notes.txt"), "kept outside\n");
	});

	afterEach(() => {
		process.env.PATH = path;
		for (const one of started.splice(0)) {
			if ("kill" in one) one.kill("SIGKILL");
			else one.close();
		}
		rmSync(root, { recursive: true, force: true });
	});

	const policy = (extra: Partial<EffectivePolicy> = {}): EffectivePolicy => ({
		network: false,
		unixSockets: false,
		...extra,
		permissions: [{ path: project, mode: "write" }, ...(extra.permissions ?? [])],
	});

	const sandboxed = async (
		argv: string[],
		under: EffectivePolicy,
		options: { timeoutSeconds?: number; signal?: AbortSignal } = {},
	): Promise<{ exitCode: number; output: string }> => {
		if ("problem" in backend) throw backend.problem;
		const chunks: Buffer[] = [];
		const { exitCode } = await run(backend.launch(argv, under), {
			cwd: project,
			onOutput: (data) => void chunks.push(data),
			...options,
		});
		return { exitCode, output: Buffer.concat(chunks).toString() };
	};
	const shell = (script: string, ...args: string[]): string[] => ["/bin/sh", "-c", script, "sh", ...args];
	const node = (script: string, ...args: string[]): string[] => [RUNTIME, "-e", script, ...args];

	const listening = async (at: string | number, greeting: string): Promise<Server> => {
		const server = createServer((socket) => socket.end(greeting));
		started.push(server);
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			if (typeof at === "string") server.listen(at, resolve);
			else server.listen(at, "127.0.0.1", resolve);
		});
		return server;
	};

	it("never takes a launcher from PATH", () => {
		const planted = join(root, "planted");
		const ran = join(root, "ran");
		mkdirSync(planted);
		for (const name of ["bwrap", "sandbox-exec"]) {
			writeFileSync(join(planted, name), `#!/bin/sh\necho ran > '${ran}'\nexit 1\n`, { mode: 0o755 });
		}
		process.env.PATH = `${planted}:${path}`;

		const found = discoverBackend();

		expect(existsSync(ran)).toBe(false);
		expect(dirname(found.launch(shell("true"), policy()).file)).not.toBe(planted);
		expect(found.proc).toBe("problem" in backend ? undefined : backend.proc);
	});

	it("lets a program write where the policy says it may, and read but not write anywhere else", async () => {
		const result = await sandboxed(
			shell(`echo made > made.txt && cat ../outside/notes.txt && echo taken > ../outside/taken.txt`),
			policy(),
		);

		expect(result.exitCode).not.toBe(0);
		expect(result.output).toContain("kept outside\n");
		expect(readFileSync(join(project, "made.txt"), "utf8")).toBe("made\n");
		expect(existsSync(join(outside, "taken.txt"))).toBe(false);
	});

	it("shows a program nothing of a path the policy denies", async () => {
		const read = shell("cat ../outside/notes.txt");
		expect(await sandboxed(read, policy())).toEqual({ exitCode: 0, output: "kept outside\n" });

		const result = await sandboxed(read, policy({ permissions: [{ path: outside, mode: "deny" }] }));

		expect(result.exitCode).not.toBe(0);
		expect(result.output).not.toContain("kept outside");
	});

	it("keeps what the host has at a read-only or hidden path inside a writable folder, whatever is done to the folders above it", async () => {
		const frozen = join(project, "a/b/frozen");
		const pinned = join(project, "c/d/pinned.txt");
		const hidden = join(project, "e/f/hidden");
		for (const folder of [frozen, dirname(pinned), hidden]) mkdirSync(folder, { recursive: true });
		const kept = [join(frozen, "kept.txt"), pinned, join(hidden, "key.txt")];
		for (const file of kept) writeFileSync(file, "kept\n");

		await sandboxed(
			shell(`
				echo changed > a/b/frozen/kept.txt; echo changed > c/d/pinned.txt; echo changed > e/f/hidden/key.txt
				mv a/b/frozen a/b/moved; mv a/b a/moved; mv a moved-a
				rm -f c/d/pinned.txt; echo other > c/d/other.txt; mv c/d/other.txt c/d/pinned.txt; mv c/d c/moved; mv c moved-c
				rm -rf e/f/hidden; mv e/f/hidden e/f/moved; mv e/f e/moved; mv e moved-e
				mkdir -p a/b/frozen c/d e/f/hidden
				echo planted > a/b/frozen/kept.txt; echo planted > c/d/pinned.txt; echo planted > e/f/hidden/key.txt
				echo made > a/b/beside.txt
			`),
			policy({
				permissions: [
					{ path: frozen, mode: "read" },
					{ path: pinned, mode: "read" },
					{ path: hidden, mode: "deny" },
				],
			}),
		);

		expect(kept.map((file) => readFileSync(file, "utf8"))).toEqual(["kept\n", "kept\n", "kept\n"]);
		expect(readFileSync(join(project, "a/b/beside.txt"), "utf8")).toBe("made\n");
	});

	it("keeps the program it runs its helper as read-only in a writable folder, and hidden in a hidden one", async () => {
		const folder = dirname(RUNTIME);

		const writable = await sandboxed(
			shell('test -w "$1" && ! test -w "$2"', folder, RUNTIME),
			policy({ permissions: [{ path: folder, mode: "write" }] }),
		);
		const hidden = await sandboxed(
			shell('test -e "$1"', RUNTIME),
			policy({ permissions: [{ path: folder, mode: "deny" }] }),
		);

		expect(writable.exitCode).toBe(0);
		expect(hidden.exitCode).not.toBe(0);
	});

	it.runIf(process.platform === "darwin")("can use the system resolver with only IP networking", async () => {
		const result = await sandboxed(
			node(`
			const socket = require("node:net").connect("/private/var/run/mDNSResponder", () => socket.destroy());
			require("node:dns").lookup("localhost", (error) => { if (error) throw error; });
		`),
			policy({ network: true }),
		);
		expect(result).toEqual({ exitCode: 0, output: "" });
	});

	it.each([
		{ network: false, unixSockets: false },
		{ network: true, unixSockets: false },
		{ network: false, unixSockets: true },
		{ network: true, unixSockets: true },
	])(
		"reaches the network only with network $network, and a Unix socket only with unixSockets $unixSockets at visible paths even on read-only mounts",
		async (access) => {
			const tcp = await listening(0, "tcp");
			const granted = join(project, "s");
			const other = join(outside, "s");
			const hidden = join(outside, "h");
			await listening(hidden, "hidden");
			await listening(granted, "granted");
			await listening(other, "other");
			const address = tcp.address();
			if (address === null || typeof address === "string") throw new Error("The TCP service has no port.");

			const result = await sandboxed(
				node(
					`
					const net = require("node:net");
					const [port, granted, other, hidden, own] = process.argv.slice(1);
					const reach = (target) =>
						new Promise((resolve) => {
							net.connect(target).once("data", (said) => resolve(String(said))).once("error", () => resolve(null));
						});
					const serve = new Promise((resolve) => {
						net.createServer((socket) => socket.end("own")).once("error", () => resolve(null)).listen(own, resolve);
					});
					serve
						.then(() => Promise.all([{ port: Number(port), host: "127.0.0.1" }, granted, other, hidden, own].map(reach)))
						.then((reached) => {
							console.log(JSON.stringify(reached));
							process.exit();
						});
					`,
					String(address.port),
					granted,
					other,
					hidden,
					join(project, "own"),
				),
				policy({ ...access, permissions: [{ path: hidden, mode: "deny" }] }),
			);

			expect(JSON.parse(result.output)).toEqual([
				access.network ? "tcp" : null,
				access.unixSockets ? "granted" : null,
				access.unixSockets ? "other" : null,
				null,
				access.unixSockets ? "own" : null,
			]);
		},
	);

	it("keeps a program from signalling a process outside the sandbox or reaching the host through it", async () => {
		const victim = spawn(RUNTIME, ["-e", "setInterval(() => {}, 1000)"], {
			env: { ...process.env, MARK: "only-the-host-knows" },
			stdio: "ignore",
		});
		started.push(victim);

		const result = await sandboxed(
			shell(
				`kill -9 "$1"; cat "/proc/$1/environ" "/proc/$1/root$2"; true`,
				String(victim.pid),
				join(outside, "notes.txt"),
			),
			policy({ permissions: [{ path: outside, mode: "deny" }] }),
		);
		await wait(200);

		expect(result.output).not.toContain("only-the-host-knows");
		expect(result.output).not.toContain("kept outside");
		expect([victim.exitCode, victim.signalCode]).toEqual([null, null]);
	});

	describe("that starts a background job", () => {
		const beat = (): string => join(project, "beat");
		const beats = (): number => statSync(beat(), { throwIfNoEntry: false })?.size ?? 0;
		const stoppedBeating = async (): Promise<boolean> => {
			const before = beats();
			await wait(300);
			return beats() === before;
		};
		const job = (noisy: boolean): string =>
			`setInterval(() => { require("node:fs").appendFileSync(${JSON.stringify(beat())}, "."); ${noisy ? 'process.stdout.write("tick\\n");' : ""} }, 25);`;
		const withJob = (noisy: boolean, detached: boolean, then: string): string[] =>
			node(
				`require("node:child_process").spawn(process.execPath, ["-e", process.argv[1]], { stdio: "inherit", detached: ${detached} });
				const beating = () => require("node:fs").existsSync(${JSON.stringify(beat())});
				${then}`,
				job(noisy),
			);
		const exitOnceBeating = "setInterval(() => beating() && process.exit(7), 10);";
		const stay = "setInterval(() => {}, 1000);";
		// Nothing on macOS finds a process that has left its group, so only Linux, where the job dies with its PID namespace, stops this one.
		const stopsOtherGroups = process.platform === "linux";

		it.each([
			{ kind: "quiet", noisy: false, detached: false },
			{ kind: "noisy", noisy: true, detached: false },
			...(stopsOtherGroups ? [{ kind: "noisy in a process group of its own", noisy: true, detached: true }] : []),
		])("stops a job that is $kind when the program exits, and keeps the program's exit code", async (the) => {
			const began = Date.now();

			const result = await sandboxed(withJob(the.noisy, the.detached, exitOnceBeating), policy(), {
				timeoutSeconds: 60,
			});

			expect(result.exitCode).toBe(7);
			expect(Date.now() - began).toBeLessThan(20_000);
			expect(beats()).toBeGreaterThan(0);
			expect(await stoppedBeating()).toBe(true);
		});

		it("stops the job with the program at the timeout", async () => {
			const stopped = sandboxed(withJob(true, stopsOtherGroups, stay), policy(), { timeoutSeconds: 2 });

			await expect(stopped).rejects.toEqual(new RunStopped("timeout", 2));
			expect(await stoppedBeating()).toBe(true);
		});

		it("stops the job with the program when the call is cancelled", async () => {
			const cancel = new AbortController();
			const stopped = sandboxed(withJob(true, stopsOtherGroups, stay), policy(), { signal: cancel.signal }).catch(
				(error: unknown) => error,
			);
			for (let tries = 0; tries < 150 && beats() === 0; tries++) await wait(20);

			cancel.abort();

			expect(await stopped).toEqual(new RunStopped("cancelled"));
			expect(beats()).toBeGreaterThan(0);
			expect(await stoppedBeating()).toBe(true);
		});
	});
});
