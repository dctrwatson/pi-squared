# Named Subagents

Run named subagents without placing their full conversations in the parent model context. A persona is reusable configuration for a stable role. Each instance has its own name, purpose, lifetime, and state.

The extension supports macOS and Linux. It has two runtimes:

| Runtime | Execution and authority |
| --- | --- |
| `pi` | Runs an isolated Pi RPC process. The process shares the local worktree, host authority, and Pi tool configuration. |
| `cursor-cloud` | Runs a remote Cursor Cloud agent through `@cursor/sdk`. The agent inspects a pushed repository commit and configured Cloud MCPs. It does not use local Cursor ACP. |

Pi is the default runtime. Model-tool Pi creation requires an explicit persona. Persona-less model-tool creation requires an explicit `cursor-cloud` runtime. A persona selects its runtime. An explicit model-tool `runtime` must match the persona runtime.

## Persona selection

Select a persona by the requested output and limits, not by tool use. Select `worker` only for explicitly assigned changes or state-changing workflows with ownership. For all other requests, use `reviewer`, `test-analyst`, or `doc-auditor` when its output fits; otherwise use `explorer` for investigation or advice. If the request is unclear, use `explorer` to investigate without changes.

| Requested output | Persona | Critical limits |
| --- | --- | --- |
| Explanations, diagnoses, options, or advice when no specialist output fits | `explorer` | Do not apply changes. |
| Actionable implementation defects only | `reviewer` | No fixes, edits, or test execution. |
| Testability and coverage assessment, focused test recommendations, or focused test outcomes | `test-analyst` | May run focused tests; no edits. |
| Documentation defects for implemented behavior | `doc-auditor` | No future designs, rewriting, or edits. |
| Applied explicitly assigned implementation changes or a state-changing workflow | `worker` | Explicit ownership; preserve concurrent work; validate the work. |

For example, “Find the cause and recommend a fix” uses `explorer`. “Implement the fix in the assigned files” uses `worker`.

## Commands

The subagent list is also available with `Ctrl+Shift+A`.

```text
/subagent [prompt]
/subagent --fork [prompt]
/subagent:<persona> [prompt]
/subagent:<persona> --fork [prompt]
/subagents [name-or-id]
/subagents --stop [name-or-id]
/subagents --disable
/subagents --enable
/subagent --help
/subagent:<persona> --help
/subagents --help
```

All commands accept exact `--help` or `-h`. Help does not run the command. Argument completion offers `--fork` before a prompt. It also offers `--stop`, `--enable`, `--disable`, and active names or IDs for `/subagents`. A creation command does not offer options after prompt text starts.

- `/subagent` creates and opens a persistent Pi subagent.
- `/subagent:<persona>` uses the persona runtime.
- `/subagents` lists existing subagents and opens the selected one.
- `/subagents --stop` stops a subagent after confirmation. A stopped Pi session file remains on disk.
- `/subagents --disable` removes the parent `subagent` tool. `/subagents --enable` restores it. The change affects future model calls only.
- `/subagents` and a new `/subagent` command can run while the parent agent works.

A human slash-command fork requires an idle and persisted parent session for both runtimes. The command rejects a fork that can capture an incomplete parent tool call. This rule does not apply to a model-tool fork during an active parent turn. The model tool creates a bounded active-turn handoff. It excludes the in-progress assistant message and subagent tool call.

Use `app.message.copy`, shown as `return` in the panel, to place the newest normally completed visible response in the parent editor. This action does not submit the editor. It does not return an active, aborted, failed, or response-less result.

## Parent-agent tool

The parent model receives one `subagent` tool with six actions:

```ts
subagent({
  action: "create",
  mode: "fresh",
  persona: "worker",
  name: "publish-pr",
  purpose: "Publish the requested pull request",
  skills: ["publish-pr", "writing-style"],
  context: "Own the PR workflow. Preserve concurrent changes. Validate the created pull request.",
  prompt: "Execute the requested PR workflow.",
})
subagent({
  action: "create",
  runtime: "cursor-cloud",
  name: "incident-investigator",
  purpose: "Investigate the reported production incident",
  prompt: "Inspect the evidence and recommend a local fix.",
})
subagent({ action: "list", limit: 5 })
subagent({ action: "prompt", id: "incident-investigator", prompt: "Check the latest error pattern." })
subagent({ action: "create", runtime: "cursor-cloud", name: "alternate-investigator", purpose: "Check a second independent path", prompt: "Inspect the alternate evidence.", wait_for_result: false })
subagent({ action: "result", id: "alternate-investigator" })
subagent({ action: "status", id: "incident-investigator" })
```

