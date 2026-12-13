# sandbox

Runs the model's `bash`, `read`, `write`, and `edit` tools inside an operating system sandbox by default. All four use the same review pipeline. Linux uses [Bubblewrap](https://github.com/containers/bubblewrap) and macOS uses Seatbelt (`sandbox-exec`).

The extension replaces Pi's `bash`, `read`, `write`, and `edit` tools. The commands you type with `!` run outside the sandbox, as before.


## Install

Add the package to `packages` in `~/.pi/agent/settings.json`.

```json
{ "packages": ["git:github.com/jmcampanini/pi-sandbox"] }
```

Load one sandbox extension only. If you also install [pi-extensions](https://github.com/jmcampanini/pi-extensions), leave its `sandbox` extension out with the `extensions` filter of that `packages` entry, since both replace the same tools.


## What a sandboxed command can do

By default a command runs in the sandbox without asking anyone. Inside, a command
- has no network
- can read the whole machine, except the paths you set to `"deny"`
- can write only to the working directory, `/tmp`, the folder `$TMPDIR` names, and the repository's git folder

The project's `.pi` folder and git's `hooks` and `config` stay read-only, since each can make a later command run outside the sandbox. Only `"full"` access writes there.

When the sandbox blocks a command, the model can send it again with an `escalation`.

```json
{
  "command": "npm install",
  "escalation": { "reason": "needs the npm registry and cache", "access": { "network": true, "write": ["~/.npm"] } }
}
```

`access` is `"full"` for no sandbox, or an object with `network`, `write` paths, and `read` paths to unhide. With the default stages you approve or deny each escalation in a prompt, and can keep the paths it names open for the session.


## What the file tools can do

`read`, `write`, and `edit` open files inside the same sandbox, under the same path rules. They take no `escalation`, because each call names the one file it needs.

- With the default stages, `read` opens a readable file automatically. The stages see the path before the tool reads the contents.
- The same stages automatically approve `write` and `edit` in writable paths. When a change needs more access, you see the patch and can approve or deny it.
- Pi matches an edit before review. If the file changes during review, the tool stops and asks the model to read it again. Before writing, the extension rechecks that the approval covers the access the file now needs.

```text
Let edit change this file with the sandbox plus write /home/me/app/vendor/retry.js?

*** Update File: /home/me/app/vendor/retry.js
@@
-delay: 100
+delay: 250

> Approve
  Approve, and keep the paths for this session
  Deny
```

Approving opens that file for that call. Keeping it leaves the file open for writing until the session ends, for `bash` as well.

A change to the project's `.pi` folder or to git's `hooks` or `config` asks to run with no sandbox, as a command that writes there must. Once approved, that one file is written with no sandbox.

A path set to `"deny"` cannot be opened by any of the three tools, and nobody is asked. `/sandbox read <path>` or `/sandbox write <path>` opens one for the session. For a file still to be made, name a folder above it that exists.

Each tool acts on the file its path leads to inside the sandbox. A link that the sandbox cannot follow, such as one inside a hidden folder, leads nowhere for these tools either. A write through a link that leads nowhere the sandbox can follow is refused before anyone is asked, and a write whose path a link changed during its review is refused.


## Settings

Settings go under a `sandbox` key in `~/.pi/agent/settings.json` or a project's `.pi/settings.json`. Pi loads a project's settings only once you trust the project. A field you leave out keeps the default shown here.

```json
{
  "sandbox": {
    "enabled": true,
    "network": false,
    "paths": {},
    "stages": [
      { "id": "sandbox", "type": "sandbox" },
      { "id": "human", "type": "human" }
    ]
  }
}
```

- `"enabled": false` turns the extension off. `bash`, `read`, `write`, and `edit` are then Pi's own tools, and nothing is sandboxed or reviewed.
- `network` lets every sandboxed command reach the network.
- `paths` adds path rules to the built-in ones. See [Paths](#paths).
- `stages` is the review pipeline. A list you set replaces the default one, so repeat the stages you want to keep. See [Stages](#stages).

While the sandbox is on, a wrong setting, including a misspelled key, stops every `bash`, `read`, `write`, and `edit` call with a message that names it. Run `/reload` after a fix.


### Paths

Nothing is hidden by default. Unless you add a `"deny"` entry, a sandboxed command can read every file your user can, including `~/.ssh` and other credentials. The only built-in entries are `"."`, `"/tmp"`, and `"$TMPDIR"`, all set to `"write"`.

Each entry gives a file or folder one of three values.
- `"write"` lets a command read and change it.
- `"read"` lets a command read it and change nothing.
- `"deny"` hides it.

```json
{ "sandbox": { "paths": { "~/.ssh": "deny", "vendor": "read", "vendor/patches": "write" } } }
```

- A path no entry covers can be read and not changed. When entries are nested, the deepest one decides, so this example keeps `vendor` read-only except for `vendor/patches`.
- Entries add to the built-in ones, and a project's entries add to the global ones. To change an entry, name the same path with another value, such as `"/tmp": "read"`.
- A path may start with `~`, and a relative one is resolved against the working directory. `paths` keys and the `access` paths of a `rules` stage may also use `$NAME` and `${NAME}` environment variables. An entry that names an unset or empty variable is skipped without an error. Variables are not expanded in escalation paths or in paths typed after `/sandbox read` or `/sandbox write`.
- A path must not lead through a link in a folder you own or can write, since a command could repoint the link. Write the path without it.
- An entry for a path that does not exist is accepted, and nothing warns about it when a session starts. A misspelled `"deny"` entry therefore hides nothing, so run `/sandbox` after changing `paths` and look for entries marked missing.


### Stages

A request passes through the stages in order. Each stage approves it with some access, denies it with a reason for the model, or passes it on. A request no stage decides is denied.

The extension starts one review per valid tool call. Internal operations such as reading a file to match an edit do not start separate reviews. Hidden paths are refused before a file call reaches any stage. To hide a file from sandboxed commands as well, use a `deny` path rule. A veto on the `read` tool alone cannot prevent a shell command from reading the file.

The stage formerly called `sandbox-by-default` is now `sandbox`. Existing settings using the old spelling still load. A stage before `sandbox` can now review ordinary file calls. Without a `sandbox` stage, the other stages decide those calls too.

| Type | What it does |
|---|---|
| `rules` | Decides from a command's words, using rules you write. Passes all file calls on. |
| `sandbox` | Approves a call that needs no additional access. Passes requests for more access to the next stage. |
| `model` | Asks a model to approve or deny. |
| `human` | Asks you. Passes when Pi has no screen to ask on, as in print and JSON modes. |

Every stage needs a `type`. Its `id` defaults to the type, and two stages of one type need ids of their own, since no two stages may share one. Each stage also takes `onError` (`"deny"` or `"pass"`, default `"deny"`), which says what a failing stage counts as, and `advisory` (default `false`), which turns the stage's decision into a note for later stages.

The extension records completed reviews as `sandbox-decision` entries. For changes that require no additional access it omits the patch from this record. Pi still has the original tool call.


#### Rules stage

A rules stage goes in `sandbox.stages`. Put it before `sandbox` when its deny rules should also stop commands sent without an escalation.

```json
{
  "id": "my-rules",
  "type": "rules",
  "rules": [
    { "words": ["gh", "pr", "view"], "outcome": "approve", "access": { "network": true } },
    { "words": ["git", "push", "--force"], "outcome": "deny", "reason": "Use --force-with-lease." },
    { "words": ["head"], "outcome": "helper" }
  ]
}
```

A rule matches any command that starts with its `words`, one shell word to an element. Each rule has one of three outcomes.

- `approve` lets the command run with the rule's `access`, which is `"sandbox"`, `"full"`, or an object with `network`, `write`, and `read`. Without `access` the rule grants `"full"`.
- `deny` stops the line. `reason` replaces the text the model receives.
- `helper` marks a command as harmless next to an approved one. A line of helpers alone is not approved.

A line is denied when any command in it matches a deny rule. It is approved when every command matches an approve or helper rule, at least one approves, and the line is plain. Variables, substitutions, globs, redirects to files, subshells, and loops make a line not plain. The whole line gets the access, helpers included, so grant the narrowest access that works.


#### Model stage

Before you enable a model stage, check what its provider will receive. Placing it before `sandbox` can send ordinary read paths and full write contents to the provider. A read request includes the path only, but earlier tool results in the session can include file contents. The reviewer also receives the working directory, requested access, any escalation reason, your `content` rules, trusted instruction files, earlier stage notes and recent prompts and tool calls.

Put a model stage after `sandbox` so it reviews escalations only. With the stages below the model decides every escalation, and you are asked only when its review fails and the stage has `"onError": "pass"`. With `"advisory": true` you decide every escalation yourself, with the model's verdict shown.

```json
{
  "sandbox": {
    "stages": [
      { "id": "sandbox", "type": "sandbox" },
      {
        "id": "reviewer",
        "type": "model",
        "model": "openai/codex-auto-review",
        "content": ["Repositories under github.com/me are mine and trusted."]
      },
      { "id": "human", "type": "human" }
    ]
  }
}
```

| Setting | Default | Meaning |
|---|---|---|
| `model` | required | The reviewing model, written `provider/id`. Pi must know it and hold credentials for its provider. |
| `files` | `["AGENTS.md"]` | Instruction files the reviewer trusts as your own word. A project's files are read only once you trust the project. |
| `content` | `[]` | Short rules of your own, added to the reviewer's policy. |

The stage is written for `codex-auto-review`, the model OpenAI's Codex uses for the same job. Pi's model list leaves it out. Add it to `~/.pi/agent/models.json` under the provider that serves it for you, then run `/reload`.

```json
{
  "providers": {
    "openai": {
      "models": [
        { "id": "codex-auto-review", "name": "Codex Auto Review", "reasoning": true, "contextWindow": 272000, "maxTokens": 10000 }
      ]
    }
  }
}
```

The reviewer reads your prompts, the session's tool calls and results, and the command with its access and reason. A file change reaches it as the file's path and a patch, with no reason from the model. It never allows a `critical` risk, and allows a `high` one only when your prompts authorize the command. To run a denied command anyway, tell the model you approve it, and the retry is reviewed again. A critical rating or a rule of yours that forbids the command still holds. A review that fails or takes over 90 seconds fails the stage, and `onError` decides what follows.


## Commands

These change the current session only. A restart, `/reload`, `/new`, or `/resume` returns to what the settings say.

- `/sandbox` shows whether the sandbox is on, the network when it was switched, and every path rule.
- `/sandbox off` and `/sandbox on` switch the whole sandbox.
- `/sandbox write <path>` opens a path for writing. `/sandbox read <path>` opens a hidden path for reading.
- `/sandbox network on` and `/sandbox network off` set whether sandboxed commands reach the network without asking, and `/sandbox network` shows it. While it is off, an approve rule or an approved escalation can still give one command the network.

The model cannot run these. `/sandbox` lists each path rule with its access, its source, and a note when the path is missing or its variable is not set. On Linux with no `TMPDIR`, two settings entries, and one path opened for the session, it shows this.

```text
The sandbox is on. /sandbox off switches it.
Paths:
  write  built in  .
  write  built in  /tmp
  write  built in  $TMPDIR  (not set)
  deny   settings  ~/.ssh
  write  settings  ~/.npm  (missing, in force once it exists)
  write  session   /home/me/.cache/pip
```

On macOS a missing path is marked `(missing)`.


## T3 Code

The sandbox works in a Pi thread of [T3 Code](https://t3.gg/code). Before you use it there, run the thread in Full access or install the [t3-full-access](https://github.com/jmcampanini/pi-extensions/blob/main/extensions/t3-full-access/README.md) extension. Otherwise a call that can change something, such as every `bash` call, goes through T3 Code's own approval before the sandbox sees it.

- When the human stage asks about a tool call, T3 Code shows the question in one block, with paths and characters such as `*` exactly as the sandbox wrote them, and the choices `Approve`, `Approve, and keep the paths for this session`, and `Deny`. The second approval appears only when there are paths to keep.
- The question cuts a long command or reason short and says how much it left out.
- When you deny, a second question asks for an optional note to the model.
- T3 Code also lets you type your own answer to the first question. An answer that matches a choice exactly counts as that choice. The sandbox counts any other typed answer as a denial and asks for the note.
- The `/sandbox` commands work from a T3 Code thread.
- T3 Code stops Pi once a thread has been idle for a couple of minutes and starts it again with your next message. That restart returns the sandbox to what the settings say, so the paths you kept for the session and whatever a `/sandbox` command changed are gone. In a thread that another agent started, Pi restarts for every message.
- Under Full access T3 Code asks about no tool, so Pi's `grep`, `find`, `ls`, and every other tool outside the sandbox run unguarded.


## Limits

- Pi's `grep`, `find`, and `ls` tools run outside the sandbox. They are off unless you turn them on, and with them on the model can list and search hidden paths.
- Each file operation of `read`, `write`, and `edit` starts a short-lived process, so these tools answer a few tens of milliseconds later than Pi's own.
- On Linux, when an approved file does not exist yet, the sandbox for that one call opens the nearest existing folder above it. The tool makes only that file and the folders on the way to it.
- Pi tells whether a file is an image from its first bytes, which it reads outside the sandbox once the sandbox has let the file be opened.
- When a folder on the way becomes a link during a review, nothing is written, but folders on the way to a new file may already have been made where the link leads.
- On Linux the file tools run Pi's own program inside the sandbox, so they fail when a `deny` path holds it.
- A change too large for a model stage to read whole fails that stage, as an oversized command does.
- Every command inherits Pi's environment, so a secret held in a variable stays readable.
- A reviewer can approve an escalation that reads a hidden path. That holds for you, for a model stage, and for an approve rule with `read` access.
- Deny rules in a `rules` stage are best effort. A command run through `bash -c`, `env`, `xargs`, or a script is not matched.
- A model stage judges only what it is shown, and text in a tool result can mislead it.
- On Linux an entry for a missing path is skipped until the path exists, so inside a writable folder a command can create that path and use it freely. On macOS the rule applies regardless. An escalation's `write` path must exist on Linux.
- On Linux Bubblewrap needs unprivileged user namespaces, which some distributions turn off. Without them every `bash`, `read`, `write`, and `edit` call fails until you run `/sandbox off` or set `"enabled": false`.
- On Linux a background process a command leaves running is stopped when the command returns. A dev server or watcher that must keep running needs `"full"` access.
- macOS confinement is weaker than Linux, since Seatbelt allows whatever its profile has no rule for. The profile closes the clipboard, the keychain, `open`, and `osascript` scripts that control other apps, so these need `"full"` access. A tool that keeps its login in the keychain, such as `gh`, runs signed out.

Planned work is in [ROADMAP.md](../../ROADMAP.md).


## License

The model stage's reviewer policy in `src/model-reviewer/policy.ts` is adapted from the [OpenAI Codex CLI](https://github.com/openai/codex) under the Apache License 2.0. See [CODEX-LICENSE](../../src/model-reviewer/CODEX-LICENSE) and [CODEX-NOTICE](../../src/model-reviewer/CODEX-NOTICE).
