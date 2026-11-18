import test from "node:test";
import assert from "node:assert/strict";
import { MAX_SUBAGENT_ACTIVITY_BYTES, SubagentActivity } from "../../extensions/subagents/activity.ts";

const run = { id: "backend-run", runtime: "pi" };
const emit = (activity, event, now) => activity.observe({ ...event, run }, now);

function startTool(activity, id, now = 10, args = `{"path":"${id}.ts"}`) {
  emit(activity, { type: "tool_started", toolCallId: id, name: "read", args }, now);
}

function completeTool(activity, id, now = 20, isError = false) {
  emit(activity, { type: "tool_completed", toolCallId: id, output: "File contents", isError }, now);
}

test("activity excludes prompts and thinking while retaining completed public messages", () => {
  const activity = new SubagentActivity("sar_one", 0);
  emit(activity, { type: "message_started", message: { role: "user", text: "PRIVATE_PROMPT" } }, 1);
  emit(activity, { type: "message_started", message: { role: "assistant", text: "INCOMPLETE_TEXT", thinking: "PRIVATE_THINKING" } }, 2);
  emit(activity, { type: "message_delta", thinkingDelta: "PRIVATE_DELTA" }, 3);
  emit(activity, { type: "message_delta", textDelta: "INCOMPLETE_DELTA" }, 4);
  emit(activity, { type: "message_completed", message: { role: "assistant", text: "Checking the contract", thinking: "PRIVATE_COMPLETED" } }, 5);
  const snapshot = activity.inspect({}, 6);
  assert.equal(snapshot.latestMessage.text, "Checking the contract");
  assert.equal(snapshot.lastActivityAt, 5);
  assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE_|INCOMPLETE_/);
  assert.equal(snapshot.events.length, 1);
});

test("active tools survive recent-event removal and completed details are bounded separately", () => {
  const activity = new SubagentActivity("sar_one", 0);
  startTool(activity, "first");
  startTool(activity, "second");
  for (let index = 0; index < 100; index++) emit(activity, { type: "status_update", status: `Event ${index}` }, 11 + index);
  const snapshot = activity.inspect({}, 120);
  assert.deepEqual(snapshot.activeTools.map(({ id }) => id), ["first", "second"]);
  assert.equal(snapshot.events.length, 5);
  assert.equal(snapshot.omittedEvents, 97);
  completeTool(activity, "second", 121, true);
  assert.deepEqual(activity.inspect({}, 122).activeTools.map(({ id }) => id), ["first"]);
  assert.equal(activity.inspect({ toolCallId: "second" }, 122).tool.status, "error");
  assert.match(activity.inspect({ toolCallId: "second" }, 122).tool.output, /File contents/);
  for (let index = 0; index < 40; index++) {
    startTool(activity, `later-${index}`, 123 + index);
    completeTool(activity, `later-${index}`, 124 + index);
  }
  assert.equal(activity.inspect({ toolCallId: "first" }, 200).tool.status, "running");
  assert.throws(() => activity.inspect({ toolCallId: "second" }), /not retained/);
});

test("event cursors page in order, report removed events, and reject other runs or future positions", () => {
  const activity = new SubagentActivity("sar_one", 0);
  const initial = activity.inspect({}, 1).nextCursor;
  for (let index = 0; index < 80; index++) emit(activity, { type: "status_update", status: `Event ${index}` }, index + 2);
  let cursor = initial;
  const sequences = [];
  for (let page = 0; page < 30; page++) {
    const snapshot = activity.inspect({ after: cursor, limit: 3 }, 100);
    assert.equal(snapshot.gap, page === 0);
    sequences.push(...snapshot.events.map(({ seq }) => seq));
    cursor = snapshot.nextCursor;
    if (!snapshot.hasMore) break;
  }
  assert.deepEqual(sequences, Array.from({ length: 64 }, (_, index) => index + 17));
  assert.equal(activity.inspect({ after: cursor }).events.length, 0);
  assert.throws(() => activity.inspect({ after: "sar_other:0" }), /not valid for this run/);
  for (const after of ["sar_one:81", "sar_one:-1", "sar_one:01", "sar_one:NaN"]) {
    assert.throws(() => activity.inspect({ after }));
  }
  for (const limit of [0, 51, NaN, 1.5]) assert.throws(() => activity.inspect({ limit }), /limit/);
  assert.throws(() => activity.inspect({ after: initial, toolCallId: "one" }), /cannot be used together/);
});