Use `subagent({ action: "list", limit: 5 })` to find up to five reusable subagents. The list excludes stopped instances and puts the most recently active instance first. Text and tool-result details contain the same entries.

Both list kinds accept `limit` from 1 through 50, with a default of 20, and `offset` from 0 through 10,000, with a default of 0. A page can contain fewer entries to stay within the response size limits. If more entries remain, use the returned `offset` for the next page. Tool-result details include the remaining count in `omitted`.

Use `subagent({ action: "list", kind: "personas" })` to find persona templates. The result includes each persona runtime. A persona name must match exactly.

A model-tool `create` defaults to a `task` lifetime. Pi creation requires a persona. Persona-less creation is available only with an explicit `cursor-cloud` runtime and purpose. The `skills` input is valid only for Pi. Cursor Cloud rejects skills. It does not ignore them.

Selected Pi skills add to persona skills. The extension rejects a selected skill with the same name as a different persona skill. Each skill name must match a skill that Pi discovered in the parent session. The model tool accepts skill names, not paths.

A Pi `create` may include `target_contract: { targets: string[] }`. The shared limit is 20 targets, each 1 through 128 characters. The extension stores a frozen copy on the Pi record and restores it with that record. A host may apply stricter validation and reject live calls outside these exact targets. It does not grant skills, tools, filesystem access, or other authority. Cursor Cloud does not accept this field.

Reuse a retained subagent with `prompt` before you consider creating another. For a new subagent, `mode` is `fresh` by default. This default does not mean that related work needs a new instance. A fresh subagent can receive concise `context`. `context` is not a standalone input. A model-tool call that includes `context` must include a non-empty `prompt` in the same call. To create a dormant task or persistent subagent, omit both fields.

- A Pi fork starts from a parent-session branch.
- A Cursor Cloud fork sends a bounded, sanitized summary of the effective parent branch.
- A fork does not move or change the parent branch.
- A Cursor registry record does not contain the raw fork source.

A Pi model-tool fork can fall back to fresh context when the parent session is ephemeral. The tool reports that fallback. A Cursor fork summary failure returns an error. It does not change the request to fresh mode.

Before a Pi child starts from a fork, the extension checks that the source is a regular file with stable metadata and inspects a bounded header prefix. This preflight has no total-file-size cap and does not reject later malformed or torn JSONL records that Pi's loader can skip. It uses UTF-8 replacement behavior for header inspection, validates the first parsed session header when it appears within the prefix, and leaves the full stream to Pi's loader. The preflight reads at most 1 MiB; if it cannot find a header within that prefix of a larger file, Pi's loader remains authoritative. Failure details report the `category` (`unavailable`, `stale`, `unreadable`, or `over_limit`) and a safe `recovery_action`. `over_limit` is available only when a host delegates its own existing loader cap; shared preflight imposes no total-size cap. The shared classifier accepts bounded `name`, `category`, `recoveryAction`, and `message` fields, so a host can report a plain error without importing the shared runtime class. Preflight failures say that no child was launched; loader errors remain the host's errors. These checks do not relax grants or active-turn latest-user selection, and they preserve the existing ephemeral-parent fallback.

Give each subagent an exact objective, scope, and requested output. For a worker, also give acceptance criteria, explicit file or responsibility ownership, concurrent-work constraints, and required validation. Check retained subagents before you create a new instance. Use `list` or `status` when their scope or state is unknown. Reuse relevant context even when the new request uses different words. Model-facing creation rejects an exact active purpose match in the same runtime. It does not detect all related work. A persona-based create can omit `purpose`. The extension then uses the initial prompt or persona description.

A parent `create` with an initial prompt and a parent `prompt` wait for the subagent result by default. Set `wait_for_result: false` to return after that run starts; use `action: "result"` with its ID to receive the result once, without rerunning the prompt. Fetch that result before sending another prompt to the same subagent. The tool rejects new prompts while that result is pending. It does not consume the result or stop its run. Use `status` while a run is still active. Start distinct branches before waiting for each result so one result can return while its siblings continue. Pending result handles are in memory; fetch them before changing parent session trees or shutting Pi down. The registry keeps child metadata, not those handles. A create without a prompt returns a dormant subagent. A human can steer or continue Pi work from the subagent panel. A human can continue Cursor work after settlement.

Keep blocking result waits outside short codemode scripts. A script deadline includes its nested waits; cancellation of the wait does not prove child failure. Start independent children with `wait_for_result: false`. Batch independent local reads or reductions separately, use `action: "status"` while a child runs, then call `subagent({ action: "result", id })` directly to wait for and receive that run. Do not place that blocking wait in the local-work `Promise.all`, restart the child, or repeat its source reads to recover a parent-script timeout. If a wait was cancelled, inspect status and pending delivery before recovery.

