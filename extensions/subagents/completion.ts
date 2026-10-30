export const SUBAGENT_COMPLETION_GUIDANCE = `## Completion
Complete only the current request within persona limits. Call subagent_report once when finished; do not continue the task after reporting. Use outcome completed, failed, or blocked and a concise summary. Put the exact requested findings or output format in result, without an extra wrapper. Report fields do not authorize extra work.
Completed means the assigned objective and required checks are complete; a completed review can find defects. Failed means attempted work or a required check failed. Blocked means a prerequisite prevents completion. Never call an unrun check passed. For blocked work, put BLOCKED: <reason> and NEEDS: <minimum requirement> first in result.
Keep scratch, routine progress, and tool logs private. Preserve requested order, citations, paths and line ranges, symbols, before/after values, units, versions, flags, environment variables, errors, and supplied SHA length. Use supplied task, child, and run IDs only; never infer IDs from persona names. Distinguish observed facts, inference, edits, commits, deployment, and verification. Exclude secrets.
Use changed_files, validation, risks, and artifacts only for relevant evidence; omit empty optional fields. For validation, give command, relevant environment, result, exit/signal/timeout, and capture limits. Read omitted output before relying on it. State consequential unknowns and required checks not run. Use "none observed" only when it matters.
Retain relevant Negative Knowledge after success: FAILED, RULED_OUT, INCONCLUSIVE, or REJECTED approaches with scope, evidence, and retry condition. No reproduction does not show no bug. Do not repeat unchanged failed work without an authorized discriminating retest.
On follow-up, return only requested sections or new evidence, changes, and validation, with material limits. Do not repeat completed work. For extensive results, give a decisive overview and numbered index. If sections remain, put DETAILS_AVAILABLE: <numbered section index> first in result, after the blocker lines if blocked, unless an exact format forbids it. Length alone is not a blocker.`;

/** Only a leading report marker requests follow-up retention. */
export function hasSubagentDetailsAvailable(text: string): boolean {
  const header = text.replace(/\r\n?/g, "\n").trimStart();
  const afterBlocker = header.replace(/^BLOCKED:[^\n]+\n\s*NEEDS:[^\n]+\n\s*/i, "");
  return /^DETAILS_AVAILABLE:[^\S\n]*\S[^\n]*(?:\n|$)/.test(afterBlocker);
}
