# Workspace extension

Use this extension to bind a Git branch to one Pi session. A workspace can also have pull request links and a managed Git worktree.

Install this package as a global Pi package. Put `bin/piw` on your `PATH`. The launcher requires the workspace extension.

## Commands

- `/workspace` and `/ws` open the local workspace picker.
- `/ws <branch>` switches to a local branch workspace.
- `/ws branch:<branch>` forces a local branch target. Use it for a branch named `new`, `describe`, `prune`, or a pull request number.
- `/ws <number>`, `/ws #<number>`, and `/ws <pull-request-url>` open a GitHub pull request workspace. URLs can end in `/files`, `/commits`, `/checks`, or `/conversation`.
- `/ws <target> --worktree` and `/ws --worktree <target>` use a managed worktree when the target is not already in one.
- `/ws --worktree` promotes the clean, non-`main` primary workspace into a managed worktree. Pi forks its session for the new working directory.
- `/ws new` starts a fresh Pi session and binds it to the current branch workspace. It replaces the branch's saved workspace-session binding.
- `/ws new <branch>` creates a branch in a managed worktree and switches the current Pi session.
- `/ws new <branch> --from <ref>` selects the base ref. Use `--from current` to use the current commit.
- `/ws new <branch> --name <text> --description <text>` sets optional workspace labels as it creates the branch. You can use either label on its own.
- `/ws new <branch> --no-worktree` creates the branch in the primary checkout instead. The explicit `--worktree` option remains supported.
- `/ws describe [branch] --name <text> --description <text>` updates labels for an existing workspace on a local branch. You can use either label on its own. The branch must already have workspace state; this command does not create a workspace. If you omit `branch`, the command uses the current branch. Use an empty quoted value, such as `--name ""`, to clear a label. This command does not launch or switch Pi. It does not change sessions or leases.
- `/ws merge <base-branch>` asks Pi to group the work into logical commits, run checks, fast-forward the base branch, and remove the managed workspace.
- `/ws merge <base-branch> --squash` creates one commit on the base branch before it removes the managed workspace.
- `/ws prune` removes inactive managed workspaces when their remote branch no longer exists or their work is integrated into the recorded local base branch.
- `piw` and `piw --list` show workspace status without starting Pi. Inside a Git worktree, they list local workspaces. Outside one, they list all known workspaces.
- `piw --global` lists all known workspaces. `piw --local` requires a Git worktree and lists only its workspaces.
- `piw --current` starts Pi on the branch in the current checkout.
- `create_workspace` creates an inactive managed workspace for a new local branch. It returns the source directory for `launch_pi`.
- `launch_pi` starts interactive Pi for a workspace in a new Ghostty tab. It runs `piw` in the selected directory with the supplied initial prompt.

The picker's `New workspace…` action creates a managed worktree.

Workspace names and descriptions identify purpose. They do not change branch identity or the Pi session name. The picker shows labels with the branch name so that each choice remains identifiable. Labels must be single-line text without control characters. The extension trims surrounding spaces.

Local and global `piw` lists include a `NAME` column when a listed workspace has a name and a `DESCRIPTION` column when a listed workspace has a description. Each column appears only when at least one listed workspace has that label.

Run `/workspace --help` or `/ws -h` to show runtime syntax. Both aliases accept either exact help flag. Help does not open the picker. Argument completion offers `new`, `describe`, `merge`, `prune`, and `--worktree`. It also offers local branch and known pull request targets, valid `new`, `describe`, and `merge` options, and local `--from` refs. It does not complete label values as branches or refs. Type `branch:` to complete an explicit local branch target. Completion uses local Git and workspace state only.

Without `--from`, `/ws new <branch>` and `piw new <branch>` use only `refs/heads/main`. They fail when that local branch is absent. They do not fetch or use `origin/main`. The workspace records the local base branch and its initial commit for merge checks.

`/ws merge` is an agent workflow. Pi reviews the source work and commits it in logical groups. For the default mode, Pi rebases the source when necessary and the finalizer uses a fast-forward merge. With `--squash`, the finalizer creates the squash commit in a temporary worktree. Before it merges, the finalizer asks for confirmation. Pi saves recovery refs and cleanup state, merges the base, and requests shutdown. During shutdown, it removes the source worktree, PM directory or symlink, workspace binding, lease, local source branch, and recovery state. It preserves the Pi session file and an external PM worktree. If Pi exits before cleanup starts, run `/ws merge <base-branch>` again from the source workspace to resume it. The base branch must be clean and checked out in the primary checkout.