If the parent cancels a wait before Pi dispatch, the delegate stays available and the failure does not claim that this request started or produced captures. Cancellation returns without waiting for child startup to finish. Shared startup can continue, but the cancelled request is not dispatched. Retry the request when ready. A cancelled Pi one-shot becomes a task so the delegate can retain useful startup context. If Pi dispatched the request, the failure reports its run ID when known. Any session reference or report is session-level and may include earlier requests. Check `status`, then prompt the same delegate to verify which retained captures cover this request. Repeat only reads the delegate confirms are missing. A cancelled Cursor run keeps the existing remote-state and result-delivery rules.

A parent-owned Pi run that settles as aborted produces an error, not a successful empty response. An earlier successful assistant message does not change that result.

Subagent conversation stays private from the parent model context. `app.message.copy` places a response in the parent editor. A parent-tool result returns a response to the parent. Cursor runtime prompts are sent to Cursor Cloud.

- Delegate substantive isolated work. Keep only coordination and necessary integration in the parent context.
- Inspect only enough to partition work by shared context and specialty.
- Reuse subagents for related work across parent turns. Send new evidence, decisions, and constraints with follow-up prompts instead of repeating discovery.
- Parallelize only separate contexts or specialties. Give concurrent workers non-overlapping ownership.
- For a new subagent, prefer fresh context when a concise handoff is sufficient. Fork only when parent history matters.

## Context requirements and forks

A persona can declare `context-requirements`. The first parent-owned model-tool prompt for that persona must include `context`. The extension allows dormant creation without context. It rejects the first later parent-owned prompt without context. The error includes the requirement as retry guidance.

A successful fork satisfies the requirement because it has parent context. A Pi fork that falls back to fresh context does not satisfy it. Later prompts can include context updates when the goal, constraints, or Git base changes. The registry records only that required context was delivered. It does not record the context text.

The model-tool `context` field is limited to 8,000 characters. The Cursor runtime formats parent context and request as one input. The extension redacts recognized credential fields in this input. It rejects this input if the combined value exceeds 6 KiB after redaction; it does not truncate caller instructions. Redaction is mitigation, not a complete data-loss boundary. Give semantic intent. Do not give repository source or patch text that Cursor can inspect.

## Lifetimes

A model-tool create defaults to `task`. An explicit `lifetime` overrides this default. Human `/subagent` sessions are always `persistent`.

- `one-shot` is for bounded independent work when continuity cannot help. A model-tool one-shot requires an explicit lifetime and an initial prompt. A Pi one-shot stops after a complete result or an ordinary failure; blocked, incomplete, or cancelled work stays available as a task. A Cursor one-shot archives only after result delivery.
- `task` retains context for follow-up, integration, and validation across parent turns.
- `persistent` retains context for related work until you stop it.

A blocked, incomplete, or response-less one-shot becomes a task. So does a one-shot with a leading `DETAILS_AVAILABLE` section index or a result that requires progressive discovery. A Cursor one-shot that completes while Pi is offline also becomes a task until delivery. Prompting a dormant task or persistent instance starts it lazily.

One parent session can retain up to 20 non-stopped subagents. At most four subagents can work concurrently. Dormant and idle subagents do not use concurrent work slots. Active or unresolved remote runs can occupy these slots. A new prompt fails when four other subagents occupy the slots. Wait for active work to finish or resolve uncertain remote state; do not stop an idle subagent to free a concurrent work slot.

### When to stop

A returned result or the end of a parent turn is not a reason to stop a task or persistent subagent. Keep useful context for follow-up questions, integration changes, validation failures, and related collaboration. Reuse the same instance with `prompt`.

Stop only when the user requests it, the context is no longer useful, or the retained limit requires space. At that limit, first reuse a relevant instance. If none fits, select an idle, unrelated instance whose context is no longer needed. Do not discard useful context just to create a new instance.

`stop` is terminal for that instance. It cannot receive another prompt. A stopped Pi session file remains on disk, but the model tool cannot resume the stopped instance. The registry keeps metadata for the 20 most recently stopped instances; this metadata is not reusable conversation context.

The bundled personas use these initial settings:

| Persona | Pi model | Thinking |
| --- | --- | --- |
| `explorer` | `openai-codex/gpt-6-luna` | `high` |
| `reviewer` | `anthropic/claude-opus-5-5` | `high` |
| `test-analyst` | `anthropic/claude-opus-5-5` | `high` |
| `worker` | `openai-codex/gpt-6-luna` | `max` |
| `doc-auditor` | `anthropic/claude-haiku-5-5` | `xhigh` |

