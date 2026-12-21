# pi-sandbox

An experimental sandbox for coding agents on Linux and macOS.

- The [engine](src/engine/index.ts) enforces sandbox policies and executes operations.
- [Agent Kit](src/agent-kit/index.ts) provides the building blocks for reviewing and executing agent actions. The package root re-exports Agent Kit. Its optional [model reviewer](src/agent-kit/model-reviewer/index.ts) has a separate entry point.
- The harness owns sessions, identity, persistence, user interaction and approval decisions.

This private package exports TypeScript source. Use a TypeScript loader or link the checkout into a runtime that supports the source files. For typechecking the examples, use TypeScript with NodeNext module resolution, `allowImportingTsExtensions` and `noEmit`.


## Engine

On Linux, install Bubblewrap in `/usr/bin`, `/bin` or `/usr/local/bin`. Its executable and parent directories must be owned by root and only writable by root. The kernel must allow user namespaces. On macOS the engine uses Seatbelt through `/usr/bin/sandbox-exec`.

Create one engine and inspect `engine.limitations` before accepting work. Creation rejects if no supported sandbox is available. Supply the current policy on every call. Policy paths must be unique, absolute, normalized, exist on disk and have symbolic links resolved. Ordinary paths default to read access. A more specific rule can override its parent. A locked `deny` or `read` rule caps the access of all descendants, even under a grant.

An approved sandbox grant can override an unlocked deny. Use a locked deny for credentials and trusted harness state. These protections apply only inside the sandbox. If they must hold for every action, keep host execution disabled in your harness.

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

`execute` checks the current policy and paths again. A grant supplies extra access for that call. It contains `network`, `unixSockets`, `read` and `write`. A file grant names exactly the target. To create a file with that grant, the engine gives its sandboxed helper access to the existing parent directory. The helper performs only the requested operation.

- `run` takes an argument vector and working directory. A hidden working directory causes a `denied_path` refusal unless you explicitly request access. A lock that prevents access returns `locked`. Commands inherit the host environment unless you supply `env`. Pass a minimal environment to keep secrets out. Use an explicit executable path for a preflight availability check. Bare names resolve inside the sandbox using `PATH`. A nonzero exit, including a failed name lookup, still returns `completed`.
- `read` and `edit` require regular files. A read sends chunks to `onOutput` when supplied and returns the complete file as bytes in `stdout`.
- `write` takes `Uint8Array` content and creates or overwrites one file. It creates missing parent directories only if the policy already allows writes at the nearest existing ancestor. Otherwise an exact file grant cannot authorize creating those directories. Expect `missing_path` or a lock refusal. Preflight creates nothing.
- `edit` takes `{ oldText, newText }` replacements. Each must match exactly once in the original UTF-8 text without overlapping another edit. The helper preserves the byte order mark and line endings. A failed match leaves the file unchanged. Diagnostics include the path and zero-based `editIndex`, plus `occurrences` for ambiguity or `conflictingIndex` for overlap. Edits write in place. Concurrent writers can lose changes or corrupt the file. Serialize writes to the same file in the harness when that matters.

For commands, `completed` reports that the sandbox launcher exited. It does not guarantee that the requested executable started. Check `exitCode` and `stderr`. A refusal or failure includes a typed `reason`. A cancellation via `signal` or a deadline via `timeoutSeconds` returns `cancelled` or `timed-out` with partial output.

For commands, `onOutput` and `onErrorOutput` receive live chunks. With or without callbacks, `stdout` and `stderr` each retain up to 1 MiB. Longer streams keep the first and last 512 KiB joined without a marker. Check `stdoutTruncated` and `stderrTruncated` before treating those bytes as complete. The split can cut a UTF-8 character. `stdoutBytes` and `stderrBytes` count all bytes received.


## Platform limits

