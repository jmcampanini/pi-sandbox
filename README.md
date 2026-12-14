# pi-sandbox

An experimental sandbox for coding agents on Linux and macOS. Routine calls run without prompting. A call that needs more access can ask for it and still run inside the sandbox.

[Install and configure the Pi extension](extensions/sandbox/README.md).


## Library

The host owns settings and sessions and supplies the current policy. The library reviews and executes four actions, `run`, `read`, `write` and `edit`. Review records include the full action, including proposed file contents and text replacements.

- [Pipeline](src/pipeline) asks reviewers in order and can pause for a human answer.
- [Model reviewer](src/model-reviewer) assesses risk and user authorization from the evidence the host provides.
- [Engine](src/engine) enforces file and network access with Bubblewrap on Linux or Seatbelt on macOS.

On Linux, the engine uses a private `/proc` when available. Where the kernel refuses one, including some Sysbox environments, it can use the host's `/proc` read-only. Sandboxed processes can then see host process information.

See the [public API](src/index.ts) and [an example of resuming a review after a restart](test/pi-durable/fit.test.ts).

The reviewer policy adapts work from [OpenAI Codex](https://github.com/openai/codex). See the [Apache 2.0 license](src/model-reviewer/CODEX-LICENSE) and [notice](src/model-reviewer/CODEX-NOTICE).