## Completion reports

Pi and Cursor Cloud subagents receive shared completion guidance from `completion.ts`. Pi adds it to the system prompt at process start, including restored sessions and sessions without a purpose. Cursor adds the full contract at bootstrap and a shorter reminder on each follow-up. This guidance does not require a memory tool.

The default report starts with a short task/status line and the requested result. Include supplied identity and the evidence needed for the next decision:

- Relevant environment, exact paths and deltas, and actual change state.
- Validation commands, results, and capture limits; required checks not run.
- `Negative Knowledge`: failed approaches, ruled-out hypotheses, inconclusive checks, or rejected decisions, with scope, evidence, and retry conditions, even after success.
- Constraints, blockers, and next actions within the assigned scope.

There is no mandatory field checklist. Omit empty or irrelevant fields. Use `none observed` when that fact matters, not as filler. State consequential unknowns and validation gaps; omission is not evidence of `none` or `passed`. On follow-up, return requested sections or changes with identity, task scope, and relevant evidence limits, not a copy of the previous report.

`SUCCESS` means the assigned work and required checks are complete. `FAILURE` means an attempted objective or required check failed. `BLOCKED` means a prerequisite prevents completion. These are report labels, not new registry states. A completed review can report defects and still be `SUCCESS`.

Persona limits remain in effect. Report fields do not authorize extra edits, tests, artifacts, or recommendations. If a persona or caller requires an exact output format, the subagent retains that format instead of adding a Markdown wrapper. Blocked results must still use the preamble below before any report heading.

Reports preserve supplied IDs and omit absent IDs. A persona name is not an instance ID. The prompt does not expose additional registry metadata or verify the report's claims.

Use progressive discovery for extensive reports. Return an overview with decisive findings, constraints, negative knowledge, validation limits, and a numbered section index. If further sections are available, put `DETAILS_AVAILABLE: <numbered section index>` on the first nonblank line, after `BLOCKED`/`NEEDS` when blocked. Omit the marker when no sections remain or an exact output format forbids it. Report length alone is not a blocker.

The tool delivers a whole response inline when it fits within 16 KiB and 400 lines, including delivery metadata. Otherwise it returns a continuation notice without a cut-off report body. The parent uses `action: "prompt"` with the same subagent to request an overview/index, then the sections it needs. It does not repeat the investigation. A one-shot stays available as a task when its report needs progressive discovery or offers further sections.

These thresholds control inline delivery, not report generation. Existing backend capture limits still apply and incomplete results remain explicit. The parent does not receive private transcripts. Keep the subagent until the parent has the required evidence.

See the [completion contract](completion-contract.md) for evidence rules and an example. Reload or restart the parent Pi session to rebuild Pi subagent processes with the new guidance. A resumed Cursor agent receives the reminder on its next follow-up. Existing results are not rewritten.

## Blocked subagents

Each subagent receives this blocker protocol:

```text
BLOCKED: <reason>
NEEDS: <minimum requirement>
```

The labels are case-insensitive. The first nonblank line must start with `BLOCKED:`. The next nonblank line must start with `NEEDS:`. The extension does not infer a blocker from other prose. It limits each normalized blocker field to 240 characters.

A blocked instance has status `blocked`. `list` and `status` include its reason and need. Tool-result details include the same blocker data. A non-blocked response clears the status. Stopping the instance also clears it.

Supply the missing context or capability. Then prompt the same task again. A blocked one-shot remains available as a task.

## Initial model and thinking settings

A persona can set optional `model` and `thinking` defaults. The extension uses them only when it creates a fresh or forked subagent.

Pi model IDs include the provider, for example `openai-codex/gpt-6.1-sol`. Cursor Cloud accepts an exact account-catalog ID, name, or alias without a provider prefix, for example `gpt-6.1-sol`. `thinking` must be one of `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`.

When a persona omits these fields, Pi uses `openai-codex/gpt-6.1-sol` with `xhigh`; Cursor Cloud uses `gpt-6.1-sol` with `xhigh`. A human persona-less `/subagent` keeps the parent Pi session model and thinking settings.

For Cursor Cloud, the extension resolves the selected model and thinking value through the account catalog. For GPT-6 Astra, GPT-6.1 Sol, and GPT-6 Luna, it prefers a catalog-supported standard-speed `272k` context variant with `fast=false`. Other models use their catalog-supported thinking parameters or variants. The extension refreshes the catalog once after a miss. It returns an error when the exact model ID, name, or alias, or the supported thinking value, is unavailable. It does not substitute another model.

