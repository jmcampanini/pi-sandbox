# pi-sandbox

An operating system sandbox for coding agents, with a review pipeline for requests that need more access. Linux uses [Bubblewrap](https://github.com/containers/bubblewrap) and macOS uses Seatbelt (`sandbox-exec`).

The library under `src/` imports no agent harness, so the same sandbox serves any of them.


## Modules

- **engine** confines one program. It turns path rules and a grant into a policy, starts a program under that policy, runs file reads and writes inside the same sandbox, and reads a failed command's output for signs that the sandbox blocked it.


## What a sandboxed program can do

A policy gives each path one of three reaches.
- `"write"` lets a program read and change it.
- `"read"` lets a program read it and change nothing.
- `"deny"` hides it.

A path no rule covers can be read and not changed. When rules are nested, the deepest one decides. The repository's git folder is writable, and git's `hooks` and `config` stay read-only whatever is granted, since each can make a later command run outside the sandbox. A host can name more folders that stay read-only the same way.


## Limits

- On Linux Bubblewrap needs unprivileged user namespaces, which some distributions turn off.
- On Linux a rule for a missing path is skipped until the path exists. On macOS the rule applies regardless.
- On Linux a background process a program leaves running is stopped when the program returns.
- macOS confinement is weaker than Linux, since Seatbelt allows whatever its profile has no rule for. The profile closes the clipboard, the keychain, `open`, and `osascript` scripts that control other apps.
- On macOS a program can write to every device under `/dev` that your user can, since macOS has no `/dev` to give the sandbox for its own. A protected folder above `/dev`, such as the root folder, leaves those devices writable. A path rule that denies writing to a folder above `/dev` denies them too, unless that folder is protected as well, and a shell then cannot write to `/dev/null`.
- Every program inherits the environment of the process that starts it, so a secret held in a variable stays readable.
