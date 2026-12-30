# Codemode call accounting

Hosts can import `registerCodemodeAccounting` from
`extensions/agent-tools/codemode-accounting.ts` and call it with the Pi extension
API after their result/grant hooks. The helper is not auto-registered. It does
not add tools, source records, artifact grants, arguments, or raw results.

A codemode result with nested calls has the same index in `details.call_accounting`
and after `Nested calls (JSON):` before `Output:`. The script output suffix does not
change. Each index has `scope: "native_tool_execution"` and
`backend_dispatch: "not_tracked"`. Neither execution nor a budget charge proves
that a request reached a backend. The index does not count backend requests or retries.

Each `calls` row has `tool_call_id`, `tool`, `executed`, `is_error`, and `state`
(`unfinished` or `finished`). A start event alone proves only preflight. `is_error`
stays null until an outcome is available.

| `executed` | Evidence | Count |
| --- | --- | --- |
| `true` | An execution update, a result, or an end with a duration (including zero) | `usage.tool_executions` |
| `false` | An end without execution evidence | `usage.rejected_before_execution` |
| `null` | A start without either outcome | `usage.execution_unknown` (omitted when zero) |

Local reads and executions that fail or are cancelled count as executions. Older
indexes used `dispatched`, `live_calls`, `rejected_before_dispatch`, and
`dispatch_unknown` for these same native events, not for backend contact.

A host with an attempt budget can set `trackBudgetAdmissions: true`. Call the
returned `recordBudgetAdmission(event)` once at the charge point in `tool_call`.
`usage.budget_admissions` counts those charges for that script only. Direct calls
are outside the script. A charge can precede an execution refusal. Without this
option, the field is absent. Accounting does not enforce or change the budget.

The helper retains at most 128 call records per parent and eight active call
buffers. A queued root gets a buffer only at its first nested start. The helper
retains at most 256 root identities and 256 recent completion identities, each
at most 512 characters. It does not keep an unbounded overflow set.

If a first nested start exceeds the active-buffer cap, the root result gets a
bounded omission index with `complete: false` and `reason: "parent-capacity"`.
That root stays omitted even if a slot becomes free; a later suffix cannot prove
complete accounting. If root identity tracking is unavailable, the result gets
`reason: "parent-tracking-capacity"`. Omission indexes keep usage fields but set
their counts to null, not zero. Unknown totals must not be used as query counts.

The codemode default of two workers limits script execution, not root preflight
starts. `PI_CODEMODE_MAX_WORKERS` can change the worker limit. The helper's
identity and buffer bounds do not depend on native batch size.

`omitted_calls` exposes record loss within an admitted buffer. `unfinished_calls` counts starts
without an observed end; it can include proven executions. Either condition sets
`complete: false`. IDs over 512 characters and tool names over 128 characters are
counted but not retained. Session start/shutdown clears open buffers. Root end
events also release buffers when validation, blocking, or cancellation prevents
a root result. Results arriving after the parent finishes are not added and cannot
change its published snapshot. An interrupted script can have an unfinished
call with unknown execution and a known budget charge.

Pi does not add nested tool results as transcript messages. A review must not
label a child as interrupted only because its transcript result is absent. Use
its nested call record and execution outcome. Source-entry IDs for inline
captures must come from the host's source-record owner; this helper does not
invent transcript IDs.

## Read byte pages in codemode

The repository `read` tool returns byte-page data without a footer in `content`.
Codemode receives `{ content, page }`; `page` has `encoding`, `total_bytes`,
`start_byte`, `end_byte`, `next_start_byte`, and `has_more`. Text sent directly to
the model has raw bytes in one content block and a separate JSON text block
with `page`, including `next_start_byte` and `eof`. The same page fields remain in
result details. Codemode still receives only `{ content, page }`, not the display
metadata block. Byte read errors and default line reads keep their text contract.
Use [`structured: true`](file-tools.md#read) for line results with `ok` and no
source formatting.

`capture_read` retains host-provided `details.source_entry_id` and
`details.observed_at` under `capture_ref` for inline and artifact captures. Each
value has the existing 512-byte original-metadata bound; an oversized value has
an explicit omission reference. Missing or invalid identity stays absent. This
does not create an artifact grant or invent a source record.

Optional null values mean absent. In bytes mode, inert line defaults
`start_line=1`, `max_lines=200`, either boolean `show_line_numbers`, and
`structured=false` are ignored. In line mode, `start_byte=0` and
`encoding="utf8"` are ignored. Other mode-mismatched values are refused.
