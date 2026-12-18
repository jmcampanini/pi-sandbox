# pi-sandbox

An experimental sandbox for coding agents on Linux and macOS.

- The [engine](src/engine/index.ts) enforces sandbox policies and executes operations.
- [Agent Kit](src/agent-kit/index.ts) provides the building blocks for reviewing and executing agent actions. The package root re-exports Agent Kit. Its optional [model reviewer](src/agent-kit/model-reviewer/index.ts) has a separate entry point.
- The harness owns sessions, identity, persistence, user interaction and approval decisions.

This private package exports TypeScript source. Use a TypeScript loader or link the checkout into a runtime that supports the source files. For typechecking the examples, use TypeScript with NodeNext module resolution, `allowImportingTsExtensions` and `noEmit`.


## Engine

On Linux, install Bubblewrap in `/usr/bin`, `/bin` or `/usr/local/bin`. Its executable and parent directories must be owned by root and only writable by root. The kernel must allow user namespaces. On macOS the engine uses Seatbelt through `/usr/bin/sandbox-exec`.

Create one engine and inspect `engine.limitations` before accepting work. Creation rejects if no supported sandbox is available. Supply the current policy on every call. Policy paths must be unique, absolute, normalized, exist on disk and have symbolic links resolved. Ordinary paths default to read access. A more specific rule can override its parent. A locked `deny` or `read` rule caps the access of all descendants, even under a grant.

```ts
import { realpathSync } from "node:fs";
import { createEngine, NO_GRANTS, type Policy } from "@jmcampanini/pi-sandbox/engine";

const engine = await createEngine();
console.log(engine.limitations);
const cwd = realpathSync(".");
const policy: Policy = {
  network: false,
  unixSockets: false,
  paths: [{ path: cwd, mode: "read" }],
};
const operation = { kind: "run", argv: ["/bin/pwd"], cwd } as const;
const check = await engine.checkAccess(policy, operation, NO_GRANTS);
if (check.status === "within-policy") {
  const result = await engine.execute(policy, operation, NO_GRANTS, { env: {}, timeoutSeconds: 5 });
  if (result.status === "completed") {
    console.log(result.exitCode, new TextDecoder().decode(result.stdout));
  } else if (result.status === "failed" || result.status === "refused") {
    console.error(result.reason.code, result.reason.message);
  } else {
    console.error(result.status, result.stdoutBytes, result.stderrBytes);
  }
}
```

`checkAccess` checks the operation and requested permissions without running it. It cannot predict what an arbitrary program will try to do. Request extra command access explicitly, for example `{ ...NO_GRANTS, network: true }`. For a file operation the engine computes the access the target needs.

| Access check | What the caller can do |
| --- | --- |
| `within-policy` | The current policy covers this operation and request. Apply any harness review rules before execution. |
| `needs-grant` | Ask a reviewer about `check.grant`. Pass only authorized access to execution. |
| `refused` | Inspect `reason.code` for a policy or enforcement problem such as `locked`, `missing_policy_path` or `redirected_path`. |
| `failed` | Inspect the operational error, such as `missing_path` for a missing input file or parent directory. |

`execute` checks the current policy and paths again. A grant supplies extra access for that call. It contains `network`, `unixSockets`, `read` and `write`. A file grant names exactly the target. To create a file, the engine gives its sandboxed helper access to the existing parent directory. The helper performs only the requested operation.

- `run` takes an argument vector and working directory. A hidden working directory causes a `denied_path` refusal unless you explicitly request access. A lock that prevents access returns `locked`. Commands inherit the host environment unless you supply `env`. Pass a minimal environment to keep secrets out. Use an explicit executable path for a preflight availability check. Bare names resolve inside the sandbox using `PATH`. A nonzero exit, including a failed name lookup, still returns `completed`.
- `read` and `edit` require regular files. A read sends chunks to `onOutput` when supplied and returns the complete file as bytes in `stdout`.
- `write` takes `Uint8Array` content and creates or overwrites one file.
- `edit` takes `{ oldText, newText }` replacements. Each must match exactly once in the original UTF-8 text without overlapping another edit. The helper preserves the byte order mark and line endings. A failed match leaves the file unchanged. Diagnostics include the path and zero-based `editIndex`, plus `occurrences` for ambiguity or `conflictingIndex` for overlap. Edits write in place. Concurrent writers can lose changes or corrupt the file. Serialize writes to the same file in the harness when that matters.

