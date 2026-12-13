# sandbox roadmap

- [x] **An automatic reviewer that uses the Codex models.** The `model` stage reads the command, the escalation, your prompts, and the session's tool calls, and approves or denies. `advisory` lets it advise without deciding.
- [ ] **A stage that attaches the files a command names.** The reviewer cannot open a script before the command runs it or see how much a delete would remove. A stage ahead of it could read the files and folders the command line names and leave their contents as context, with no extra model call.
- [ ] **A setting for which outcomes the reviewer may give.** A model stage approves and denies today, and `advisory` turns both into advice. A setting could name the outcomes it may give, so that a reviewer allowed only to approve passes its denials on to the next stage with the verdict as context, and you decide those yourself.
- [ ] **Limits of the reviewer's policy as settings.** The policy never allows critical risk and allows high risk only with your authorization, and both limits are fixed in the policy text and in code. Settings could move them, such as denying from high risk up. The text and the code have to move together, and each variant needs runs against the real model before it ships.
- [ ] **A stop after repeated denials.** Codex interrupts the turn after three denials in a row or ten of the last fifty reviews, so an agent cannot keep probing the reviewer.
- [ ] **A command to approve a denied escalation.** Approving one of the reviewer's recent denials from a list, as Codex's `/approve` does, would replace telling the model in a prompt.
- [ ] **A second look when the user types during a review.** A verdict reached before a new prompt arrived can rest on authorization the prompt took back. Codex discards such a verdict and reviews again.
- [ ] **Trusted remotes for the reviewer.** Telling the reviewer which git remotes the repository had when the session started would let a requested push through without a rule in `content`.
- [ ] **Seatbelt's denial output on macOS.** Seatbelt writes every denial to the system log with the action and the path. Reading the entries for a command would let the block hint name exactly what was blocked.
- [ ] **A way to learn what was blocked on Linux.** Bubblewrap reports nothing, so the hint reads the program's own error text. Revisit this with a look at system call tracing and seccomp notifications.
- [x] **Support for the file tools.** `read`, `write`, and `edit` open files inside the sandbox, and a change outside the writable paths is reviewed for its one file.
- [ ] **Support for the search tools.** Pi's `grep`, `find`, and `ls` tools run outside the sandbox. `grep` always runs the host's ripgrep, so it needs a way in that the other tools did not.