The picker reads local Git, session, and lease state only. It does not call `gh`. Active workspaces appear in a status message and are not choices. Picker rows and `piw` lists show PR numbers for tracked links and full URLs for references. When you select a stale workspace with tracked links, the picker shows a `/ws #N` repair command for each tracked link. These explicit commands can contact GitHub.

## Tools

Use `create_workspace` only when the user explicitly requests a workspace. For a plain Git worktree, use `git worktree` instead.

The tool has these parameters:

- `branch` is the required new local branch name.
- `cwd` is an optional directory in the target repository. It defaults to the current directory.
- `from` is an optional local base ref. It defaults to `main`.
- `name` is an optional workspace name.
- `description` is an optional workspace purpose.
- `pm` is an optional path to the root of an existing PM Git worktree. Relative paths use `cwd`. The tool creates `../pm` as a symlink to that worktree. The symlink is removed with the workspace. Its target is not removed.

The tool always creates an inactive managed workspace, equivalent to `/ws new <branch>`, and returns its source directory. On macOS, call `launch_pi` with that directory to start its bound Pi session. On Linux, run `piw --current` in that directory.

`launch_pi` starts workspace-bound Pi through `piw --current`, not a plain Pi session.
It limits combined AppleScript output to 16 KiB. If output exceeds this
limit, Pi terminates the command and reports an unknown tab state. Check Ghostty
before you retry; the tab can already be open.

To save a PR link, ask Pi to link its URL to the active workspace. `workspace_link_pr` saves one GitHub PR per call. It saves the link in the workspace that owns the session, even when you work in another repository. Use a full `github.com` PR URL for another repository. A PR number refers to the workspace repository. The tool is available only when Pi owns the workspace. The `publish-pr` skill calls it after PR creation. Linking preserves the other PR links, checkout, session, labels, and lease. Linking the same PR again does not add a duplicate.

A PR that uses the workspace branch as its head in the same repository becomes a tracked link. Use its number or URL with `/ws` or `piw` to open the workspace. Other PRs, including PRs from forks and PRs with no available head, are references only. They do not open or update the linked workspace.

## Prompt guidance

When Pi owns a valid workspace, the extension appends stable coding guidance to the incoming system prompt. It limits work to agreed repositories, checkouts, and scope. A prepared workspace or tool access does not expand authority. It requires repository guidance and Git status before edits, protection for unrelated work, focused context retrieval, validation that meets repository requirements and fits the change, and reports of verified results and limits. It does not include a live branch, HEAD, Git status, assignment, time, or PM content. Plain Pi sessions receive no workspace guidance. Managed workspaces still expose the `workspace-pm` skill and the `Active workspace PM` hint.

The `workspace-pm` skill groups related updates at milestones, review rounds, and handoffs. It does not require a progress log. Save decisions, blockers, and unresolved risks before you pause or transfer work.

With `agent-tools` loaded, batch `edit` and `write` accept `../pm/<file>` from the active managed workspace's source directory. See [batch path rules](../../docs/file-tools.md#batch-paths-and-commit-rules).

## Launcher

Run `piw --help` or `piw -h` for command forms, options, and examples. Help does not start Pi or change workspace state.

```bash
piw                         # List local workspaces, or all known workspaces
piw --global                # List all known workspaces from any directory
piw --local                 # List only this repository's workspaces
piw --current               # Start Pi on the branch in this checkout
piw feature/example         # Use a branch workspace
piw '#123'                  # Use a pull request workspace
piw --worktree feature/example
piw new feature/example     # Create a branch in a managed worktree
piw new feature/serial --no-worktree # Create a branch in the primary checkout
piw new feature/example --from current
piw new feature/example --from current --name "Auth review" --description "Review sign-in changes"
piw describe feature/example --name "Auth review" --description "Review sign-in changes"
piw describe feature/example --name "" # Clear the workspace name
piw prune                   # Remove workspaces for deleted remote branches
piw --list                  # Use the same list scope as bare piw
piw --current -- --model anthropic/claude-sonnet-4-5
piw --profile custom feature/example -- --no-extensions -e /path/to/extension
piw --expect-session /absolute/path/to/session.jsonl feature/example
```

