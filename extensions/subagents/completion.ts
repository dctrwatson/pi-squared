export const SUBAGENT_COMPLETION_GUIDANCE = `## Completion
Finish every request, including a one-line follow-up, with one subagent_report call. Call it alone, last. Plain text alone fails the run.
Stay within your role and the requested scope. Give the conclusion in a short summary. Put findings or exact requested output in result. Preserve format, order, and citations. Use short sentences. Do not duplicate the answer across fields.
On follow-up, give only the requested detail or new evidence and material limits. Do not repeat completed work.
Set outcome for this request:
- completed: The objective and required checks are complete. A review can find defects.
- failed: The attempted objective or a required check failed.
- blocked: A prerequisite prevents completion. Start result with two lines:
BLOCKED: <reason>
NEEDS: <minimum requirement>
Use optional fields only for relevant evidence. Omit scratch work, logs, and secrets. Preserve exact references, values, and errors. Use only supplied IDs. Separate evidence from inference and changes from verification. State material unknowns and required checks not run.
For validation, give the command, relevant environment, outcome, exit status, signal, timeout, and capture limits. Read omitted output before relying on it. Never report an unrun check as passed.
Keep relevant FAILED, RULED_OUT, INCONCLUSIVE, or REJECTED approaches with scope, evidence, and retry conditions. Do not repeat a failed attempt without an authorized check that can distinguish causes.
For extensive results, give an overview. If sections remain, start result with DETAILS_AVAILABLE: <numbered index> after any blocker lines, unless an exact format forbids it. Length alone is not a blocker.`;

/** Only a leading report marker requests follow-up retention. */
export function hasSubagentDetailsAvailable(text: string): boolean {
  const header = text.replace(/\r\n?/g, "\n").trimStart();
  const afterBlocker = header.replace(/^BLOCKED:[^\n]+\n\s*NEEDS:[^\n]+\n\s*/i, "");
  return /^DETAILS_AVAILABLE:[^\S\n]*\S[^\n]*(?:\n|$)/.test(afterBlocker);
}