- `network` enables IP networking, including reachable private networks and host services. `unixSockets` independently allows connections to visible Unix sockets, including on read-only mounts. Services behind them can act with their own authority. Enabling both on Linux also exposes host abstract sockets. On macOS, IP networking also permits the system DNS resolver socket unless the policy hides it. Neither option filters destinations.
- Linux uses a PID namespace and normally mounts a private `/proc`. If the kernel specifically refuses that mount, the engine can inherit the host's `/proc` read-only. In that case and on macOS, `engine.limitations` includes `host_process_visibility`.
- The runner stops the process group when the foreground program exits. On macOS a detached descendant can outlive the call and retain access. The engine reports `best_effort_descendant_cleanup` there.
- Linux uses a private `/dev`. A host file beneath it needs an explicit path rule or grant. The macOS profile permits device writes by default. On Linux, mounts that hold protected paths in place can also prevent renames across mount boundaries.


## Agent Kit

The following examples use the engine, policy and working directory above. Agent Kit accepts a shell command for `run` and UTF-8 text for `write`. Agent Kit uses `/bin/bash` when available and falls back to `/bin/sh`. Supply `shellPath` to select another shell. Use the same shell for `checkAccess` and `execute`.


### Assemble a policy

Open a trusted Git checkout once. Build the policy again before each access check and execution. This example assumes distinct, existing project, scratch and session directories. It hides the home directory, then opens selected paths below it. Other unlisted paths on the host remain readable.

If the policy hides the Node executable, sandboxed file operations cannot start. Explicitly allow the resolved runtime path when needed.

```ts
import { join } from "node:path";
import { gitWorktree, ifExists } from "@jmcampanini/pi-sandbox/agent-kit";

function openProject(project: string, home: string, scratch: string, session: string) {
  const git = gitWorktree(project);
  const policy = (): Policy => ({
    network: false,
    unixSockets: false,
    paths: [
      { path: home, mode: "deny" },
      { path: project, mode: "write" },
      { path: scratch, mode: "write" },
      { path: session, mode: "deny", locked: true },
      { path: realpathSync(process.execPath), mode: "read", locked: true },
      ...git.rules({ mode: "write" }),
      ...ifExists({ path: join(home, ".cache", "tool"), mode: "write" }),
      ...ifExists({ path: join(project, ".env"), mode: "deny", locked: true }),
    ],
  });
  return { git, policy };
}
```

Set `TMPDIR` and tool-specific cache variables in the command environment. If a tool needs libraries or scripts under the hidden home, add their resolved paths explicitly. On Linux, the directories between a hidden directory and a reopened project are read-only. This prevents temporary writes there from appearing to succeed and then disappearing. On macOS, reopening a descendant allows metadata lookup on its hidden ancestors so programs can resolve the path. The contents of sibling files remain hidden.

`ifExists` omits a missing path for this policy build. It throws for invalid rules, inaccessible paths and broken or replaceable symbolic links. It cannot protect a future name. For example, a command can create a missing `.env` in a writable project. The next policy build will protect it. Keep mandatory rules unconditional so a missing path stops execution.

Pass the resolved, top-level checkout directory to `gitWorktree(project)`. It reads Git metadata without running Git. It supports an ordinary `.git` directory or a linked checkout whose Git directory sits directly under `<commonDir>/worktrees` and points back to the checkout. A bare repository cannot serve as `project`. Symlinked `.git` entries, submodules and `--separate-git-dir` layouts are unsupported. If discovery or `rules()` throws, stop and verify the checkout before trying again.

Give the project its own rule. Use `mode: "read"` for Git inspection. Writing from a linked worktree requires access to the shared repository, so `mode: "write"` covers the whole common directory, including other worktrees' metadata. In the common directory and each directory under its `worktrees` folder, the helper locks existing `config`, `config.worktree`, `hooks`, `gitdir` and `commondir` entries to read-only access. It also locks the linked checkout's `.git` pointer. Missing files and hooks configured outside those directories need separate protection.