Both APIs return the same execution result. A refusal or failure includes a typed `reason`. A completed command has an `exitCode`. A cancellation via `signal` or a deadline via `timeoutSeconds` returns `cancelled` or `timed-out` with partial output.

For commands, `onOutput` and `onErrorOutput` receive live chunks. With or without callbacks, `stdout` and `stderr` each retain up to 1 MiB. Longer streams keep the first and last 512 KiB joined without a marker. Check `stdoutTruncated` and `stderrTruncated` before treating those bytes as complete. The split can cut a UTF-8 character. `stdoutBytes` and `stderrBytes` count all bytes received.


## Platform limits

- `network` enables IP networking, including reachable private networks and host services. `unixSockets` independently allows connections to visible Unix sockets, including on read-only mounts. Services behind them can act with their own authority. Enabling both on Linux also exposes host abstract sockets. On macOS, IP networking also permits the system DNS resolver socket unless the policy hides it. Neither option filters destinations.
- Linux uses a PID namespace and normally mounts a private `/proc`. If the kernel specifically refuses that mount, the engine can inherit the host's `/proc` read-only. In that case and on macOS, `engine.limitations` includes `host_process_visibility`.
- The runner stops the process group when the foreground program exits. On macOS a detached descendant can outlive the call and retain access. The engine reports `best_effort_descendant_cleanup` there.
- Linux uses a private `/dev`. A host file beneath it needs an explicit path rule or grant. The macOS profile permits device writes by default. On Linux, mounts that hold protected paths in place can also prevent renames across mount boundaries.


## Agent Kit

The following examples use the engine, policy and working directory above. Agent Kit accepts a shell command for `run` and UTF-8 text for `write`. For configuration paths, save the result of `pinPath(path, { cwd, home })` and use `redirected([pin])` to detect a changed destination. The optional `blockHint(stderrText, policy)` interprets command diagnostics and can be mistaken.

The harness chooses the stages and their order. Call `checkAccess` first. The `sandbox()` stage trusts the declared grant and approves requests without extras. Execution independently checks the current policy. The remaining requests go to `human()`. When presenting a command question, show `record.request.action.cwd` alongside the command. The example workspace is read-only, so the write waits for a decision.

```ts
import {
  checkAccess, execute, human, parseReview, resume, review, sandbox, type Answer,
} from "@jmcampanini/pi-sandbox/agent-kit";

const stages = [sandbox(), human()];
const action = { kind: "write", path: `${cwd}/report.txt`, content: "report\n" } as const;
const access = await checkAccess(policy, action, NO_GRANTS, { engine });
if (access.status === "refused" || access.status === "failed") {
  throw new Error(access.reason.message);
}
const request = { action, access: access.status === "needs-grant" ? access.grant : NO_GRANTS };
const record = await review(request, stages, { policy });
if (record.status === "waiting") {
  console.log(record.question);
  // Store JSON.stringify(record) under the harness's own call ID.
} else if (record.status === "approved") {
  console.log(await execute(policy, record, { engine }));
} else {
  console.error(record.by, record.reason);
}
```

Store reviews in trusted storage. They can contain full file contents, commands and reviewer decisions. `parseReview` validates the structure of a decoded JSON value and throws on malformed or obsolete records. It cannot authenticate an approval. If validation fails, discard the record and start a new review.

```ts
async function answerReview(saved: string, answer: Answer, currentPolicy: Policy) {
  const waiting = parseReview(JSON.parse(saved));
  if (waiting.status !== "waiting") throw new Error("This review is no longer waiting.");
  const next = await resume(waiting, answer, stages, { policy: currentPolicy });
  if (next.status === "approved") return execute(currentPolicy, next, { engine });
  if (next.status === "denied") return next.reason;
  return next; // Store the new waiting record and present its question.
}
```

Pass the selected choice ID as `{ choice: "approve" }` or `{ choice: "deny", text: "..." }`. A dismissed question uses `{ unanswered: "dismissed" }`. If nobody can answer, use `{ unanswered: "nobody" }`. The human stage passes and records its reason in `steps`. A missing or unknown choice rejects the call.

