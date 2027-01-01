---
name: publish-pr
description: Create a GitHub PR, push changes to an existing PR branch, edit a PR title or body, or draft PR text. Branch updates leave PR text and metadata unchanged unless requested.
compatibility: Requires Bash 5.3+, git, jq, GitHub CLI (`gh`), and a same-repository GitHub checkout on macOS or Linux.
---

# Publish a pull request

Use only the requested action. An open PR does not authorize a push. Ask if the action is unclear. Never use direct `git push`.

| Request | Preparation mode | Publication action |
|---|---|---|
| Create a PR | `publish` | `--create [--draft]` |
| Update the PR branch only | `push` | `--push-only N` |
| Edit the title or body only | `edit` | `--edit N` |
| Push code and edit PR text | `publish` | `--update N` |
| Draft text locally | `draft` | None |

## 1. Prepare

New commits can dismiss existing approvals. Push related changes together. Keep separate commits for independent changes.
Before a push, finish the work, validate it, and make local `pi:` commits. Run:

```bash
bash <skill_dir>/scripts/prepare-pr.sh --summary --mode <mode> [--pr-number N]
```

Pass any specified `--base`, `--reference` (repeatable), or `--template`. Use the returned PR number and `STATE` path. The summary shows the actual base and the last 20 commits. Read files only as needed to verify the changes. Check `commits.json` for omitted checkpoints.

## 2. Publish

For a push, omit `--commit` if `CHECKPOINTS=0`. Otherwise, use `--commit COUNT 'final message'` once per logical change, oldest first. Each group consumes the next COUNT consecutive `pi:` commits. Cover all checkpoints. Omit `pi:` from final subjects. Keep independent changes separate. Never group across a clean commit. Example for one checkpoint:

```bash
bash <skill_dir>/scripts/publish-pr.sh --state <STATE> --push-only 21 --commit 1 'fix: preserve empty fields'
```

For PR text, load `writing-style` if available and read [writing.md](references/writing.md). For `draft`, return the text and stop. Creation requires a title and body. For `--edit N` or `--update N`, supply only the requested fields. Example with clean commits:

```bash
bash <skill_dir>/scripts/publish-pr.sh --state <STATE> --create --title 'Preserve empty fields' --body-file - <<'PR'
<PR body>
PR
```

For splits, rebases, templates, metadata, file inputs, or recovery, see [workflow.md](references/workflow.md). Never bypass a refusal. Prepare again if state changes.

After creation, use the new PR URL to claim it with `rex_pr_ownership` (`action: "claim"`) and link it with `workspace_link_pr`, if those tools are available. If the URL is missing, look up the new PR. Report any claim or link failure. Do not repeat creation.

After creation outside an active workspace, call `set_terminal_title` from the main Pi session if available. Use `repo#123`. Keep the workspace title if `workspace_link_pr` is available, even if the link fails.

Return `PR` and `NEW_COMMITS` links. State when PR text stayed unchanged. Mention only validation failures, omissions, or material risks. Do not make another checkpoint without new changes.