These locks can prevent `git worktree move`, `remove`, `prune` and `repair` from finishing. A move or removal can change the checkout before Git fails to update its metadata. Keep worktree administration separate from sandboxed editing and commits. A grant cannot override these locks.

Keep the handle from the trusted checkout. If either Git directory changes, `git.rules()` throws. Inspect the new location and obtain permission before trusting it. Then call `gitWorktree(project)` again, rebuild the policy and review the action again.

Use `absolutePath(path, { cwd, home })` to expand a path once. For a configured alias, save `pinPath(path, { cwd, home })` and use its `.path`. Before execution, `redirected([pin])` returns `{ path, to }` if it detects a change. Stop and review that destination. An `undefined` result can also occur when a link cannot be resolved. Always check access and let execution recheck the path.


### Review an action

The harness chooses the stages and their order. Agent Kit uses an `Access` value for both the request and the approval. The default is `{ mode: "sandbox", grant: NO_GRANTS }`. Call `checkAccess` first. The `sandbox()` stage trusts the declared grant and approves requests without extras. Execution independently checks the current policy. The remaining requests go to `human()`. The first example's read-only workspace makes this write wait for approval.

```ts
import {
  checkAccess, execute, human, parseReview, resume, review, sandbox, type Answer,
} from "@jmcampanini/pi-sandbox/agent-kit";

const stages = [sandbox(), human()];
const action = { kind: "write", path: `${cwd}/report.txt`, content: "report\n" } as const;
const standard = { mode: "sandbox", grant: NO_GRANTS } as const;
const checked = await checkAccess(policy, action, standard, { engine });
if (checked.status === "refused" || checked.status === "failed") {
  throw new Error(checked.reason.message);
}
const request = {
  action,
  access: checked.access,
  reason: "Save the build report.",
};
const record = await review(request, stages, { policy });
if (record.status === "waiting") {
  const { action, access, reason } = record.request;
  console.log(action, access, reason, record.steps);
} else if (record.status === "approved") {
  console.log(await execute(policy, record, { engine }));
} else {
  console.error(record.by, record.reason);
}
```

Agent Kit returns `checked.access` on `within-policy`, `needs-grant` and `needs-host-approval`. Pass it directly to review. Malformed access returns `refused` with `invalid_grant`. Review, rule construction, record parsing and execution reject malformed access with an exception. The engine API still uses a bare `Grant`. For a sandboxed action, Agent Kit passes the approved grant to the engine. Every Agent Kit execution result includes `mode`, even when execution fails.

The harness renders the approval. Show the action, requested access, optional reason and earlier decisions. Include the working directory for a command and the proposed contents or diff for a write or edit. Check the harness's cancellation signal before presenting or resuming an approval. Cancellation must not be mistaken for a user's denial.

Store reviews in trusted storage under the harness's own call ID. `ReviewRequest` and `Review` are JSON values. They can contain full file contents, commands and reviewer decisions. Execution output contains bytes, so encode it separately for JSON storage. `parseReview` validates the structure of a decoded value and throws on malformed or obsolete records, including records that use a bare grant as `access` or contain a `question`. It cannot authenticate an approval. If validation fails, discard the record and start a new review.

```ts
async function answerReview(saved: string, answer: Answer, currentPolicy: Policy) {
  const waiting = parseReview(JSON.parse(saved));
  if (waiting.status !== "waiting") throw new Error("This review is no longer waiting.");
  const next = await resume(waiting, answer, stages, { policy: currentPolicy });
  if (next.status === "approved") return execute(currentPolicy, next, { engine });
  if (next.status === "denied") return next.reason;
  return next;
}
```

Pass `{ choice: "approve" }` or `{ choice: "deny", text: "..." }`. Only a denial accepts an optional note. With `{ unanswered: "dismissed" }`, the human stage denies the request. With `{ unanswered: "nobody" }`, it passes to the next stage and records its reason in `steps`. An invalid answer rejects the call.