test("JSON byte limits account for escaping, multibyte text, active tools, and tool details", () => {
  const activity = new SubagentActivity("sar_one", 0);
  const initial = activity.inspect().nextCursor;
  for (let index = 0; index < 40; index++) {
    startTool(activity, `tool-${index}`, index, JSON.stringify({ command: "echo", extra: '"\\界😀'.repeat(5_000) }));
  }
  emit(activity, { type: "tool_updated", toolCallId: "tool-0", output: '\u001b[31m' + '"\\界😀'.repeat(10_000) }, 50);
  emit(activity, { type: "message_completed", message: { role: "assistant", text: '"\\界😀'.repeat(5_000), thinking: "PRIVATE", truncated: true } }, 51);
  const overview = activity.inspect({ after: initial, limit: 50 }, 60);
  assert.ok(overview.omittedActiveTools > 0);
  assert.ok(overview.hasMore);
  assert.ok(overview.activeTools.every(({ truncated }) => truncated));
  const detail = activity.inspect({ toolCallId: "tool-0", limit: 50 }, 60);
  assert.equal(detail.tool.truncated, true);
  assert.doesNotMatch(detail.tool.output, /\u001b|\ufffd/);
  for (const snapshot of [overview, detail]) {
    const json = JSON.stringify(snapshot);
    assert.ok(Buffer.byteLength(json, "utf8") <= MAX_SUBAGENT_ACTIVITY_BYTES);
    assert.doesNotMatch(json, /PRIVATE|\\u001b/);
    assert.deepEqual(JSON.parse(json), snapshot);
  }
  const next = activity.inspect({ after: overview.nextCursor, limit: 50 }, 61);
  assert.equal(next.events[0].seq, overview.events.at(-1).seq + 1);
});

test("smaller byte limits preserve event cursors and retained evidence", () => {
  const activity = new SubagentActivity("sar_one", 0);
  const initial = activity.inspect({}, 1).nextCursor;
  for (let index = 0; index < 20; index++) {
    emit(activity, { type: "status_update", status: '"\\界😀'.repeat(40) }, index + 2);
  }
  let cursor = initial;
  const sequences = [];
  for (let page = 0; page < 20; page++) {
    const snapshot = activity.inspect({ after: cursor, limit: 50, maxBytes: 1000 }, 30);
    assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) <= 1000);
    assert.ok(snapshot.events.length > 0);
    sequences.push(...snapshot.events.map(({ seq }) => seq));
    cursor = snapshot.nextCursor;
    if (!snapshot.hasMore) break;
  }
  assert.deepEqual(sequences, Array.from({ length: 20 }, (_, index) => index + 1));
  assert.equal(activity.inspect({ after: initial, limit: 50 }, 30).events[0].seq, 1);
  for (const maxBytes of [0, -1, 1.5, NaN]) assert.throws(() => activity.inspect({ maxBytes }));
  assert.throws(() => activity.inspect({ maxBytes: 1 }), /metadata/);
});

test("snapshots cannot mutate retained activity and inspection does not consume events", () => {
  const activity = new SubagentActivity("sar_one", 0);
  startTool(activity, "one");
  emit(activity, { type: "message_completed", message: { role: "assistant", text: "Public message", thinking: "" } }, 11);
  const snapshot = activity.inspect({ toolCallId: "one" }, 12);
  const expected = structuredClone(snapshot);
  snapshot.tool.args = "Changed";
  snapshot.activeTools[0].argsPreview = "Changed";
  snapshot.events[0].text = "Changed";
  snapshot.latestMessage.text = "Changed";
  assert.deepEqual(activity.inspect({ toolCallId: "one" }, 12), expected);
});