A restored Pi session keeps its selected model and thinking settings. The extension does not pass persona defaults or initial runtime settings when it restores the session. The Pi panel can change a model or thinking setting only while Pi is idle. The change applies to the Pi session.

The Cursor panel can change a model or thinking setting only while Cursor is idle. Cursor saves the setting for the next run. It cannot change an active run. Cursor thinking controls appear only when the selected model has at least two usable thinking choices. Cursor mode selection is unavailable. Every Cursor initial prompt and follow-up uses Plan mode.

## Personas

The extension bundles `worker`, `reviewer`, `explorer`, `test-analyst`, and `doc-auditor` in `extensions/subagents/personas/`. Additional Markdown personas in `~/.pi/agent/personas/` load after bundled personas. A user persona with the same name overrides a bundled persona. Run `/reload` after you change a persona file.

### Pi persona example

```markdown
---
name: product-manager
description: Explore product requirements and tradeoffs
runtime: pi
context-requirements: >
  Provide the desired outcome, users, constraints, and relevant product scope.
model: openai-codex/gpt-6.1-sol
thinking: xhigh
extensions:
  - ../extensions/product-context.ts
skills:
  - ../skills/product-research/SKILL.md
---

You are a product manager. Clarify outcomes, users, constraints, risks, and tradeoffs.
```

### Cursor Cloud persona example

```markdown
---
name: incident-investigator
description: Investigate production incidents
runtime: cursor-cloud
context-requirements: Provide the incident impact, time range, and affected service.
model: gpt-6.1-sol
thinking: xhigh
cursor-mcps:
  - datadog
  - sentry
cursor-repos:
  - url: https://github.com/example/runbooks
    starting-ref: main
---

Inspect the incident evidence. Return causes, evidence, and safe local next steps.
```

### Runtime-specific frontmatter

Both runtimes support these fields:

- `name`: Command suffix. It defaults to the file name.
- `description`: Persona list description. The extension normalizes it to one line and limits it to 240 characters.
- `runtime`: `pi` is the default. Use `cursor-cloud` for a Cursor Cloud persona.
- `context-requirements`: Optional first-parent-prompt contract. The extension normalizes it to one line and limits it to 240 characters.
- `model`: Optional initial model value for the persona runtime. It must be a nonempty string of at most 256 characters with no control characters. Use a Pi provider-qualified ID or an exact Cursor Cloud catalog ID, name, or alias.
- `thinking`: Optional initial thinking level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`.

New persona frontmatter rejects `preferred-lifetime` and `preferred-profile`. Replace a former `preferred-profile` field with `model` and `thinking` defaults. Saved legacy profile fields are read only for old-session compatibility. They are not exposed as choices. The registry keeps this parser for inactive-branch entries instead of rewriting session history. Select lifetime when you create a model subagent.

Pi-only fields are:

- `extensions` or `extension`: Trusted extension files or directories, or exact Pi built-in references: `builtin:codemode`, `builtin:tool-search`, `builtin:mcp`, and `builtin:llama.cpp`. File paths are relative to the persona file. Lists and comma-separated strings are supported.
- `skills` or `skill`: Skill files or directories. Paths are relative to the persona file. Lists and comma-separated strings are supported.

To opt into codemode for a Pi persona, add this to its frontmatter:

```yaml
extensions:
  - builtin:codemode
