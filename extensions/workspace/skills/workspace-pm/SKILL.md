---
name: workspace-pm
description: Use when work depends on or changes durable workspace records, or when you delegate implementation through PR merge.
---

# Workspace PM

Use the `Active workspace PM` path for reads and Git commands. It is a separate Git repository. In an adopted worktree, `../pm/` is a batch tool alias only. This skill grants no write, commit, or lifecycle authority. Use one assigned PM writer. Read-only and source-only helpers propose updates to the parent. The parent integrates durable findings.

- Before work that depends on records, read the PM `README.md` if present and the relevant records together. Reuse them until they change.
- At a milestone, review round, or handoff, record changes to requirements, plans, tasks, status, decisions and rationale, or research. Skip routine progress. Link to commits and PRs instead of copying their contents. Save blockers, decisions, and open risks before a pause or handoff.
- Prefer one existing record. Add a short Markdown file only when necessary. From the source root, batch related `edit` or `write` operations with `../pm/<file>` paths.
- Review the PM diff once per checkpoint. When authorized, commit owned PM changes together, separately from source. Otherwise report them to the parent.
- Keep code and deliverable documentation in the source repository. Do not store transient reasoning, conversations, logs, or secrets in PM.

## Delegated implementation

When you manage implementation through subagents:

- Use one task-lifetime implementation subagent for each context-bounded task.
- Retain that subagent until every PR from the task is merged. Do not stop it after initial validation, independent review, PR creation, or approval.
- Keep retained implementers idle when they have no current work. Idle subagents do not use the four concurrent work slots.
- Route accepted findings from independent reviewers and PR reviewers to the same implementation subagent. Reuse it for fixes and follow-up validation.
- Stop it before merge only when the user explicitly ends the task, approves a replacement, or accepts a final non-merge disposition for every associated PR.
- Keep independent reviewers separate from the implementation subagent. The manager owns feedback dispositions and directs accepted fixes.
- In the task or handoff, summarize each PR feedback round once. Include dispositions, fixes, validation, and open items. Record changes to the implementation subagent's assignment and lifecycle.
