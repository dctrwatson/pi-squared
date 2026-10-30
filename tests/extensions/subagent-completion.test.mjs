import test from "node:test";
import assert from "node:assert/strict";
import { SUBAGENT_COMPLETION_GUIDANCE, hasSubagentDetailsAvailable } from "../../extensions/subagents/completion.ts";
import { buildSubagentProcessArgs, formatSubagentContinuityPrompt } from "../../extensions/subagents/personas.ts";
import { isSubagentReport, validateSubagentReport } from "../../extensions/subagents/report.ts";

function appendedSystemPrompt(args) {
  const index = args.lastIndexOf("--append-system-prompt");
  assert.ok(index >= 0);
  return args[index + 1];
}
function occurrences(text, value) { return text.split(value).length - 1; }

test("completion guidance requires one final report and exact findings in result", () => {
  assert.ok(Buffer.byteLength(SUBAGENT_COMPLETION_GUIDANCE) <= 2_600);
  assert.match(SUBAGENT_COMPLETION_GUIDANCE, /Call subagent_report once when finished; do not continue the task after reporting/);
  assert.match(SUBAGENT_COMPLETION_GUIDANCE, /exact requested findings or output format in result/);
  assert.match(SUBAGENT_COMPLETION_GUIDANCE, /Report fields do not authorize extra work/);
  assert.match(SUBAGENT_COMPLETION_GUIDANCE, /completed review can find defects/);
  assert.match(SUBAGENT_COMPLETION_GUIDANCE, /Never call an unrun check passed/);
  assert.match(SUBAGENT_COMPLETION_GUIDANCE, /Read omitted output before relying on it/);
  assert.match(SUBAGENT_COMPLETION_GUIDANCE, /Negative Knowledge after success.*FAILED, RULED_OUT, INCONCLUSIVE, or REJECTED/);
  assert.match(SUBAGENT_COMPLETION_GUIDANCE, /No reproduction does not show no bug/);
  assert.match(SUBAGENT_COMPLETION_GUIDANCE, /On follow-up.*requested sections or new evidence/);
  assert.match(SUBAGENT_COMPLETION_GUIDANCE, /DETAILS_AVAILABLE:.*Length alone is not a blocker/s);
  assert.doesNotMatch(SUBAGENT_COMPLETION_GUIDANCE, /Cursor|400 lines|16 KiB|work budget|transcript handoff/);
});

test("details marker parser accepts only a leading section index", () => {
  for (const text of [
    "DETAILS_AVAILABLE: 1. Validation\n2. Negative knowledge",
    " \t\r\nDETAILS_AVAILABLE: 1. Overview\r\n2. Validation",
    "BLOCKED: Missing evidence\r\nNEEDS: Evidence\r\n\r\nDETAILS_AVAILABLE: 1. Deferred evidence",
  ]) assert.equal(hasSubagentDetailsAvailable(text), true);
  for (const text of [
    "DETAILS_AVAILABLE:   \n1. Validation",
    "```text\nDETAILS_AVAILABLE: 1. Quoted evidence\n```",
    "Overview\nDETAILS_AVAILABLE: 1. Mid-body evidence",
    '{"DETAILS_AVAILABLE":"1. JSON field"}',
  ]) assert.equal(hasSubagentDetailsAvailable(text), false);
});

test("fresh, forked, restored, and persona-less children receive completion guidance once", () => {
  const persona = {
    name: "completion-scout", description: "Inspect completion assembly",
    systemPrompt: "Keep this persona instruction exactly.\nUse a precise local format.",
    extensions: [], skills: [], filePath: "/personas/completion-scout.md",
  };
  for (const [lifetime, options] of [
    ["one-shot", { mode: "fresh", sessionName: "fresh" }],
    ["task", { mode: "fork", parentSessionFile: "/parent.jsonl", sessionName: "fork" }],
    ["persistent", { mode: "fresh", sessionFile: "/restored.jsonl", sessionName: "restored" }],
  ]) {
    const purpose = "Inspect completion assembly";
    const args = buildSubagentProcessArgs({ ...options, persona, purpose, lifetime });
    const prompt = appendedSystemPrompt(args);
    assert.equal(prompt, formatSubagentContinuityPrompt(options.sessionName, purpose, lifetime, options.mode));
    assert.equal(occurrences(prompt, SUBAGENT_COMPLETION_GUIDANCE), 1);
    assert.equal(args[args.indexOf("--system-prompt") + 1], `${persona.systemPrompt}\n`);
    if (options.mode === "fork") assert.match(prompt, /Inherited parent history is background/);
  }
  assert.equal(appendedSystemPrompt(buildSubagentProcessArgs({ mode: "fresh" })), SUBAGENT_COMPLETION_GUIDANCE);
});

test("report evidence arrays are optional", () => {
  assert.equal(isSubagentReport({ outcome: "completed", summary: "Minimal completion" }), true);
});

test("report schema checks structure, not the truth of a child claim", () => {
  const minimal = { outcome: "completed", summary: "Claimed completion", changed_files: [], validation: [], risks: [], artifacts: [] };
  assert.equal(isSubagentReport(minimal), true);
  assert.deepEqual(validateSubagentReport(minimal), minimal);
  const exact = { ...minimal, result: '[{"finding":"exact format"}]', validation: ["Claimed check; not verified by schema"] };
  assert.equal(isSubagentReport(exact), true);
  assert.equal(validateSubagentReport(exact).result, exact.result);
  for (const value of [null, {}, { ...minimal, summary: "" }, { ...minimal, outcome: "success" }, { ...minimal, changed_files: "file.ts" }, { ...minimal, unsupported: true }]) {
    assert.equal(isSubagentReport(value), false);
  }
});
