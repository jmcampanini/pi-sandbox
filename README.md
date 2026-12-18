# pi-sandbox

An experimental sandbox for coding agents on Linux and macOS. The host owns sessions, settings and approval decisions. It can use either library entry point.

- [Engine](src/engine/index.ts) prepares and executes programs and file operations under an explicit policy and a grant for one execution. It enforces filesystem, IP network and Unix socket restrictions using Bubblewrap on Linux or Seatbelt on macOS.
- [Convenience](src/convenience/index.ts) translates reviewed actions into engine operations. It provides configuration path handling, shell invocation, permission comparisons and diagnostic interpretation. The package root exports the same API.
- [Pi extension](extensions/sandbox/README.md) is a separate harness integration.


## Engine

On Linux, install a system copy of Bubblewrap in `/usr/bin`, `/bin` or `/usr/local/bin`. The launcher and its parent directories must be owned by root and only writable by root.

Create one engine and supply the current policy on each call. Use absolute paths with symbolic links resolved. Each policy path must exist and appear only once. Paths outside any rule default to read access. A more specific rule can override its parent within the limits of ancestor locks. Only read and deny rules can be locked.

```ts
import { realpathSync } from "node:fs";
import { createEngine, NO_GRANTS, type Policy } from "@jmcampanini/pi-sandbox/engine";

const engine = await createEngine();
const cwd = realpathSync(".");
const policy: Policy = {
  network: false,
  unixSockets: false,
  paths: [{ path: cwd, mode: "write" }],
};
const operation = { kind: "run", argv: ["/bin/pwd"], cwd } as const;
const check = await engine.prepare(policy, operation, NO_GRANTS);
if (check.is === "ready") {
  const result = await engine.execute(policy, operation, NO_GRANTS);
  if (result.is === "completed") {
    console.log(result.exitCode, new TextDecoder().decode(result.stdout));
  } else {
    console.error(result.reason);
  }
}
```

Preparation reports `ready`, `needs-access` with the additional grant, or `refused` with a reason. For programs, supply the requested access explicitly. Preparation cannot predict which files a program will use. For file operations, the engine determines what the target needs. Only pass a grant to execution after authorizing it. Execution checks the current policy again.

- `run` takes an argument vector and working directory. A nonzero exit is a completed run. Standard output and standard error are separate byte streams.
- `read` returns bytes in `stdout`.
- `write` takes `Uint8Array` content and creates or overwrites one file. Its parent directory must exist.
- `edit` takes an array of `{ oldText, newText }` replacements. Each match must be unique and disjoint in the original UTF-8 text. The helper preserves the byte order mark and line endings. Edits are best effort with concurrent writers.

A grant contains `network`, `unixSockets`, `read` and `write`. Granting IP networking includes reachable private networks and host services. Unix socket access permits connections to visible socket files even on read-only mounts. Services behind these sockets can act with their own authority. Treat the two permissions independently. A file grant names only the target file.

Check preparation's `limitations` for `host_process_visibility`. On Linux the engine uses a private `/proc` when available. If the kernel refuses one, including in some Sysbox environments, the sandbox can use the host's `/proc` read-only. Sandboxed processes can then see host process information.


## Convenience library

The [review pipeline](src/convenience/pipeline) asks stages in order and can pause for a human answer. The [model reviewer](src/convenience/model-reviewer) assesses risk and user authorization from evidence supplied by the host.

```ts
import { prepare, review, sandbox, human, execute } from "@jmcampanini/pi-sandbox/convenience";

const target = `${cwd}/report.txt`;
const action = { kind: "write", path: target, content: "report\n" } as const;
const check = await prepare(policy, action, NO_GRANTS, { engine });
if (check.is === "refused") throw new Error(check.reason.message);

const access = check.is === "needs-access" ? check.grant : NO_GRANTS;
const stages = [sandbox(), human()];
const record = await review({ id: "report", action, access }, stages);
if (record.state.is === "waiting") {
  console.log(record.state.question);
} else if (record.state.is === "approved") {
  await execute(policy, { ...record, state: record.state }, { engine });
}
```

The example uses the engine, policy and working directory from the first example. A host can store a waiting record, then call `resume(record, answer, stages)` with the user's answer and the same stage IDs. Only execute an approved record. Store review records as trusted data. They include the full action, proposed contents and text replacements.

Convenience actions use shell commands and UTF-8 strings for writes. The adapter returns combined output or streams it to `onOutput`. A refusal throws `Refused`. The optional `blockHint` interprets command diagnostics and can be mistaken.

The reviewer policy adapts work from [OpenAI Codex](https://github.com/openai/codex). See the [Apache 2.0 license](src/convenience/model-reviewer/CODEX-LICENSE) and [notice](src/convenience/model-reviewer/CODEX-NOTICE).
