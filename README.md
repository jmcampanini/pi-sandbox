# pi-sandbox

An operating system sandbox for coding agents, with a review pipeline for requests that need more access. Linux uses [Bubblewrap](https://github.com/containers/bubblewrap) and macOS uses Seatbelt (`sandbox-exec`).

The library under `src/` imports no agent harness, so the same sandbox serves any of them.


## Modules

- **engine** confines one program. It turns path rules and a grant into a policy, starts a program under that policy, runs file reads and writes inside the same sandbox, and reads a failed command's output for signs that the sandbox blocked it.
- **pipeline** reviews a request for more access. It runs a list of stages over the request and records what each one did, and it holds the `sandbox-by-default`, `rules`, and `human` stage types.
- **model-reviewer** is the `model` stage type, which asks a model to approve or deny.


## What a sandboxed program can do

A policy gives each path one of three reaches.
- `"write"` lets a program read and change it.
- `"read"` lets a program read it and change nothing.
- `"deny"` hides it.

A path no rule covers can be read and not changed. When rules are nested, the deepest one decides. The repository's git folder is writable, and git's `hooks` and `config` stay read-only whatever is granted, since each can make a later command run outside the sandbox. A host can name more folders that stay read-only the same way.


## How a request is reviewed

A request passes through the stages in order. Each stage approves it with some access, denies it with a reason for the model, or passes it on. A request no stage decides is denied.

| Type | What it does |
|---|---|
| `sandbox-by-default` | Approves a command with no escalation, to run in the default sandbox. Passes an escalation or a file change on. |
| `rules` | Decides from a command's words, using rules you write. Passes a file change on. |
| `model` | Asks a model to approve or deny. |
| `human` | Asks a person. Passes when nobody could be asked. |

Every stage has a `type`. It also takes an `id`, which defaults to the type and must be written out when two stages share one, `onError` (`"deny"` or `"pass"`, default `"deny"`), which says what a failing stage counts as, and `advisory` (default `false`), which turns the stage's decision into a note for later stages.

A stage can stop the review to ask a question. The review is then a plain JSON value that holds the request, what every earlier stage did, and the question. `resume` takes that value with the answer and goes on from the stage that asked, so a host can wait in place or store the review and come back to it after a restart.

A question has a prompt, the detail it is about, choices, and room for a note in the answer. With no choices it is answered with text alone. A host with nobody to ask says so as its answer, and the human stage passes.

A host can add stage types of its own, which settings can then name. A stage type says which settings it takes, reads them, and builds its stage for one tool call.


## Limits

- On Linux Bubblewrap needs unprivileged user namespaces, which some distributions turn off.
- On Linux a rule for a missing path is skipped until the path exists. On macOS the rule applies regardless.
- On Linux a background process a program leaves running is stopped when the program returns.
- macOS confinement is weaker than Linux, since Seatbelt allows whatever its profile has no rule for. The profile closes the clipboard, the keychain, `open`, and `osascript` scripts that control other apps.
- Every program inherits the environment of the process that starts it, so a secret held in a variable stays readable.
- Deny rules in a `rules` stage are best effort. A command run through `bash -c`, `env`, `xargs`, or a script is not matched.
- A model stage judges only what it is shown, and text in a tool result can mislead it.
- A command or a change too large for a model stage to read whole fails that stage.


## License

The model stage's reviewer policy in `src/model-reviewer/policy.ts` is adapted from the [OpenAI Codex CLI](https://github.com/openai/codex) under the Apache License 2.0. See [CODEX-LICENSE](src/model-reviewer/CODEX-LICENSE) and [CODEX-NOTICE](src/model-reviewer/CODEX-NOTICE).
