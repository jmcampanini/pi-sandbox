# Pi sandbox

Pi runs the agent's `bash`, `read`, `write` and `edit` calls in a sandbox. By default, routine calls run automatically and Pi asks before granting extra access.

**Files are readable by default, including credentials.** Commands also inherit Pi's environment. Hide sensitive paths and keep secrets out of the environment.


## Setup

On Linux, install [Bubblewrap](https://github.com/containers/bubblewrap) and enable unprivileged user namespaces. On macOS, the extension uses Seatbelt.

Add `git:github.com/jmcampanini/pi-sandbox` to `packages` in `~/.pi/agent/settings.json`. Load only one sandbox extension.

Configure `sandbox` in that file or in a trusted project's `.pi/settings.json`. Project lists replace global lists, so repeat any locks you need. This entry in `sandbox.paths` keeps SSH keys hidden even after an approval.

```json
{ "path": "~/.ssh", "mode": "deny", "locked": true }
```

- **Paths** default to read-only outside the working directory, temporary directories and Git metadata. The most specific rule wins within any parent lock. The project's `.pi` directory, Git hooks and Git configuration stay read-only.
- **Network** access is off unless you enable `sandbox.network` or approve it for a command.
- **Review** defaults to `sandbox` followed by `human`. In `sandbox.stages`, put `rules` or `model` first to review routine calls too. A model provider can receive prompts, tool results and proposed file contents.

Run `/reload` after changing settings. Use `/sandbox` to inspect the current policy. The `read <path>`, `write <path>`, `network on|off` and `on|off` subcommands change only this session.


## Limits

- Turning the sandbox off disables review and confinement. Commands you type with `!` and other tools such as `grep`, `find` and `ls` run outside it.
- Shell rules can miss commands inside scripts or wrappers. Use locked paths to protect files.
- On Linux, ordinary rules for missing paths take effect once they exist. Creating a file can require opening its nearest existing parent to the writer.
- On macOS, Seatbelt restricts access to services such as the clipboard and Keychain.
- Pi checks image headers outside the sandbox after the sandbox allows the file to open.