```

Then add `"defaultTools": ["+codemode"]` to `~/.pi/agent/settings.json`. This adds codemode to Pi's normal default tools when the persona loads the extension. The subagent keeps `--tools` unset.

Cursor-only fields are:

- `cursor-mcps`: A list of logical expected MCP server names. The list can contain at most eight names after deduplication.
- `cursor-repos`: A list of supporting GitHub repositories. Each item has `url` and optional `starting-ref`.

A Cursor persona rejects `extensions`, `extension`, `skills`, `skill`, and unknown frontmatter fields. A Pi persona rejects Cursor-only fields.

A Cursor repository URL must be credential-free GitHub SSH or HTTPS. It cannot contain a query or fragment. The extension normalizes and deduplicates URLs. It rejects duplicate entries with different refs.

A supporting repository `starting-ref` is optional. It accepts a syntactically safe Git ref. This can be a branch, tag-style ref, or commit SHA. If it is omitted, Cursor and the deployment determine the default behavior.

The primary repository always uses the exact current `HEAD` SHA. If `cursor-repos` repeats the primary URL, the extension removes that entry and retains the primary `HEAD` SHA. The final list includes the primary repository. It can contain at most 20 repositories after deduplication.

Pi uses progressive disclosure for skills. Pi adds a skill description to the subagent context. Pi loads full `SKILL.md` instructions on demand.

## Cursor Cloud repositories, MCPs, and policy

### Local creation and repository visibility

A Cursor model-tool create without a prompt is local and `dormant`. The registry stores a client-generated agent ID. This action does not create a remote agent. It does not require `CURSOR_API_KEY`. It does not inspect Git provenance.

The first Cursor Cloud setup checks `CURSOR_API_KEY`. It resolves model and repository data. Opening or prompting a dormant Cursor panel can start this setup. Opening can also call `Agent.create` to set up a lazy local SDK handle. `Agent.create` does not create a remote agent. The first Cursor `send()` creates the remote agent and its initial run. Git preconditions can block Cloud setup or a run. They do not block local dormant creation.

For Cloud setup, the extension derives the primary repository from the current working directory. It requires a Git repository, a supported credential-free GitHub remote, and an exact local `HEAD` commit SHA. It uses the current branch remote when configured. Otherwise, it uses `origin`.

The extension sends the primary repository first. It uses the exact `HEAD` SHA as `startingRef`. Cursor must be able to see that pushed commit. The extension checks local upstream or remote-tracking data when available. If it finds commits ahead of that reference, Cloud setup fails. The error asks you to push `HEAD`. Cursor run creation remains authoritative for repository access and commit visibility.

A dirty worktree does not block local creation or Cloud setup. The panel warns that Cursor repository access sees only committed `HEAD` state. The parent result includes the same warning. Repository access does not automatically expose uncommitted or local-only worktree state to Cursor. Prompts, context, and bounded fork summaries transfer to Cursor Cloud. Explicitly supplied text can describe or contain local changes.

The extension does not fetch, push, check out, merge, or create a local branch. It does not download Cursor repository changes. It does not apply repository changes to the local worktree. An unpushed-`HEAD` error does not cause the extension to push. Push with your own Git workflow, then retry. A repository-access error asks you to confirm access. The extension does not change repository access or apply work.

### MCP servers and OAuth

`cursor-mcps` is metadata only. It tells the Cloud agent which configured capabilities it expects. It does not configure, enable, validate, restrict, or authorize an MCP server.

The extension does not pass this field to the SDK `mcpServers` option. Inline MCP definitions and MCP credentials are not supported.

Cursor documentation states that Team MCP servers configured in **Dashboard → Integrations & MCP** are available to Team Cloud agents. Persona metadata does not control this availability. This environment did not validate this account-dependent behavior.

Cursor documentation states that an OAuth MCP server authenticates for the principal associated with the supplied Cursor credential. OAuth availability depends on the account and service. This environment did not validate OAuth behavior. The extension bootstrap tells the agent to return `BLOCKED` and `NEEDS` when an expected capability prevents completion.

Cursor documentation describes agent ownership in terms of the principal authenticated by the supplied `CURSOR_API_KEY`. If the credential is a user key, that principal is its Cursor user. The extension does not classify key types. It does not share agents automatically. This environment did not validate account ownership.

Cursor Cloud uses Plan mode as a best-effort no-change policy. The extension sets `workOnCurrentBranch: false` and `autoCreatePR: false`. It sends `mode: "plan"` for every run. It does not expose a mode change. It does not create a pull request automatically.

The initial prompt and each follow-up tell the agent not to edit, commit, push, create branches or pull requests, or use mutating MCP operations.

Plan mode and prompt instructions are not a strict read-only boundary. Effective authority comes from Cursor repository access, Team configuration, and OAuth permissions. Use read-only repository and MCP permissions when you need strict no-change behavior. If Cursor reports branch or pull-request metadata, the extension shows a policy warning. It does not apply those changes locally.

### Authentication

A remote Cursor operation requires an explicit `CURSOR_API_KEY` environment variable. Pi-only use does not require this variable. Local dormant Cursor creation does not require it.

The extension passes the environment key explicitly. It does not use stored browser-login credentials. It does not identify or distinguish key type. Service-account use is outside product validation.

The extension does not store the key in prompts, results, logs, panel details, or registry entries.

If the variable is absent, the error is:

```text
Cursor Cloud requires CURSOR_API_KEY for remote operations.
```

If Cursor rejects the key, the error tells you to set a valid `CURSOR_API_KEY` and retry. The error does not display the key.

## Cursor Cloud lifecycle and recovery

Cursor permits one active run per agent. A second prompt during an active run returns a busy error. Cursor does not queue the prompt. Cursor rejects active-run steering and active-run follow-up queueing.

The registry persists Cursor runtime state and agent and run IDs. It also persists idempotency state, lifetime, model selection, repository refs, status, and delivery state.

The registry does not persist API keys, MCP credentials, MCP definitions, raw fork input, or full Cloud transcripts.

After restore, the extension uses saved IDs and authoritative Cursor run state. The final run result is the normal recovery result. When that result has no text and `Run.conversation()` is supported, the extension reads only the latest assistant response. It does not restore full conversation history. It does not replay streaming telemetry. The supported SDK has no public event replay cursor.

Cursor keeps a completed parent-owned result for durable delivery. A result found after restore, archival, or detach opens read-only. Stopped-record pruning does not remove an undelivered result. A matching delivery receipt clears that result even if the remote agent is already archived; it does not archive the agent again. Return that result before a new prompt. A result observed in the same live panel can continue after settlement.

`stop` cancels an active Cursor run and then archives the remote agent. It does not delete the agent. If cancellation is not confirmed, status is `remote-state-unknown`. The extension does not report a successful stop or free the concurrent work slot. If cancellation succeeds and archival fails, status is `archive-pending`. Retry `stop` to retry archival. Return an undelivered result before you stop its subagent.

## Panel controls and artifacts

The panel status line shows the model, thinking level, activity state, and usage. Panel details show connection or agent and run IDs, duration, repository refs, warnings, and artifacts. Repository lists with a shared URL prefix show it once. A Cursor agent shows its Cloud Agents URL. A Cursor panel opens while the extension reconnects remote state. It disables prompts and returns until the connection is ready. Use the details control to expand bounded repository, artifact, and warning data.

| Control | Pi | Cursor Cloud |
| --- | --- | --- |
| `Esc` while busy | Interrupts active work. | Requests cancellation of the active remote run. |
| `Esc` while idle | Closes the panel. | Closes the panel. |
| `Ctrl+D` with empty input or panel close | Detaches the panel. | Detaches the local observer. It does not cancel the Cloud run. |
| Active-run steering and queued follow-up | Available. | Unavailable. Wait for settlement. |
| Normal prompt after settlement | Available. | Available after the same live panel observes settlement. A restored or detached retained result must be returned first. |
| Model and thinking controls | Available only while idle. | Available only while idle. The selected setting applies to the next run. |
| Mode control | Not applicable. | Unavailable. Plan mode stays fixed. |

The Cursor panel hides model and thinking controls when the catalog is unavailable. An open idle panel retries the catalog lookup at a bounded interval. Detach stops this retry. Pi extension UI appears only for the Pi runtime.

Panel close and `Ctrl+D` remove the local Cursor observer only after the last attached panel closes. Pi shutdown also removes the local observer. These actions do not cancel or archive remote Cloud work. Use `Esc` to request cancellation. Use `stop` to cancel and archive.

Cursor can report agent-scoped artifact metadata. The extension lists bounded metadata in panel and tool-result details. It lists at most 50 artifacts. It does not download artifact content. It does not treat an artifact as a repository change. It does not apply an artifact locally.

Artifact availability is account-dependent. It was not validated in this environment.

## Pi continuity, tools, and shared authority

A Pi subagent writes a normal Pi session file after it starts. A dormant registry record can have no session file. Its RPC process stays alive while the parent runtime stays active.

On parent shutdown or reload, Pi stops the process and keeps the session file. A resumed parent session restores registry records as dormant. Pi starts a dormant process only when the user opens it or the parent prompts it.

New registry mutations have revisions. Restore selects the newest revision for each record, even when parallel tool results were recorded out of order. Earlier mutations without revisions still use branch order; the extension cannot recover their original mutation order.

A subagent belongs to one exact parent session. Starting or forking another parent session does not share the subagent. Pi captures persona extensions, persona skills, and selected parent skill paths at creation. A dormant Pi subagent uses these captured resources when it restarts.

A Pi subagent starts with:

```text
--no-extensions --no-skills --no-prompt-templates --no-themes
--extension <bundled-agent-tools-path>
--extension <bundled-prevent-idle-path>
```

Pi loads `agent-tools` and `prevent-idle` explicitly. For all models, `agent-tools` provides `read`, `find`, `grep`, `bash`, `git`, `gh`, and Codex-backed `web_search`. It also corrects the built-in `write` byte count. On macOS, `prevent-idle` prevents system sleep while the Pi subagent works.

Built-in extensions stay disabled unless a Pi persona lists a supported `builtin:` reference. Unknown built-in references fail during persona discovery. Pi adds each requested reference with `--extension` while it keeps `--no-extensions` enabled.

The Pi runtime leaves `--tools` unset. A Pi subagent receives Pi's normal configured tool set. Pi's built-in default is `read`, `bash`, `edit`, and `write`. A Pi persona extension can register additional active tools.

Pi disables ambient extension, skill, prompt-template, and theme discovery. Pi adds persona resources and selected skills explicitly. This prevents recursive subagent loading and unrelated startup code.

### Host launch policy

`SubagentExtensionOptions.piLaunchPolicy` lets a host adjust each Pi child launch. The synchronous callback runs before backend construction for fresh, forked, and restored Pi sessions. It does not run for Cursor Cloud. The callback receives the generated `args`, child `cwd`, a copy of the inherited environment, the parent `ExtensionContext`, and a frozen deep-readonly copy of the stored Pi record.

Return all three controlled values: `args`, `cwd`, and `env`. The extension validates and copies them before it passes them to the child. It passes the returned environment as-is; it does not merge it with `process.env`. An optional `invocation` has `command` and `args`. Pi passes this pair to `spawn` exactly. It replaces the normal Pi command selection and argument list. An exception or invalid result prevents backend construction and child startup. Launch values are not saved in the registry.

The policy may also define `getPersonaMetadata(persona)`. It returns an optional `{ skills, tools }` display object. Each list is limited to 20 non-empty strings of at most 128 characters. The extension shows this metadata when it lists personas. A callback failure or invalid result omits the metadata. This hook does not authorize or add skills or tools; the extension still validates selected skills against the parent session.

```ts
import subagents, { type SubagentPiLaunchPolicy } from "./subagents/index.ts";

