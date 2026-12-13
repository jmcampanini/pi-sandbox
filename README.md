# pi-sandbox

An operating system sandbox for coding agents, with a review pipeline for tool calls. Linux uses [Bubblewrap](https://github.com/containers/bubblewrap) and macOS uses Seatbelt (`sandbox-exec`).

The repository holds two things.

- **[The sandbox extension for Pi](extensions/sandbox/README.md)** reviews `bash`, `read`, `write`, and `edit` calls through the same pipeline. By default, calls that need no extra access run in the sandbox without prompting. Its README covers installing it, its settings, and its limits.
- **The library** under `src/` is what the extension is built from. It imports no agent harness, so the same sandbox serves any of them.

Planned work is in [ROADMAP.md](ROADMAP.md).


## The library

The host supplies the current policy, a list of review stages, and a request in two parts. The reviewer sees the action and the access it needs. After approval the engine runs the program the host supplied, with the approved access for that call. The host owns settings, session changes and storage.

```ts
import { execute, human, review, run, sandbox, type Policy, type Request } from "./src/index.ts";

const cwd = process.cwd();
const command = "git status --short";
const policy: Policy = { network: false, paths: [{ path: cwd, mode: "write" }] };
const request: Request = {
  review: { id: "call-42", action: { kind: "run", command, cwd }, access: "sandbox" },
  execution: run(command, { cwd }),
};

const { state, ...record } = await review(request.review, [sandbox(), human()]);
if (state.is === "approved") {
  const result = await execute(policy, { ...record, state }, request.execution);
  console.log(result.requestId, result.exitCode, result.output.toString());
}
```

The caller is trusted. It must pair the reviewed action with the right executable, arguments, environment and input. The library does not compare the two. Keep the payload available separately if a review may pause. Use the host's call ID to correlate the request, decision and output.


### Preparing the call

[The main entry](src/index.ts) provides `run`, `read` and `write` to build execution payloads. A host can also supply its own program. Each review action describes one operation.

| Action | What reviewers see | What the host supplies to execute |
|---|---|---|
| `run` | Command and working directory | A shell invocation |
| `read` | File path | A reader for that file |
| `write` | File path and a diff for review | A writer and the final bytes on standard input |

Creating, replacing and editing a file all use `write`. For a small edit in a large file the host can show only the changed lines. It owns matching edits, showing an accurate diff and checking for stale contents. Pi shows the entire new text for a replacement. Execution rechecks the target against the current policy and refuses a write that needs more than its approval covers.

Use absolute paths with links resolved. A request's `access` is `"sandbox"` if the current policy suffices. For extra access, supply `{ network, read, write }` with a boolean and two path lists. A command may include a `reason`. To calculate the extra access, pass the result of `resolvePolicy(policy, "sandbox", { cwd, home })` to `additionalAccess` or `writeAccess`.


### Reviewing and resuming

[The pipeline](src/pipeline) runs an ordered array of stages. A stage approves, denies, passes or asks a question. Without a decision the pipeline denies. Advisory stages leave evidence for later stages. Construct the built-ins with `rules({ policy, rules: myRules })`, `sandbox()`, `model({ model: reviewer, content, host })` and `human()`. Hosts can also supply their own `Stage` objects. Give each stage a unique ID.

The default Pi pipeline starts with `sandbox`. It approves requests that ask for no additional access. A shell command may still fail when the operating system enforces the policy. Put a stage first when it should also see routine calls.

[The model reviewer](src/model-reviewer) uses the host's evidence, verified prompts, earlier stage notes and explicit policy additions. Its verdict includes risk and authorization. See the [Pi stage examples](extensions/sandbox/README.md#stages).

A waiting review is JSON containing the request, completed steps and question. Pass it to `resume` with the answer and stages. The stage that asked receives the answer. If it disappeared, review starts over. The [pi-durable example](test/pi-durable/fit.test.ts) checkpoints a question and resumes after restarting the host.


### Enforcing the policy

[The engine](src/engine) combines the active policy with the approved grant and launches the program in Bubblewrap or Seatbelt. It cleans up after the program exits. Supply `onOutput` to stream output instead of buffering it.

A policy contains `network` and a list of `{ path, mode, locked? }` rules. Paths default to read-only. The deepest rule wins, subject to every lock above it. A locked `read` rule prevents writes. A locked `deny` rule keeps the path hidden even under a more specific grant. Ordinary approvals can add network or path access. Every approved execution stays in the sandbox.

The repository's git folder is writable by default. Git's hooks and configuration stay read-only because either can cause a later command to run outside the sandbox. For a file that does not yet exist, Linux may have to grant the nearest existing parent to the writer. Only pass a trusted program that creates the reviewed file.


## Limits

- On Linux Bubblewrap needs unprivileged user namespaces, which some distributions turn off.
- On Linux ordinary rules for missing paths take effect once the path exists. A lock under a writable folder can require a temporary mount point or prevent launch if its parent is missing. On macOS the rule applies regardless.
- On Linux a background process a program leaves running is stopped when the program returns.
- macOS confinement is weaker than Linux, since Seatbelt allows whatever its profile has no rule for. The profile closes the clipboard, the keychain, `open`, and `osascript` scripts that control other apps.
- A program inherits the host environment unless the host supplies one. Keep secrets out of the environment you pass.
- Deny rules in a `rules` stage are best effort. A command run through `bash -c`, `env`, `xargs`, or a script is not matched.
- A model stage judges only what it is shown, and text in a tool result can mislead it.
- A command or a change too large for a model stage to read whole fails that stage.
- Nothing builds or publishes the library, so a program outside this repository has no supported way to install it yet.


## License

The model stage's reviewer policy in `src/model-reviewer/policy.ts` is adapted from the [OpenAI Codex CLI](https://github.com/openai/codex) under the Apache License 2.0. See [CODEX-LICENSE](src/model-reviewer/CODEX-LICENSE) and [CODEX-NOTICE](src/model-reviewer/CODEX-NOTICE).
