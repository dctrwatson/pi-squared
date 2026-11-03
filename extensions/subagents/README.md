# Named Pi subagents

Run named Pi children without adding their full conversations to the parent context. Each child has a name, purpose, persona, lifetime, and private Pi session. Each request has a durable run ID. Supported hosts are macOS and Linux.

Children share the local worktree, tools, credentials, and host authority. Separate processes and conversation context are not a sandbox. Give concurrent workers separate file or responsibility ownership. Preserve unrelated changes. There are no automatic worktrees or runtime work budgets.

## Select a persona

Select by the required output, not by tool use. List unknown personas before creation.

| Output | Persona | Limits |
| --- | --- | --- |
| Relevant evidence and source locations | `explorer` | No diagnosis, option comparisons, recommendations, edits, or state-changing workflows. |
| Actionable implementation defects | `reviewer` | No fixes, edits, or test execution. |
| Testability, coverage, or focused test results | `test-analyst` | Focused tests allowed; no edits. |
| Documentation defects for current behavior | `doc-auditor` | No future designs, rewriting, or edits. |
| Assigned implementation changes or state-changing workflow | `worker` | Explicit ownership; preserve concurrent work; validate. |

Give a worker its objective, acceptance criteria, owned files or responsibilities, constraints, and required validation. Normal dispatch text is sufficient; no separate ownership declaration is required.

Bundled initial settings:

| Persona | Model | Thinking |
| --- | --- | --- |
| `explorer` | `openai-codex/gpt-6.1-sol` | `low` |
| `worker` | `openai-codex/gpt-6.1-sol` | `medium` |
| `reviewer` | `anthropic/claude-opus-5-5` | `high` |
| `test-analyst` | `anthropic/claude-opus-5-5` | `high` |
| `doc-auditor` | `anthropic/claude-haiku-5-5` | `xhigh` |

## Parent tool

One `subagent` tool has these actions, in order:

| Action | Inputs | Effect |
| --- | --- | --- |
| `create` | `persona`; optional `name`, `purpose`, `lifetime`, `mode`, `skills`, `target_contract`, `prompt`, `context`, `wait_for_result` | Create a child; start a run if a prompt is supplied. |
| `list` | Optional `kind`, `offset`, `limit` | Discover retained children or personas. |
| `prompt` | `id`, `prompt`; optional `context`, `wait_for_result` | Start another request in a retained child. |
| `wait` | `run_ids`; optional `wait_for`, `timeout_ms` | Read run state and complete reports without rerunning work. |
| `send` | `id`, `prompt` | Send input to an active run. |
| `cancel` | `id` | Cancel active work; retain the child context. |
| `status` | `id` | Show child state, recent run IDs, result IDs, and message status. |
| `stop` | `id` | Stop the child permanently. |

`id` is a child name or ID. `wait` uses run IDs, not child IDs. `result` is not an action or compatibility alias. The removed `runtime` field is rejected, including `runtime: "pi"`. Action-specific fields are rejected on other actions. `timeout_ms` is valid only for `wait`.

```ts
subagent({ action: "list", limit: 5 })
subagent({ action: "list", kind: "personas" })
subagent({
  action: "create",
  persona: "worker",
  name: "auth-fix",
  purpose: "Apply the assigned authentication fix",
  context: "Own src/auth.ts and its focused test. Preserve concurrent changes. Validate the changed behavior.",
  prompt: "Implement the assigned fix and run its focused test.",
})
// The result text includes child_id and run_id.
subagent({ action: "wait", run_ids: ["<run-id>"], wait_for: "all", timeout_ms: 1000 })
subagent({ action: "send", id: "auth-fix", prompt: "Use the newly supplied test evidence." })
subagent({ action: "status", id: "auth-fix" })
subagent({ action: "prompt", id: "auth-fix", prompt: "Validate the integration change." })
```

### Start, wait, and cancel

`create` and `prompt` are asynchronous by default. Their visible content contains `child_id`, `run_id`, and starting state before backend dispatch. Start independent requests before waiting. Optional `wait_for_result: true` waits as a convenience; its progress content exposes the IDs first.

`wait_for` defaults to `all`; `any` returns when one requested run is terminal. A wait result includes all requested run summaries and `timed_out`. A timeout returns current state. `timeout_ms` accepts 0 through 2,147,483,647. Timeout and wait cancellation do not cancel children. Wait again on the same IDs; do not repeat the task or its source reads to recover from a parent timeout. Repeated and concurrent waits do not consume reports or charge usage again. Run usage can remain in result details.

Run states are `starting`, `running`, `completed`, `failed`, `blocked`, `cancelled`, and `interrupted`. A restored active run becomes interrupted; the extension does not replay the request. Durable run files retain results separately from the parent conversation. Run and attribution snapshots use the owning parent's storage directory, not paths supplied by restored references. Snapshot reads reject foreign directories, symlinks, and non-regular files. A failed read is reported as failed without replacing the saved reference, so a later restore can retry it. Parent details contain bounded references and summaries, not all past reports.

