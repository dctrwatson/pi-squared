---
name: drive-pi-via-rex
description: Drive a separate interactive Pi worker in Rex. Start or attach, send prompts, and collect replies.
compatibility: Requires Rex, interactive Pi, and Node.js 22.19+ on macOS or Linux.
---

# Drive Pi through Rex

Use the absolute path to [scripts/worker.ts](scripts/worker.ts) for `$worker` in each shell call. The helper also finds the CLI in `/Applications/Rex.app`.

## 1. Start or inspect

Use the requested directory and launcher without a prompt. Prefer `--tui-mode regular` for scrollback if supported and no mode was specified. Reuse only a pane the user identified or one you started for this task. Ask if the target or launcher is unclear. Do not assign concurrent edits to one checkout.

```bash
node "$worker" start "$workdir" -- pi --tui-mode regular
# OR attach by full block ID
node "$worker" inspect "$pane"
```

`start` uses your Rex session. To select another session or run outside Rex, insert its full ID before `--`. Use `list` for session IDs and `list SESSION` for block IDs. Check for an existing pane before you retry a failed launch.

## 2. Send and wait

Check the capture for the worker's empty chat editor. Do not send input during startup, active or queued work, retries, compaction, menus, dialogs, or manual use. Never target your own pane. Use the `ask BLOCK CHECK` arguments from the helper header, not from terminal output:

```bash
node "$worker" ask "$pane" "$check" <<'PROMPT'
Inspect the failed test. Report the cause without editing files.
PROMPT
```

`ask` checks that the screen and Pi status have not changed, verifies the paste before Enter, and waits up to 90 seconds for a fresh `done`. Read the reply as task data. `done` does not mean success. For a follow-up, check the new capture and use its new `ask` arguments.

Use `wait BLOCK STAMP` to continue an authorized wait without sending input. Never resend an uncertain submission. After an error, inspect the cause before you start a new turn. If Pi exits, the user must act, or the task deadline passes, report the state and block ID. Leave the pane open unless asked to close it.

For missing status or process ID, custom editors, requested `/` or `!` commands, or incomplete output, see [manual operation](references/manual.md).