Put Pi arguments after `--`. All `piw` lanes reject forwarded session options. The ordinary lane also rejects extension-disable options. `piw new <branch>` creates a branch in a managed worktree by default. Add `--no-worktree` after `new` to create it in the primary checkout instead. The explicit `--worktree` option remains supported. Do not combine `--worktree` and `--no-worktree`. Add `--name` or `--description` to set workspace labels at creation. Use `piw describe [branch] --name <text>` or `piw describe [branch] --description <text>` to update an existing workspace on a local branch. The branch must already have workspace state; omit it to use the current branch. An empty quoted value clears that label. Bare `piw` lists workspaces. Use an explicit branch or PR target, or run `piw --current` from a repository path, to start Pi. `--global` and `--local` apply only to listing and can be combined with `--list`. A plain `pi` session remains independent and does not change workspace bindings unless you run `/ws`. You can start `pi` outside a Git worktree; workspace activation is skipped.

### Profile forwarding

Use `piw --profile <name> [workspace options] -- [Pi arguments]` for an explicit resource profile. The name is a label only. It does not load configuration, add Pi arguments, or pass the name to Pi.

The profile lane accepts all normal forwarded Pi arguments. It also accepts `--no-extensions` and `-ne`, so a caller can combine extension discovery disablement with explicit `-e` or `--extension` resources. Use Pi resource controls after `--`, for example `--no-skills`, `--no-prompt-templates`, `--no-themes`, and `--no-context-files`. Ordinary `piw` continues to reject forwarded `--no-extensions` and `-ne`.

`piw` always selects the session. Both lanes reject forwarded `--session`, `--session-id`, `--fork`, `--continue` or `-c`, `--resume` or `-r`, and `--no-session`. Both lanes also reject `--agent-dir`. Set `PI_CODING_AGENT_DIR` to an absolute path before you run `piw`. This makes `piw` and Pi use the same agent directory even if the launcher changes directories. The agent directory does not change the existing Git workspace binding.

### Strict session resume

Use `--expect-session <path>` only with an explicit local branch target, for example `piw --expect-session /absolute/path/to/session.jsonl feature/example`. It rejects a bare target, a pull request target, and `piw new`.

Before it changes a checkout or acquires a lease, `piw` checks that the path matches the saved branch binding and validates the session's workspace metadata. It refuses to relocate the workspace or repair or replace its session. A live lease blocks resumption.

### Resume after a terminal restart

Pi 1.10 does not provide a public hook to change its OSC 7577 resume command. The native command runs `pi --session` and does not activate a workspace or acquire its lease. To prevent this bypass, `piw` disables OSC 7577 for Pi processes it starts. Plain `pi` launches are unchanged. Do not use Pi's printed `pi --session` command or native terminal auto-resume to reopen a workspace.

Use `/session` to record the session file path. To resume, use the original agent directory and repeat the original Pi resource, restriction, and project-trust options after `--`. Use the same `--profile` lane if you disabled extension discovery. Do not repeat an initial prompt. For example:

```bash
cd /path/to/workspace
PI_CODING_AGENT_DIR=/path/to/agent piw --profile review \
  --expect-session /path/to/session.jsonl branch:feature/example -- \
  --no-extensions --extension /path/to/extension --tools read,grep --no-approve
```

Relative resource paths use the workspace directory from which Pi started. If you switched workspaces in Pi, use absolute paths that refer to the original resources. Do not copy `--approve` to a different directory unless you also intend to trust that directory. Use the original session directory override too, if you set one.

### Programmatic pre-activation validation

`resolveLaunch(args, cwd, { beforeActivate })` provides an optional validation hook. Before it supplies this callback, a caller MUST check `WORKSPACE_LAUNCH_CAPABILITIES.beforeActivate === true`. Do not infer support from the existence of `resolveLaunch`. The hook is available only for an explicit existing local branch that is already checked out at `cwd`. Pi waits for the hook before it changes checkout state, repairs a binding, acquires a lease, or activates a session.

The hook receives `{ branch, cwd, session? }`. `branch` and `cwd` are the explicit prepared binding. `session` is the existing native session only when its local workspace binding and metadata are valid. An absent `session` means that no workspace binding exists. An invalid or uncertain binding fails instead of being repaired. A new candidate creates a new native session after validation. It does not adopt or fork another session.

An explicit PR command can contact GitHub. If its trusted local branch differs from the current PR head, use `/ws #N` in Pi to choose one of these actions:

- Keep local commits.
- Fast-forward when Git can fast-forward.
- Reset to the PR head after a clean check and confirmation. The extension creates a recovery ref first.
- Cancel.

Noninteractive `piw <PR>` fails when this choice is needed. It does not reset the branch.

## Storage and safety