Before a model follow-up `prompt`, read the latest result with `wait`. The report or large-report discovery notice must return before the assistant turn that requests the follow-up. A `wait_for_result: true` response also counts. `status`, a wait without a final result, and a sibling wait in the same turn do not count. For nested tool calls, return the complete wait text, as plain text or a JSON string. A failed outer call or omitted report does not count. This check does not restrict human panel input or direct registry API calls.

`send` reports `message_id`, `run_id`, and `queued`, `delivered`, or `undelivered` status. Queued does not mean delivered. Check `status` or `wait` for the later state. `cancel` is explicit; it cancels the active run and keeps the child available for a later prompt. `stop` is terminal for the child and cancels active work as needed. Its session file remains on disk.

### Context and reuse

Check retained children before creation. Reuse relevant context for follow-up, integration, and validation. Exact active purpose matches are rejected; this check does not detect all related work. `purpose` defaults to the prompt or persona description.

Fresh context is the default. Supply a small handoff with the objective, scope, project constraints, and required output. Do not embed full transcripts or already discoverable source. Use `mode: "fork"` only when parent history matters. A fork does not change the parent branch. A model-tool fork excludes the in-progress assistant/tool call and ends at the latest parent user request. An ephemeral parent can fall back to fresh mode; the tool reports that fallback.

A persona can require `context` on the first parent-owned prompt. Dormant creation needs neither prompt nor context. The first later prompt still needs context. A successful fork satisfies the requirement; a fresh fallback does not. Later prompts can include concise context updates. The registry records that context was supplied, not its text. `context` is limited to 8,000 characters and is valid only with an initial or follow-up prompt.

Before a fork launch, the extension checks source availability, stable metadata, and a bounded header prefix. Pi remains responsible for full session loading. Failure details preserve `category` and `recovery_action`, including host errors that implement the fork-source failure protocol. These checks do not relax host grants or latest-user selection.

`skills` accepts exact skill names discovered in the parent, not paths. Selected skills add to persona skills. Same-name skills from different paths are rejected. A persona retains its explicit extensions and skills on restore.

Optional `target_contract: { targets: string[] }` has at most 20 entries of 1 through 128 characters. The registry stores a frozen copy. A host can enforce a stricter contract. This field does not grant tools, skills, filesystem access, or other authority.

Both list kinds accept `limit` from 1 through 50 (default 20) and `offset` from 0 through 10,000 (default 0). Pages contain complete compact entries. Use the returned next offset when more entries remain. Child lists exclude stopped children. Persona lists expose descriptions, first-context requirements, and optional host display metadata, not full prompts or model policy.

## Lifetimes and limits

Model creation defaults to `task`; human creation uses `persistent`.

- `task`: Keep context for follow-up, integration, and validation.
- `persistent`: Keep context for related work until stopped.
- `one-shot`: Use only when continuity cannot help. An initial prompt is required. Stop after a complete report is delivered. Retain as a task for blocked, failed, cancelled, interrupted, incomplete, large, or `DETAILS_AVAILABLE` results.

Do not stop a task merely because it returned a report or the parent turn ended. Stop on user request, when context is no longer useful, or to free retention capacity. At capacity, first reuse a relevant child. Otherwise stop an idle unrelated child whose context is no longer needed.

One parent session can retain 20 non-stopped children. At most four children can work at once. Dormant and idle children use no work slots. Stopping an idle child does not free an active work slot. Metadata for the 20 most recently stopped children is retained.

## Completion reports and progressive disclosure

Each child explicitly loads `child-support.ts`, which provides `subagent_report`:

```ts
subagent_report({
  outcome: "completed", // completed | failed | blocked
  summary: "Applied and checked the assigned fix.",
  result: "Exact requested findings or output format",
  changed_files: ["src/auth.ts"],
  validation: ["Focused test: exit 0; complete output"],
  risks: ["Broader checks were not run."],
  artifacts: [],
})
```

Only `outcome` and `summary` are required. Call once at task completion, then do not continue the task. Put exact JSON, ordered findings, citations, or other requested formats in `result`. Structure is validated; the extension does not verify the truth of a claim. A completed review can find defects. An unrun required check is not a pass. Persona limits remain in effect.

For extensive reports, return a decisive overview and numbered section index. Put `DETAILS_AVAILABLE: <index>` first in `result` when sections remain, after `BLOCKED`/`NEEDS` if blocked, unless an exact format forbids it. Request named sections from the same child without repeating the task.

A wait has one global 16 KiB and 400-line inline limit, including metadata for all requested runs. The tool returns complete report bodies only. When they do not fit, it returns IDs, outcomes, and an index request, not cut-off report bodies. One-shots remain available for this discovery. If the child was stopped or its metadata was pruned, an oversized result supplies its saved report path instead. These are delivery limits, not work budgets. The parent does not receive private transcripts. See the [completion contract](completion-contract.md).