Resume with the same ordered stages, unique nonblank IDs and current context. Execution of the pipeline continues at the waiting stage. Earlier stages are skipped, including any added before it. Start a new review when changing the pipeline or when a policy change should invalidate earlier decisions. The harness must prevent duplicate execution.

A custom stage can ask for text with `choices: []`. Here the stage records a note and leaves the decision to the next reviewer. Pass `{ text: "..." }` to `resume` to answer. A custom approval or denial must include a string `reason`. Omit unused optional fields in rules and stage replies. Explicit `undefined` values fail validation. Enable `exactOptionalPropertyTypes` to catch these mistakes in TypeScript.

```ts
import { stage } from "@jmcampanini/pi-sandbox/agent-kit";

const explain = stage("explain", {}, (_request, _steps, _context, answer) => {
  if (!answer) return { outcome: "ask", question: { prompt: "Why save this?", choices: [] } };
  return { outcome: "pass", data: "text" in answer ? answer.text : null };
});
const withNote = [explain, human()];
const question = await review(request, withNote, { policy });
if (question.status === "waiting") {
  const next = await resume(question, { text: "For the release notes" }, withNote, { policy });
  if (next.status === "waiting") console.log(next.question);
}
```

Place command rules before `sandbox()` so matching denials apply even to routine requests. Rules match literal leading words. Wrappers, alternative spellings and dynamically constructed commands may evade a match. Rely on the engine's policy for enforcement. An approving rule can give a command more access than it requested. A helper can accompany an approved command but cannot approve a line on its own.

```ts
import { rules } from "@jmcampanini/pi-sandbox/agent-kit";

const commands = rules({ rules: [
  { words: ["git", "push"], outcome: "deny", reason: "Publish through CI." },
  { words: ["git", "status"], outcome: "approve", access: NO_GRANTS },
  { words: ["pwd"], outcome: "helper" },
] });
const status = { kind: "run", command: "git status", cwd } as const;
const decision = await review({ action: status, access: NO_GRANTS }, [commands, sandbox()], { policy });
console.log(decision.status);
```

Stages that pass leave the decision to later stages. If no stage decides, the pipeline denies the request.


## Optional model reviewer

Import the model stage separately. Supply the model and the user's additional review rules when building the stage. Use `additionalRules: []` when there are none. The harness supplies fresh evidence and a connection on each review. This example uses a scripted response so it runs offline.

```ts
import { model, type ReviewerHost } from "@jmcampanini/pi-sandbox/agent-kit/model-reviewer";

const reviewer = model({
  model: { provider: "local", id: "reviewer" },
  additionalRules: ["Deny writes to generated files."],
});

const host: ReviewerHost = {
  evidence: () => [{ kind: "user", text: "Show me the report." }],
  connect: () => async (prompt, signal) => {
    signal.throwIfAborted();
    console.log(prompt.userMessageParts.length);
    return JSON.stringify({
      outcome: "deny", risk_level: "low", user_authorization: "unknown",
      rationale: "The user asked to view the report. Saving it requires approval.",
    });
  },
  progress: console.log,
};
const assessment = await review(request, [sandbox(), reviewer], { policy, host });
if (assessment.status === "denied") console.log(assessment.reason);
```

- `host.evidence()` supplies events oldest first, excluding the pending call. Use `user` for the person's own prompts and `unverified-user` for injected messages. Tool calls have a tool name and one line of JSON input. Tool results include the tool name and output.
- `host.connect(model)` returns an async function taking a prompt and abort signal. Send `prompt.system` as the system message and `prompt.userMessageParts` in order as a single user message. Return the model's text. The verdict needs `outcome` (`"allow"` or `"deny"`), `risk_level`, `user_authorization` and `rationale`.
- Implement `host.progress(message)` for status updates and supply `host.cancelled` for cancellation. A cancelled reviewer counts as a stage failure. With default settings this yields a denial with `failed: true`. Check the harness's abort signal to distinguish cancellation from a service error. The stage rejects critical risk even if the model allows it. For a model denial, `denyingVerdict(record)` exposes the structured verdict.

The reviewer policy adapts work from [OpenAI Codex](https://github.com/openai/codex). See the [Apache 2.0 license](src/agent-kit/model-reviewer/CODEX-LICENSE) and [notice](src/agent-kit/model-reviewer/CODEX-NOTICE).