const piLaunchPolicy: SubagentPiLaunchPolicy = (launch, _context, _stored) => ({
    args: [...launch.args],
    cwd: launch.cwd,
    env: { ...launch.env },
    invocation: {
        command: hostPiExecutable,
        args: [...launch.args],
    },
});
piLaunchPolicy.getPersonaMetadata = (persona) => ({
    skills: persona.skills,
    tools: [],
});

subagents(pi, { piLaunchPolicy });
```

`buildSubagentProcessArgs` accepts an optional `defaultExtensionPaths` option. If you omit it, the builder uses its current default extension paths. Set it to `[]` to add no default extension paths. The builder still adds persona-selected extensions. It does not add a persona extension again when its path is in the selected default paths.

`SUBAGENT_PROCESS_ARGS_CAPABILITIES.defaultExtensionPaths` in `personas.ts` is `true` when the builder supports this option. A host that selects extension paths must include the child tools and lifecycle hooks it needs through the selected extensions. An empty list only omits default extension paths; it does not grant or restrict operating-system authority.

`SUBAGENT_EXTENSION_CAPABILITIES.piLaunchPolicy` is `true` when this option is supported.

> **Trust boundary:** Separate Pi processes and conversation context do not sandbox tools or the filesystem. Pi subagents share the parent worktree and host authority. Give concurrent workers non-overlapping file, module, or responsibility ownership. A worker must preserve unrelated changes and stop when ownership overlaps. Attach only trusted Pi persona extensions. Cursor Cloud uses remote repository and configured MCP permissions. Cursor does not receive Pi extensions or Pi skills. Repository access does not automatically expose uncommitted or local-only worktree state. Parent prompts, context, and bounded fork summaries transfer to Cursor Cloud. Explicitly supplied text can describe or contain local changes. Credential redaction is a mitigation, not a complete data-loss boundary.

## Context, results, and limits

Full subagent conversations, thinking, and tool activity stay outside the parent model context. The parent receives the newest useful response.

Parent `list` and `status` text includes reusable names, runtimes, statuses, lifetimes, purposes, and active blocker data. Tool-result details can include IDs, model settings, repository refs, timestamps, warnings, artifacts, and runtime metadata.

The following limits apply:

- Parent `context` input: 8,000 characters.
- Cursor formatted context and request: 6 KiB after redaction, as one input; larger caller input is rejected.
- Cursor initial bootstrap: 24 KiB.
- Cursor follow-up: 6 KiB, shared by operating instructions, the completion reminder, correlation metadata, and request text; a larger request is rejected.
- Panel transcript item: 100,000 characters.
- Panel transcript: 200 items and 500,000 aggregate characters.
- Panel details: 24,000 characters.
- Whole inline subagent response: 400 lines and 16 KiB, including delivery metadata. Larger reports use progressive discovery, not a truncated prefix.
- Parent-visible subagent error: 2,000 bytes.
- Cursor expected MCP names: 8 after deduplication.
- Cursor repositories: 20 after deduplication, including the primary repository.
- Cursor artifacts: 50 metadata records.
- Cursor active runs: 1 per agent.
- Parent-session concurrent subagent work: 4 instances.
- Parent-session retained subagents: 20 non-stopped instances.

The supported SDK sources do not document an account or Team concurrency limit. This document does not state one.