## Human commands and panel

```text
/subagent [--fork] [prompt]
/subagent:<persona> [--fork] [prompt]
/subagents [name-or-id]
/subagents --stop [name-or-id]
/subagents --enable | --disable
```

`Ctrl+Shift+A` opens the child list. All commands accept exact `--help` or `-h`. Argument completion offers `--fork` before a prompt, and active names/IDs for `/subagents`. A human fork requires an idle, persisted parent session. Other creation and management commands can run while the parent works.

The panel supports active steering, queued follow-up, model and thinking controls while idle, and Pi extension UI. Busy `Esc` interrupts; idle `Esc` closes. `Ctrl+D` with empty input detaches without cancelling work. The `return` control places a normally completed response in the parent editor; it does not submit it. Failed, aborted, active, or response-less results are not returned as completed work.

Panel key hints use the host's configured keybindings. A cost total is marked
`billed` only when all included usage parts have `cost.totalFromProvider: true`.
Other totals are marked `est.`. Input, output, and cache cost components remain
catalog estimates. Per-request cost metadata excludes earlier requests.

`/subagents --disable` removes model tool access for future calls; `--enable` restores it. Neither command stops children.

Children use pipe-based RPC. Child creation does not open terminal tabs or windows. Use the parent tool or `/subagents` panel to inspect and control children.

## Personas and child launch

Bundled personas load from `extensions/subagents/personas/`. User personas in `~/.pi/agent/personas/` load afterward and override matching names. Reload after changes.

```markdown
---
name: product-manager
description: Investigate product requirements
context-requirements: Provide the desired outcome, users, scope, and constraints.
model: openai-codex/gpt-6.1-sol
thinking: xhigh
extensions:
  - builtin:codemode
skills:
  - ../skills/product-research/SKILL.md
---
Clarify the requested outcomes and constraints. Do not apply changes.
```

Frontmatter supports `name`, `description`, `context-requirements`, `model`, `thinking`, `extension`/`extensions`, and `skill`/`skills`. Resource paths are relative to the persona. Lists and comma-separated resource strings are supported. Runtime selectors and remote configuration fields are rejected. `preferred-profile` and `preferred-lifetime` are also rejected.

A model is a provider-qualified Pi ID. Without persona defaults, model-tool creation uses `openai-codex/gpt-6.1-sol` and `xhigh`. A human persona-less child uses parent settings. Restored sessions keep their model/thinking history. Supported thinking values are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`.

Children disable ambient extension, skill, prompt-template, and theme discovery. They explicitly load `agent-tools`, `prevent-idle`, and `child-support`, plus selected persona resources. This prevents nested subagent loading. `--tools` stays unset to preserve Pi's normal configured tools. Supported built-in references are `builtin:codemode`, `builtin:tool-search`, `builtin:mcp`, and `builtin:llama.cpp`.

### Host hooks

`SubagentExtensionOptions.validateRestoredSubagent` validates every restored record before installation or process effects. Throw to reject restore.

`piLaunchPolicy` runs synchronously before backend construction for fresh, forked, and restored children. It receives generated `args`, `cwd`, inherited `env`, parent context, and a frozen deep-readonly stored record. Return all three launch values. They are validated and copied. The environment is passed as-is, not merged. Optional `invocation: { command, args }` replaces normal command selection exactly. Throwing prevents backend construction. Launch values are not persisted.

Optional `getPersonaMetadata` returns display-only `{ skills, tools }` lists. Each has at most 20 nonempty strings of at most 128 characters. Invalid metadata is omitted. It does not authorize resources. Optional `getResultMetadata` supplies bounded local result metadata without starting a child.

`buildSubagentProcessArgs` accepts `defaultExtensionPaths`. Omission uses all three bundled child extensions. An explicit list, including `[]`, replaces these defaults; persona extensions still merge without duplicates. A host that replaces defaults must include the report tool and other required child hooks itself. This option does not restrict operating-system authority. Capability flags remain available as `SUBAGENT_PROCESS_ARGS_CAPABILITIES.defaultExtensionPaths`, `SUBAGENT_EXTENSION_CAPABILITIES.piLaunchPolicy`, and `SUBAGENT_EXTENSION_CAPABILITIES.validateRestoredSubagent`.

Registry construction is `new PersistentSubagentRegistry(pi, backendFactory?, validateRestoredSubagent?, piLaunchPolicy?)`. `startPrompt(ctx, target, text, options?)` returns a run synchronously. `wait(runIds, mode, timeoutMs?, signal?)`, `send(target, text)`, `cancel(target)`, `runFor(id)`, and `runsFor(target)` expose its lifecycle. `prompt` remains a wait convenience for host callers.