test("finish freezes duration, preserves unfinished evidence, and ignores late events", () => {
  const activity = new SubagentActivity("sar_one", 0);
  startTool(activity, "one", 10);
  activity.finish("cancelled", 20);
  const snapshot = activity.inspect({ toolCallId: "one" }, 30);
  assert.equal(snapshot.elapsedMs, 20);
  assert.equal(snapshot.phase, "cancelled");
  assert.equal(snapshot.activeTools.length, 0);
  assert.equal(snapshot.tool.status, "interrupted");
  assert.equal(snapshot.tool.endedAt, 20);
  emit(activity, { type: "status_update", status: "LATE_OUTPUT" }, 40);
  activity.finish("completed", 50);
  const later = activity.inspect({ toolCallId: "one" }, 60);
  assert.deepEqual({ ...later, observedAt: 30 }, snapshot);
});

test("retry, compaction, dialog, and settlement phases are observations, not success claims", () => {
  const activity = new SubagentActivity("sar_one", 0);
  for (const [event, phase] of [
    [{ type: "run_started" }, "working"],
    [{ type: "retry_started", attempt: 1, maxAttempts: 3, errorMessage: "Unavailable", delayMs: 100 }, "retrying"],
    [{ type: "compaction_started", reason: "threshold" }, "compacting"],
    [{ type: "compaction_completed", aborted: false, willRetry: true, tokensBefore: 100, estimatedTokensAfter: 50 }, "retrying"],
    [{ type: "ui_prompt_start", kind: "confirm", title: "Continue?" }, "waiting_for_user"],
    [{ type: "ui_prompt_end", kind: "confirm" }, "working"],
    [{ type: "run_settled" }, "finalizing"],
  ]) {
    emit(activity, event, 1);
    assert.equal(activity.inspect().phase, phase);
  }
  startTool(activity, "one");
  completeTool(activity, "one");
  assert.match(activity.inspect().events.at(-1).text, /without a tool error/);
  assert.doesNotMatch(activity.inspect().events.at(-1).text, /passed|correct|validated/i);
});

test("terminal text is cleaned without a false truncation flag", () => {
  const activity = new SubagentActivity("sar_one", 0);
  startTool(activity, "one");
  emit(activity, { type: "tool_completed", toolCallId: "one", output: "\u001b[31mComplete\u001b[0m\r\n", isError: false }, 20);
  emit(activity, { type: "message_completed", message: { role: "assistant", text: "Complete\r\n", thinking: "" } }, 21);
  const snapshot = activity.inspect({ toolCallId: "one" }, 22);
  assert.equal(snapshot.tool.output, "Complete \n");
  assert.equal(snapshot.tool.truncated, undefined);
  assert.equal(snapshot.latestMessage.truncated, undefined);
  assert.ok(snapshot.events.every(({ truncated }) => truncated === undefined));
});

test("upstream truncation remains explicit on messages, events, and tool details", () => {
  const activity = new SubagentActivity("sar_one", 0);
  emit(activity, { type: "tool_started", toolCallId: "one", name: "read", args: "Small", truncated: true }, 1);
  emit(activity, { type: "tool_completed", toolCallId: "one", output: "Small", isError: false, truncated: true }, 2);
  emit(activity, { type: "message_completed", message: { role: "assistant", text: "Small", thinking: "", truncated: true } }, 3);
  const snapshot = activity.inspect({ toolCallId: "one" }, 4);
  assert.equal(snapshot.tool.truncated, true);
  assert.equal(snapshot.latestMessage.truncated, true);
  assert.ok(snapshot.events.every(({ truncated }) => truncated));
});
