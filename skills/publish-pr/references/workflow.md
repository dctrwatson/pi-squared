# Publish PR workflow reference

## Preparation

```bash
bash <skill_dir>/scripts/prepare-pr.sh --summary --mode <draft|publish|push|edit> \
  [--base <branch>] [--pr-number <number>] [--reference <issue-or-pr>]... \
  [--template <basename-or-path-suffix>]
```

`--summary` prints `context.md` directly. `STATE` identifies `state.json`. Without `--summary`, the command lists artifact paths instead. For a branch diff, `CHECKPOINTS` counts all `pi:` commits, including those outside the 20 displayed commits. `commits.json` has the full history, messages, and links. Use `diff-stat.txt`, `changed-files.txt`, or selected parts of `diff.patch` as needed. Do not paste the full diff into the conversation.

- `push` and `publish` require a clean worktree. `push` requires an existing PR and skips templates and recent titles.
- `edit` requires an existing PR. It permits local changes and does not fetch branches or require local commits. `edit` and `publish` save current PR text in `existing-pr.json` for an existing PR.
- `draft` permits a dirty worktree. Its diff excludes worktree changes. It authorizes no publication.

An existing PR supplies its actual base. Its head must use the same repository and local branch. For a push, the GitHub head must match `origin/<branch>`. A conflicting `--base` stops preparation. If multiple open PRs use the branch, specify `--pr-number`.

For `publish` or `draft`, select a template from the base branch. If there are multiple templates, ask the user only when a body needs a template and the choice is unclear. Follow [writing.md](writing.md) for PR text.

## Commit groups

For two related checkpoints, a clean commit, and one independent checkpoint, use:

```bash
bash <skill_dir>/scripts/publish-pr.sh --state <STATE> --push-only 21 \
  --commit 2 'fix: preserve empty fields' --commit 1 'docs: explain the output format'
```

The helper expands the counts into an explicit plan. It verifies that the groups cover all checkpoints in order, without gaps inside a group or changes to clean commit messages. It rejects merges and final subjects that start with `pi:`. It saves a backup ref before it rewrites history. For a single checkpoint at `HEAD`, it amends the commit without a rebase. The final tree must match the prepared tree.

If one checkpoint contains independent changes, split the unpushed changes with explicit Git staging. Make the required commits, validate, and prepare again. Do not simulate a split with a plan.

### Separate cleanup with message files

To inspect the rewritten history before a push, write a JSON plan and message files. Use full SHAs from `commits.json` in chronological order. Message paths are relative to the plan file unless absolute.

```json
{
  "version": 1,
  "expected_head": "<prepared HEAD>",
  "groups": [
    {
      "commits": ["<oldest checkpoint SHA>", "<next checkpoint SHA>"],
      "message_file": "commit-1.txt"
    },
    {
      "commits": ["<checkpoint SHA>"],
      "message_file": "commit-2.txt"
    }
  ]
}
```

```bash
bash <skill_dir>/scripts/apply-commit-plan.sh <STATE> <plan.json>
```

Use the returned `STATE` for publication without `--commit`. If there are no checkpoints, use preparation state directly. An empty `groups` array also validates a clean history without a rewrite.

## PR text and metadata options

Use `--title-file <path>` instead of `--title <text>` to supply a one-line title from a file. Use `--body-file <path>` for a Markdown file or `--body-file -` for a nonempty body from standard input. Quote the here-document delimiter to preserve Markdown and shell characters.

`--edit N` and `--update N` require at least one text field. Omitted fields stay unchanged. `--edit` checks PR identity, open state, head, base, and text against prepared state. It does not check or change local history. `--push-only` rejects text and metadata options. Use repeatable `--reviewer`, `--label`, or `--assignee` only when requested with `--create` or `--update`. Use `--draft` only with `--create`. Creation stops before a push if preparation found an existing PR.

## Manual rebases and stacked PRs

Complete an intentional rebase against the prepared base before commit cleanup. Inspect each conflict. If the intended result is clear, resolve it, run `git add <resolved-path>...`, then `git rebase --continue`. Otherwise, run `git rebase --abort` and ask the user. Validate and prepare again.

For a stacked PR, use its actual base, usually the parent branch. A squash merge replaces the parent commits. Do not assume a rebase of the child onto `main` is correct. Inspect the child diff. Rebase or recreate only the required child commits.

## Push checks and recovery

Before a push, the helper checks the worktree, branch, head, merge base, remote base, remote branch, and outgoing subjects. It uses a normal push for a new or fast-forward branch. For a non-fast-forward existing-PR update, it uses `--force-with-lease=refs/heads/<branch>:<captured-remote-PR-head>` only with that exact prepared PR head. Without an existing PR, cleanup also requires a matching backup ref and proof that the remote branch was an ancestor before cleanup. Never use plain `--force` or direct `git push`.

If a check fails, inspect the state and prepare again. If inline cleanup succeeded, its `STATE` contains the new head and backup ref. `cleanup.log` is beside that file. Do not repeat cleanup on an already clean branch.

A push can succeed before a GitHub operation fails. Verify the remote branch and PR before a retry. If only a requested text edit remains, use `edit`. If creation succeeded but the URL is missing, look up the PR. Do not create it again. Authorization does not extend to later publication.

`NEW_COMMITS` lists up to 10 new commit links, oldest first, excluding commits already on the remote branch. `RESULT` contains the full PR history and links for a push.