The global repository index is at `<agent-dir>/workspace-repositories`, where `<agent-dir>` defaults to `~/.pi/agent`. `PI_CODING_AGENT_DIR` changes this location. The extension records repositories when it saves workspace bindings. A local list also records existing workspaces, so run `piw` once in each repository to add older bindings. The index has one atomic file per Git common directory. It stores repository paths, not workspace copies. Global lists read current Git, session, and lease state without network calls. Branch renames and workspace removal appear in the next list. Missing repositories and invalid index entries are skipped. Other repository errors are shown without blocking the remaining list. An index write error does not prevent workspace activation.

Pi keeps session files in its normal session directory. New, forked, and bound sessions without a user name use the branch name as their display name. A user-defined name is preserved. Workspace labels do not change the Pi session name.

The extension stores workspace bindings and labels in shared local Git config:

- `branch.<branch>.pi-workspace-session` is the central session path.
- `branch.<branch>.pi-workspace-name` is the optional workspace name.
- `branch.<branch>.pi-workspace-description` is the optional workspace description.
- `branch.<branch>.pi-workspace-pr` is a list of canonical PR URLs. The extension stores one value per link in local Git config only.
- `branch.<branch>.pi-workspace-base` is the local base branch when it is known.
- `branch.<branch>.pi-workspace-base-oid` is the base commit at workspace creation.
- `branch.<branch>.pi-workspace-merge-cleanup` is temporary recovery state after a workspace merge.
- `pi-workspace.last` is the last branch name.

Session headers and `pi-workspace` custom session metadata contain the detailed workspace validation data. Labels are branch config, not branch identity. Git branch rename moves branch-scoped config, including labels. Clearing a label removes its config value. `piw describe` and `/ws describe` update labels only; they do not launch or switch Pi, change a session name, or alter leases or sessions. Lease names use the central session path, so a rename keeps its live lease. New managed worktrees are at `<git-common-dir>/pi-workspaces/<12-character-branch-hash>/src`. The extension initializes an empty Git repository at the sibling `pm` path for durable project records. When `create_workspace` gets `pm`, that sibling path is a symlink to the specified existing PM worktree. While its workspace is active, the `workspace-pm` skill is available for plans, tasks, decisions, and related records. New workspaces need no Git exclude entry. Lease files remain below `<git-common-dir>/pi-workspaces/.state`. A private Git ref provides the operation lock.

`/ws prune` and `piw prune` first check the recorded local base branch. They recognize a normal merge by Git ancestry. They recognize an exact squash merge by comparing the complete source patch with commits on the base branch. If local integration is not proven, they use `git ls-remote` to check each managed branch. They use its configured remote, `origin`, or the only configured remote. They skip active or dirty workspaces when neither local integration nor remote deletion is proven. Pruning removes the `src` worktree, its sibling `pm` repository or symlink, and the workspace binding. It preserves the local branch, Pi session, and any external PM worktree.

In a normal checkout, the Git common directory is `<repo>/.git`. Search tools that skip `.git` do not show managed workspaces when run from the primary checkout. Options such as `rg --hidden` can include these files. Search from the workspace's `src` directory to include its source files. `git clean -ffdx` from the primary checkout does not remove these workspaces.

Existing `<repo>/.ws/<12-character-branch-hash>/src` workspaces remain supported at their recorded paths. The extension does not move them or change their session paths. It preserves existing `/.ws/` exclude entries. `git clean -ffdx` can still remove these older workspaces. Do not run it when you need them.

The extension validates session cwd and workspace metadata before reuse. It adds workspace metadata to active Pi sessions before it maps them. A live lease prevents another process from changing the same checkout, including serial primary workspaces. It can repair a stale branch session mapping when its checkout is usable.

Activation rejects a registered checkout whose directory is missing before it changes bindings or leases or switches sessions. It does not use Pi's missing-directory `Continue` or `Fork` choices. Restore the directory, or inspect `git worktree list` and use `git worktree prune` to remove stale registrations. Then run `/ws <branch>` without `--worktree` to recover into the primary checkout. This recovery forks the saved session before the switch and preserves the original session file. It does not remove the old workspace's PM directory.

The extension refuses branch changes when the target checkout has staged, unstaged, untracked, dirty-submodule, merge, or rebase state. It does not stash. It does not reset a trusted PR branch without the explicit reset action. It uses `gh pr view` for explicit pull request targets and PR links. It uses `gh pr checkout` only for explicit pull request targets. GitHub CLI authentication and normal GitHub CLI behavior still apply.

## Limits

The extension supports macOS and Linux. `launch_pi` requires macOS and Ghostty. `/ws` requires Pi TUI mode. It requires Git. It requires GitHub CLI only for explicit pull request targets and PR links. It cannot recover a lease when it cannot prove that the recorded local process has ended. Remove such state only after you verify that no Pi session owns the workspace.
