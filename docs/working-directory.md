# Session working directory

`extensions/working-directory.ts` adds an explicit directory selection for the
current session. Worktree creation does not change this selection.

- Use `/cwd` to show the selected directory.
- Use `/cwd <path>` to select a directory. Enter the path without shell quotes.
  Spaces are permitted. Relative paths use the current selection; `~` uses the
  home directory.
- The model uses `set_working_directory` when it starts work in a worktree.
- The `cwd:` status field is shown only when the selection differs from the
  launch directory. It uses `~` for the home directory prefix and no surrounding
  quotes for normal paths. Paths with control characters use JSON escaping.

The selection applies to `read`, `write`, `edit`, `find`, `grep`, `ls`, `bash`,
`git`, `gh`, `launch_pi`, and `create_workspace`. Relative paths and `cwd`
arguments use the selection. Existing tool forms still accept absolute path
and `cwd` overrides. The [workspace batch forms](file-tools.md) of `write` and
`edit` accept only relative paths and use the selected directory as their root.
The agent-tools extension also uses the selection to generate search result
paths. New subagents use the selection. Retained subagents keep their own
directories.

Both `!` and `!!` use the selection. In TUI mode, `!!` retains direct terminal
access. This works with either extension load order for `interactive-shell.ts`
and `working-directory.ts`.

The selection is stored on the active session branch. It survives reload and
resume. Tree navigation restores that branch's selection. Invalid selections
leave the current selection unchanged. If a selected directory is removed,
commands fail instead of using the launch directory. Use an absolute path with
`/cwd` to select an existing directory.

This is a tool-directory override, not a change to the Pi process directory.
Pi's built-in footer directory, file completion, project trust, loaded project
instructions, skills, workspace commands, and other extension defaults do not change. Existing
subagents and background jobs keep their original directories. Start a new Pi
session in the target directory when you need different project resources.

Path-policy extensions must use the selected directory from
`extensions/shared/working-directory.ts`. A `tool_call` handler that runs before
the directory handler sees relative input and Pi's original `ctx.cwd`, not the
final target. Do not use this override with a path-policy extension that assumes
that `ctx.cwd` is the tool directory.
