# pi-sandbox

An operating system sandbox for coding agents, with a review pipeline for tool calls. Linux uses [Bubblewrap](https://github.com/containers/bubblewrap) and macOS uses Seatbelt (`sandbox-exec`).

The repository holds two things.

- **[The sandbox extension for Pi](extensions/sandbox/README.md)** reviews `bash`, `read`, `write`, and `edit` calls through the same pipeline. By default, calls that need no extra access run in the sandbox without prompting. Its README covers installing it, its settings, and its limits.
- **The library** under `src/` is what the extension is built from. It imports no agent harness, so the same sandbox serves any of them.

Planned work is in [ROADMAP.md](ROADMAP.md).


## The library

- **engine** confines one program. It turns path rules and a grant into a policy, starts a program under that policy, runs file reads and writes inside the same sandbox, and reads a failed command's output for signs that the sandbox blocked it.
- **pipeline** runs the configured stages on a request and records what each one did. It includes the `rules`, `sandbox`, and `human` stage types.
- **model-reviewer** is the `model` stage type, which asks a model to approve or deny.
- **The main entry** joins the three. It reads a host's `sandbox` settings and holds the steps of a tool call that are the same in every harness.


### What a sandboxed program can do

A policy gives each path one of three reaches.
- `"write"` lets a program read and change it.
- `"read"` lets a program read it and change nothing.
- `"deny"` hides it.

A path no rule covers can be read and not changed. When rules are nested, the deepest one decides. The repository's git folder is writable, and git's `hooks` and `config` stay read-only whatever is granted, since each can make a later command run outside the sandbox. A host can name more folders that stay read-only the same way.


### How a request is reviewed

A request passes through the stages in order. Each stage approves it with some access, denies it with a reason for the model, or passes it on. A request no stage decides is denied. The extension's README lists the [stage types and their settings](extensions/sandbox/README.md#stages).

The default list is `sandbox` followed by `human`. The first stage approves a call that asks for no extra access. It passes other calls to the next stage. The engine still enforces the policy when the program runs, regardless of which stage approved it.

A stage can stop the review to ask a question. The review is then a plain JSON value that holds the request, what every earlier stage did, and the question. `resume` takes that value with the answer and goes on from the stage that asked, so a host can wait in place or store the review and come back to it after a restart.

A question has a prompt, the detail it is about, choices, and room for a note in the answer. With no choices it is answered with text alone. A host with nobody to ask says so as its answer, and the human stage passes.

A host can add stage types of its own, which settings can then name. A stage type says which settings it takes, reads them, and builds its stage for one tool call.


### The steps of a call

A host turns a tool call into a sandboxed run with these, in order.

- `readSettings` reads the `sandbox` settings once, and `openSandbox` puts them together with what the session holds into what a call runs with, or says why nothing can run.
- After checking for hidden paths, build one request per call with `bashRequest`, `readRequest` or `changeRequest`. A read carries the path. A change carries a patch and the access the target needs. A bash escalation keeps only the additional access requested.
- `review` and `resume` decide the request with the stages `stagesFor` builds.
- For a file change, call `approvedChangeAccess` with the live sandbox and target before starting the write helper. It refuses a change that needs more than the approval covers. Reads use the existing sandbox.
- `policyFor` builds the policy, `approvedLaunch` prepares an approved command, and `denialText` words a denial for the model.
- `run` starts the launch, and `blockHint` reads a failed command's output for signs of a block.

The paths kept open for a session and its network switch are plain data that the host stores and passes in.

[test/pi-durable](test/pi-durable/fit.test.ts) runs these steps inside a [pi-durable](https://www.npmjs.com/package/@earendil-works/pi-durable) harness. Its `bash` tool stores a review that stopped at a question as the call's checkpoint, parks on a signal, and resumes with the answer, across a restart of the harness. It is the place to start from for a pi-durable app.


## Limits

- On Linux Bubblewrap needs unprivileged user namespaces, which some distributions turn off.
- On Linux a rule for a missing path is skipped until the path exists. On macOS the rule applies regardless.
- On Linux a background process a program leaves running is stopped when the program returns.
- macOS confinement is weaker than Linux, since Seatbelt allows whatever its profile has no rule for. The profile closes the clipboard, the keychain, `open`, and `osascript` scripts that control other apps.
- Every program inherits the environment of the process that starts it, so a secret held in a variable stays readable.
- Deny rules in a `rules` stage are best effort. A command run through `bash -c`, `env`, `xargs`, or a script is not matched.
- A model stage judges only what it is shown, and text in a tool result can mislead it.
- A command or a change too large for a model stage to read whole fails that stage.
- Nothing builds or publishes the library, so a program outside this repository has no supported way to install it yet.


## License

The model stage's reviewer policy in `src/model-reviewer/policy.ts` is adapted from the [OpenAI Codex CLI](https://github.com/openai/codex) under the Apache License 2.0. See [CODEX-LICENSE](src/model-reviewer/CODEX-LICENSE) and [CODEX-NOTICE](src/model-reviewer/CODEX-NOTICE).
