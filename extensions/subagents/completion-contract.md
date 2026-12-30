# Subagent completion contract

Pi children receive concise instructions from [completion.ts](completion.ts). This reference is not loaded into each child. Persona limits, exact output contracts, ownership, and host permissions remain in effect.

## Final report

End each request with one `subagent_report` call. Call it alone, even for a one-line follow-up. Plain text alone does not complete the run. This child-only tool accepts:

- `outcome`: `completed`, `failed`, or `blocked`.
- `summary`: A nonempty concise task summary.
- `result`: Optional requested findings or exact output format.
- `changed_files`, `validation`, `risks`, `artifacts`: Optional string arrays for relevant evidence.

The tool validates structure and transport size, not the truth of claims. Put exact JSON, finding order, citations, or other caller formats in `result`, without a report wrapper. Empty optional fields can be omitted. Report fields do not authorize extra edits, tests, or artifacts.

| Outcome | Meaning |
| --- | --- |
| `completed` | The assigned objective and required checks are complete. A completed review can find defects. |
| `failed` | An attempted objective or required check failed. |
| `blocked` | A prerequisite prevents completion. Give partial work and the minimum requirement to continue. |

Never call an unrun required check passed. Select the outcome for the assigned scope, not the whole project. Preserve both a failed check and a current blocker when relevant. Missing reports and interrupted or aborted execution are not successful completion.

For blocked work, put these lines first in `result`:

```text
BLOCKED: <reason>
NEEDS: <minimum requirement>
```

Do not repeat unchanged failed work or continue retries after a blocker. Supply missing evidence and prompt the same retained child when continuation is possible.

## Evidence and identity

Keep scratch work, exploratory reasoning, routine progress, tool logs, and full transcripts private. Return conclusions and evidence needed for the next decision.

- Preserve exact paths and line ranges, symbols, before/after values, units, versions, flags, environment variables, errors, and supplied SHA length. Exclude secrets.
- Use supplied child, task, and run IDs only. Do not infer instance IDs from persona names or invent missing IDs.
- Distinguish observed facts, inference, edits, commits, merges, deployment, symptoms, causes, and verification. Do not claim another worker's changes.
- For validation, give command, relevant environment, result, exit status, signal, timeout, and capture limits. Read omitted output before relying on it. Unrun, aborted, timed-out, or incomplete captures are not passes.
- State consequential unknowns and required checks not run. Omit irrelevant fields. Use `none observed` only when that fact matters. Omission is not evidence of `none` or `passed`.

## Negative Knowledge

Retain relevant failed alternatives after success. Give each approach, exact conditions, outcome, evidence, and supported retry condition. State when a retry condition is unknown.

| Kind | Meaning |
| --- | --- |
| `FAILED` | The approach failed under the stated conditions. |
| `RULED_OUT` | A discriminating test rejected a hypothesis within that test's scope. |
| `INCONCLUSIVE` | Evidence is insufficient; the hypothesis remains open. |
| `REJECTED` | An authorized decision rejected the approach for a stated reason. |

No reproduction does not show no bug. Exit 137 alone does not establish OOM. A local macOS/arm64 pass does not resolve a Linux/amd64 failure. Do not repeat an unchanged known failure without an authorized discriminating retest.

## Follow-up and progressive disclosure

A follow-up can ask for clarification or evidence without a new assignment. Answer from retained evidence when possible. Return only the requested detail or new evidence, changes, and validation, with material limits. Do not repeat completed work. A completed detail request does not resolve an earlier blocker without new evidence.

For extensive results, return a decisive overview and numbered section index. Keep key findings, constraints, negative knowledge, and validation limits in the overview. If further sections remain, put this marker first in `result`, after blocker lines if blocked:

```text
DETAILS_AVAILABLE: 1. Findings; 2. Validation; 3. Failed alternatives
```

Omit the marker when no sections remain or an exact output format forbids it. Length alone is not a blocker. Do not create artifacts solely to shorten a report.

Each parent `wait` response or automatic result batch has a 16 KiB and 400-line limit, including run metadata and cleanup notices. The parent receives complete reports that fit, with smaller reports first in the selection. The response keeps the requested run order. For each deferred report, the parent gets IDs, the outcome, a digest, and instructions to read the saved report without another child turn. A notice is not evidence that the parent received the report body.

Blocked, failed, interrupted, incomplete, deferred, and `DETAILS_AVAILABLE` one-shots retain task context. A deferred report does not prevent cleanup of other one-shots. Keep the child until the parent has the required evidence. A normal task or persistent child does not stop merely because it returned a report. Repeatable waits do not rerun work or charge usage again. Parent details contain bounded run references and summaries, not unlimited report history.

These are transport and delivery limits, not work budgets. There are no automatic worktrees or sandbox boundaries. Give each child a small normal dispatch with its scope and project instructions, not a full transcript. Use `/reload` in the parent after you change the shared completion guidance. To use a changed persona, also create a new child. A retained child keeps its original persona.