Resume with the same ordered stages, unique nonblank IDs and current context. Execution of the pipeline continues at the waiting stage. Earlier stages are skipped, including any added before it. Start a new review when changing the pipeline or when a policy change should invalidate earlier decisions. Restoring an approval does not establish whether an earlier execution completed. The harness owns duplicate prevention and recovery from uncertain outcomes.


### Edits and commands

An edit describes each replacement in `edits`. The helper reads and applies them in a single call. A missing match returns `edit_not_found`, duplicate matches return `edit_ambiguous` and intersecting matches return `edit_overlap`.

```ts
import { type Action } from "@jmcampanini/pi-sandbox/agent-kit";

const edit: Action = {
  kind: "edit",
  path: action.path,
  edits: [{ oldText: "report", newText: "final report" }],
};
const build: Action = { kind: "run", cwd, command: "npm ci" };
const extras = { ...NO_GRANTS, write: [cwd], network: true };
const buildCheck = await checkAccess(policy, build, { mode: "sandbox", grant: extras }, { engine });
```

Let the caller declare command extras and a reason up front. A command may request existing files or directories in `read` and `write`, IP networking with `network`, or local sockets with `unixSockets`. Review what the access check returns. The optional `blockHint(stderrText, policy)` interprets command diagnostics and can be mistaken.


### Host execution

Host execution runs with the permissions of the harness account. Sandbox path locks, network controls and process isolation do not apply. Allow this mode only if the reviewer may authorize that level of access. If your harness requires confinement, reject host requests and host approvals, including those from rules or custom stages, before execution.

To request it for one `run`, `read`, `write` or `edit`, pass `{ mode: "host" }` to Agent Kit. A host request carries no grant. The check validates the operation and returns `needs-host-approval` on success. The check runs nothing. Host checks and host execution work without a sandbox installation. For sandbox actions, omitting the engine lets Agent Kit create one on demand. If discovery fails, the call rejects.

```ts
const inspect = { kind: "run", cwd, command: "pwd" } as const;
const hostCheck = await checkAccess(policy, inspect, { mode: "host" });
if (hostCheck.status === "needs-host-approval") {
  const pending = await review({ action: inspect, access: hostCheck.access }, stages, { policy });
  console.log(pending.status);
}
```

`sandbox()` passes a host request to the next stage. Human and model approvals keep the requested mode. Show clearly when an action would run on the host. A sandbox refusal, a failed command or an unavailable sandbox never triggers a host retry. A harness can start a separate review to request host execution.

`execute` follows the approval's `access.mode`. Host actions recheck their inputs and use the same file helper, output capture, cancellation, deadlines and process group cleanup. An approved host write creates missing parent directories if the account has permission. Host commands inherit the environment unless you pass `env`. A detached host process can outlive the call on either system.


### Choose reviewers

Place command rules before `sandbox()` so matching denials apply even to routine requests. Rules match literal leading words. Wrappers, alternative spellings and dynamically constructed commands may evade a match. Rely on the engine's policy for enforcement. An approving rule can give a command more access than it requested. A helper can accompany an approved command but cannot approve a line on its own.

```ts
import { rules } from "@jmcampanini/pi-sandbox/agent-kit";

const commands = rules({ rules: [
  { words: ["git", "push"], outcome: "deny", reason: "Publish through CI." },
  { words: ["git", "status"], outcome: "approve", access: standard },
  { words: ["pwd"], outcome: "helper" },
] });
const status = { kind: "run", command: "git status", cwd } as const;
const decision = await review({ action: status, access: standard }, [commands, sandbox(), human()], { policy });
console.log(decision.status);
```

A rule can automatically approve a host action even for a sandbox request. A prefix covers **every argument** that follows it, including arguments that can run other programs. Only configure such a rule when you trust that whole family of commands. For example, this JSON approves the host's working directory command.

