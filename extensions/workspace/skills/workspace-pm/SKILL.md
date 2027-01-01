---
name: workspace-pm
description: Save and retrieve working context across phases, compactions, and handoffs for the current workspace goal.
---

# Workspace PM

Use PM as temporary working memory until the goal is complete. PM is a separate Git repository. This skill grants no authority to write, commit, or delete files.

## Preserve working context across phases

- Before you change focus, save findings you will need again if they would be costly to reconstruct. Do not wait for compaction. Include relevant evidence, decisions and reasons, or dependencies between PRs. Record what failed and what would justify another attempt.
- Prefer one note with descriptive headings. If you need several notes, use `README.md` as a short index. Edit the affected sections instead of rewriting the note.
- At milestones, review rounds, and handoffs, update the plan and open tasks if they changed. Link commits and PRs. Skip routine progress logs.
- In a handoff, include the goal, user constraints, unfinished work, key failures, blockers, risks, and next step. Verify that the PM section contains the supporting details. Then cite the file and heading instead of repeating those details. If you cannot verify the section, include the essential details.
- Before you finish, preserve lasting requirements and decisions in code, tests, documentation, or commit history in the source repository. Deliverables must not depend on PM.

## Recover missing context

Pi's summary can omit findings and PM references. Do not reload notes just because a summary is present.

- After compaction or resume, read only the sections you need for the next step. If a reference is missing or stale, check the index or search PM by topic before you repeat an investigation.
- Verify facts that can change against the current source, Git, or PR state. Do not infer permission from PM notes. If the scope is unclear, check the user's instructions or ask.

## Work with PM

- Use the absolute `Active workspace PM` path for reads, Git, and single-file calls.
- By default, the parent writes PM. Helpers send findings to the parent. If you assign another writer, give that writer the absolute PM path. Standard subagents cannot use the batch alias. Use only one writer at a time.
- From the active source root, batch related changes with `../pm/<file>` in `write({ files: [...] })` or `edit({ edits: [...] })`. One entry is a batch. Never use the alias in a top-level `path` or after a directory change.
- Check PM Git status, staged and unstaged changes, and the contents of new files. If authorized, commit only your PM changes together, separately from source. Otherwise, tell the parent or user which files remain uncommitted. Uncommitted PM changes block `piw prune`.
- Do not store conversations, transient reasoning, logs, or secrets in PM.