```json
{ "words": ["/bin/pwd"], "outcome": "approve", "access": { "mode": "host" } }
```

A matching denial wins. For a plain command line, the longest matching approval prefixes apply per command. Host approval requires every command to have a host approval, including commands that would otherwise count as helpers. Mixed host and sandbox approvals, helper-only companions and unrecognized shell constructs pass to later stages. For sandbox rules the common grant must cover the request. A sandbox rule cannot approve a host request.

The default stage IDs are `rules`, `sandbox`, `human` and `model`. Stages that pass leave the decision to later stages. If no stage decides, the pipeline denies the request.

Use `stage(id, options, reviewer)` for a custom stage. Its reviewer receives `(request, steps, context, answer)`. A custom stage must give a string `reason` when it approves or denies. Command rules have their own format above.

| Stage reply | Required fields besides `outcome` | Optional fields |
| --- | --- | --- |
| `approve` | `access`, `reason` | `data` |
| `deny` | `reason` | `data` |
| `pass` | None | `reason`, `data` |
| `request-approval` | None | None |

Return `{ outcome: "request-approval" }` to wait. The same reviewer receives the answer on resume. Return `{ outcome: "approve", access: request.access, reason: "Within limits" }` to grant the requested access. Omit unused optional fields in rules and stage replies. Explicit `undefined` values fail validation. Enable `exactOptionalPropertyTypes` to catch these mistakes in TypeScript.


## Optional model reviewer

Import the model stage separately. Supply the model and the user's additional review rules when building the stage. Use `additionalRules: []` when there are none. The harness supplies fresh evidence and a connection on each review. This example uses a scripted response so it runs offline.

```ts
import { model, type ReviewerHost } from "@jmcampanini/pi-sandbox/agent-kit/model-reviewer";

const settings = {
  model: { provider: "local", id: "reviewer" },
  additionalRules: ["Deny writes to generated files."],
};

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
const automatic = [commands, sandbox(), model(settings)];
const assisted = [commands, sandbox(), model({ ...settings, advisory: true }), human()];
const assessment = await review(request, automatic, { policy, host });
if (assessment.status === "denied") console.log(assessment.reason);
```

In `automatic`, the model can decide requests that reach it. In `assisted`, it records advice in `steps` and a person decides. For a human fallback on model failure only, put `model({ ...settings, onError: "pass" })` before `human()`. An explicit model denial still ends that review.

- `host.evidence()` supplies events oldest first, excluding the pending call. Use `user` for the person's own prompts and `unverified-user` for injected messages. Tool calls have a tool name and one line of JSON input. Tool results include the tool name and output.
- `host.connect(model)` returns an async function taking a prompt and abort signal. Send `prompt.system` as the system message and `prompt.userMessageParts` in order as a single user message. Return the model's text as one bare JSON object with exactly four fields. Use `outcome` (`"allow"` or `"deny"`), `risk_level` (`"low"`, `"medium"`, `"high"` or `"critical"`), `user_authorization` (`"unknown"`, `"low"`, `"medium"` or `"high"`) and a nonblank string `rationale`. The stage asks once. Extra fields, Markdown fences, malformed responses and a 90-second timeout count as failures.
- Implement `host.progress(message)` for status updates and supply an `AbortSignal` as `host.cancelled` for cancellation. A cancelled reviewer counts as a stage failure. With default settings this yields a denial with `failed: true`. Check the harness's abort signal to distinguish cancellation from a service error.
- For a model denial, `denyingVerdict(record)` exposes the structured verdict. The model's verdict records its assessment. The review stage can still deny an allow verdict when its risk thresholds require it.

The reviewer policy adapts work from [OpenAI Codex](https://github.com/openai/codex). See the [Apache 2.0 license](src/agent-kit/model-reviewer/CODEX-LICENSE) and [notice](src/agent-kit/model-reviewer/CODEX-NOTICE).
