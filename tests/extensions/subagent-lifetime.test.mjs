import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import subagents, { PersistentSubagentRegistry, MAX_SUBAGENT_RESPONSE_BYTES, MAX_SUBAGENT_RESPONSE_LINES } from "../../extensions/subagents/index.ts";

const capabilities = {
  extensionUi: false, steering: true, queuedFollowUp: true, modelControls: false,
  thinkingControls: false, sessionHistory: false, sessionFile: false, usage: false, toolOutput: true,
};
function report(result, outcome = "completed") {
  return { outcome, summary: `${outcome} request`, result, changed_files: [], validation: [], risks: [], artifacts: [] };
}
async function harness(t, responseFor = (text) => report(`Complete ${text}`), options = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-subagent-lifecycle-"));
  const personaDirectory = join(root, "personas");
  await mkdir(personaDirectory);
  await writeFile(join(personaDirectory, "worker.md"), "---\nname: worker\ndescription: Execute assigned changes\n---\nApply only assigned work.\n");
  const log = { constructed: 0, prompts: [], messages: [], aborts: 0, stops: 0 };
  const events = new Map();
  let branch = [];
  let tool;
  let sequence = 0;
  const backendFactory = (callbacks) => {
    log.constructed++;
    let current;
    let busy = false;
    const completions = new Map();
    return {
      runtime: "pi", displayName: "Fake Pi", capabilities,
      async start() { if (options.start) await options.start(); },
      async stop() { log.stops++; busy = false; },
      getDiagnostics() { return ""; },
      async getState() { return { connection: { runtime: "pi", id: "fake" }, thinkingLevel: "off", isStreaming: busy, isCompacting: false }; },
      async prompt(text) {
        log.prompts.push(text);
        current = { runtime: "pi", id: `backend-${++sequence}` };
        busy = true;
        callbacks.onEvent({ type: "run_started", run: current });
        const run = current;
        void Promise.resolve(responseFor(text, [...log.prompts])).then((value) => {
          if (!busy || current !== run) return;
          const result = typeof value === "string" ? report(value) : value;
          if (result) completions.set(run.id, { text: result.result ?? result.summary, report: result, responseProduced: true, stopReason: "toolUse" });
          callbacks.onEvent({ type: "message_completed", run, message: { role: "assistant", text: result?.result ?? "No report", thinking: "", stopReason: "stop" } });
          busy = false;
          callbacks.onEvent({ type: "run_settled", run });
        });
        return { run };
      },
      async getRunCompletion(run) { return completions.get(run.id); },
      async steer(text) { log.messages.push(text); callbacks.onEvent({ type: "message_started", run: current, message: { role: "user", text } }); },
      async followUp() { throw new Error("Use steering"); },
      async abort() { log.aborts++; busy = false; callbacks.onEvent({ type: "run_settled", run: current }); },
      async clearQueue() { return { steering: [], followUp: [] }; },
      async getHistory() { return []; }, async getSessionStats() { return {}; }, async getAvailableModels() { return []; },
      async setModel() { throw new Error("Unsupported"); }, async cycleModel() { return null; }, async setThinkingLevel() {}, async cycleThinkingLevel() { return null; }, respondToExtensionUI() {},
    };
  };
  subagents({
    registerTool(value) { tool = value; }, registerCommand() {}, registerShortcut() {}, registerEntryRenderer() {},
    on(name, handler) { events.set(name, handler); }, getThinkingLevel() { return "off"; },
    appendEntry(customType, data) { branch.push({ type: "custom", customType, data }); },
  }, { personaDirectory, backendFactory });
  const ctx = { cwd: root, mode: "tui", hasUI: true, scopedModels: [], ui: {}, sessionManager: { getSessionId: () => "lifecycle-parent", getSessionFile: () => undefined, getBranch: () => branch } };
  events.get("session_start")({}, ctx);
  t.after(async () => { await events.get("session_shutdown")({}, ctx); await rm(root, { recursive: true, force: true }); });
  let toolSequence = 0;
  const beginTurn = () => branch.push({ type: "message", message: { role: "assistant", content: [] } });
  const execute = async (params, signal, update) => {
    const toolCallId = `test-${++toolSequence}`;
    const result = await tool.execute(toolCallId, params, signal, update, ctx);
    events.get("tool_result")({ type: "tool_result", toolCallId, toolName: "subagent", input: params, ...result, isError: false }, ctx);
    branch.push({ type: "message", message: { role: "toolResult", toolCallId, toolName: "subagent", ...result } });
    return result;
  };
  const call = (params, signal, update) => {
    beginTurn();
    return execute(params, signal, update);
  };
  const start = (name, extra = {}) => call({ action: "create", persona: "worker", name, purpose: `Own ${name}`, prompt: name, ...extra });
  const wait = (started, extra = {}, signal) => call({ action: "wait", run_ids: [started.details.run_id], ...extra }, signal);
  return { log, call, execute, beginTurn, start, wait, events, ctx, switchBranch(next) { branch = next; } };
}
async function eventually(predicate) {
  for (let index = 0; index < 200; index++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("Condition was not reached");
}

test("create exposes identities and wait is repeatable without usage charges", async (t) => {
  let release;
  const response = new Promise((resolve) => { release = resolve; });
  const h = await harness(t, () => response);
  const started = await h.start("independent");
  assert.equal(started.details.ok, true, started.content[0].text);
  assert.match(started.content[0].text, /child_id=.*run_id=.*state=starting/);
  assert.ok(started.details.run_id);
  const timeout = await h.wait(started, { timeout_ms: 0 });
  assert.equal(timeout.details.timedOut, true);
  assert.match(timeout.content[0].text, /timed_out=true/);
  release(report("Exact requested result"));
  const result = await h.wait(started);
  assert.match(result.content[0].text, /outcome=completed.*result_id=/);
  assert.match(result.content[0].text, /Exact requested result/);
  const repeated = await h.wait(started);
  assert.equal(repeated.content[0].text, result.content[0].text);
  assert.equal(result.usage, undefined); assert.equal(repeated.usage, undefined);
  assert.equal(h.log.prompts.length, 1);
  assert.equal(h.log.stops, 0);
});

test("the async tool result reaches its caller before backend construction", async (t) => {
  const h = await harness(t);
  const started = await h.start("identity-before-backend");
  assert.ok(started.details.run_id);
  assert.equal(h.log.constructed, 0);
});

test("an old one-shot wait does not stop a newer active request", async (t) => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const h = await harness(t, (_text, history) => history.length === 1 ? report("DETAILS_AVAILABLE: 1. Evidence\nEarlier result") : pending);
  const first = await h.start("old-one-shot", { lifetime: "one-shot" });
  await h.wait(first);
  const previousStops = h.log.stops;
  const followup = await h.call({ action: "prompt", id: first.details.child_id, prompt: "Later request" });
  await eventually(() => h.log.prompts.length === 2);
  const old = await h.wait(first);
  assert.equal(old.details.ok, true, old.content[0].text);
  assert.match(old.content[0].text, /Earlier result/);
  assert.equal(h.log.stops, previousStops);
  release(report("Later result"));
  assert.match((await h.wait(followup)).content[0].text, /Later result/);
});

test("wait any and all use run IDs while independent children keep running", async (t) => {
  const gates = new Map();
  const h = await harness(t, (text) => new Promise((resolve) => gates.set(text, resolve)));
  const a = await h.start("branch-a"); const b = await h.start("branch-b");
  await eventually(() => gates.size === 2);
  gates.get("branch-a")(report("Branch A"));
  const run_ids = [a.details.run_id, b.details.run_id];
  const any = await h.call({ action: "wait", run_ids, wait_for: "any" });
  assert.deepEqual(any.details.runs.map((run) => run.state), ["completed", "running"]);
  gates.get("branch-b")(report("Branch B"));
  const all = await h.call({ action: "wait", run_ids, wait_for: "all" });
  assert.deepEqual(all.details.runs.map((run) => run.state), ["completed", "completed"]);
});

test("wait cancellation leaves work active and send exposes message delivery status", async (t) => {
  let release;
  const response = new Promise((resolve) => { release = resolve; });
  const h = await harness(t, () => response);
  const started = await h.start("steer");
  const abort = new AbortController();
  const pending = h.wait(started, {}, abort.signal);
  abort.abort(new Error("Stop waiting"));
  const cancelledWait = await pending;
  assert.equal(cancelledWait.details.error.code, "CANCELLED");
  assert.match(cancelledWait.content[0].text, /child runs continue/);
  await eventually(() => h.log.prompts.length === 1);
  const sent = await h.call({ action: "send", id: started.details.child_id, prompt: "Use new evidence" });
  assert.equal(sent.details.ok, true, sent.content[0].text);
  assert.match(sent.content[0].text, /run_id=.*message_id=.*status=(?:queued|delivered)/);
  await eventually(() => h.log.messages.length === 1);
  const status = await h.call({ action: "status", id: started.details.child_id });
  assert.match(status.content[0].text, /message_id=.*delivered/);
  release(report("Finished with new evidence"));
  assert.match((await h.wait(started)).content[0].text, /Finished with new evidence/);
  assert.equal(h.log.aborts, 0);
});

test("cancel stops a run but keeps the task available for a later prompt", async (t) => {
  const h = await harness(t, (text) => text === "cancel-me" ? new Promise(() => {}) : report("Recovery complete"));
  const started = await h.start("cancel-me");
  await eventually(() => h.log.prompts.length === 1);
  const cancelled = await h.call({ action: "cancel", id: started.details.child_id });
  assert.match(cancelled.content[0].text, /state=cancelled/);
  const followup = await h.call({ action: "prompt", id: started.details.child_id, prompt: "Recover" });
  assert.equal(followup.details.ok, true, followup.content[0].text);
  assert.match((await h.wait(followup)).content[0].text, /Recovery complete/);
  const status = await h.call({ action: "status", id: started.details.child_id });
  assert.notEqual(status.details.subagent.status, "stopped");
});

test("wait_for_result convenience sends visible IDs before startup", async (t) => {
  const h = await harness(t);
  const updates = [];
  const complete = await h.start("convenience", { wait_for_result: true, lifetime: "task" }, undefined);
  assert.equal(complete.details.ok, true, complete.content[0].text);
  const followup = await h.call({ action: "prompt", id: complete.details.subagent.id, prompt: "Follow up", wait_for_result: true }, undefined, (update) => updates.push(update));
  assert.equal(followup.details.ok, true);
  assert.match(updates[0].content[0].text, /child_id=.*run_id=.*state=starting/);
});

test("one-shot complete reports stop only after delivery; all unsafe outcomes retain task context", async (t) => {
  for (const [name, response, retained] of [
    ["complete", report("Complete result"), false],
    ["blocked", report("BLOCKED: Missing evidence\nNEEDS: Evidence", "blocked"), true],
    ["failed", report("Required check failed", "failed"), true],
    ["missing", undefined, true],
    ["sections", report("DETAILS_AVAILABLE: 1. Evidence\nOverview"), true],
    ["large", report(`PRIVATE_HEAD${"x".repeat(20_000)}PRIVATE_TAIL`), true],
  ]) {
    await t.test(name, async (t) => {
      const h = await harness(t, () => response);
      const started = await h.start(name, { lifetime: "one-shot" });
      const waited = await h.wait(started);
      const status = await h.call({ action: "status", id: started.details.child_id });
      assert.equal(status.details.subagent.lifetime, retained ? "task" : "one-shot", waited.content[0].text);
      assert.equal(status.details.subagent.status === "stopped", !retained);
      if (name === "large") {
        assert.match(waited.content[0].text, /progressive discovery/);
        assert.doesNotMatch(waited.content[0].text, /PRIVATE_HEAD|PRIVATE_TAIL/);
      }
    });
  }
});

test("wait report aggregation has one global byte and line cap without partial reports", async (t) => {
  for (const mode of ["bytes", "lines"]) {
    await t.test(mode, async (t) => {
      const response = mode === "bytes" ? `PRIVATE_HEAD${"界".repeat(3_000)}PRIVATE_TAIL` : `PRIVATE_HEAD\n${"line\n".repeat(240)}PRIVATE_TAIL`;
      const h = await harness(t, () => report(response));
      const a = await h.start("aggregate-a", { lifetime: "one-shot" });
      const b = await h.start("aggregate-b", { lifetime: "one-shot" });
      const waited = await h.call({ action: "wait", run_ids: [a.details.run_id, b.details.run_id] });
      const text = waited.content[0].text;
      assert.ok(Buffer.byteLength(text) <= MAX_SUBAGENT_RESPONSE_BYTES);
      assert.ok(text.split("\n").length <= MAX_SUBAGENT_RESPONSE_LINES);
      assert.match(text, /progressive discovery/);
      assert.doesNotMatch(text, /PRIVATE_HEAD|PRIVATE_TAIL|界|\nline/);
      const status = await h.call({ action: "status", id: a.details.child_id });
      assert.equal(status.details.subagent.lifetime, "task");
      assert.notEqual(status.details.subagent.status, "stopped");
      assert.ok(JSON.stringify(waited.details).length < 4_000);
    });
  }
});

test("status and wait details retain bounded refs rather than report bodies or all past runs", async (t) => {
  const h = await harness(t, () => report("x".repeat(2_000)));
  let started = await h.start("history");
  for (let index = 0; index < 8; index++) {
    await h.wait(started);
    started = await h.call({ action: "prompt", id: started.details.child_id, prompt: `Follow up ${index}` });
  }
  await h.wait(started);
  const status = await h.call({ action: "status", id: started.details.child_id });
  assert.ok(status.details.runs.length <= 5);
  assert.doesNotMatch(JSON.stringify(status.details.runs), /x{100}/);
});

test("tree navigation stops old children without writing their state on the destination branch", async (t) => {
  const h = await harness(t, () => new Promise(() => {}));
  const started = await h.start("old-branch");
  await eventually(() => h.log.prompts.length === 1);
  const destination = [];
  h.switchBranch(destination);
  await h.events.get("session_tree")({}, h.ctx);
  await new Promise(setImmediate);
  assert.deepEqual(destination, []);
  assert.ok(h.log.stops > 0);
  const old = await h.call({ action: "status", id: started.details.child_id });
  assert.equal(old.details.ok, false);
  assert.match(old.content[0].text, /Unknown subagent/);
  assert.deepEqual(destination.filter((entry) => entry.type !== "message"), []);
});

test("wait retrieves reports after stopped child metadata is pruned", async (t) => {
  for (const large of [false, true]) {
    await t.test(large ? "large report file recovery" : "complete inline report", async (t) => {
      const body = large ? "x".repeat(20_000) : "Original retained report";
      const h = await harness(t, () => report(body));
      const original = await h.start("pruned-report");
      await h.wait(original);
      await h.call({ action: "stop", id: original.details.child_id });
      for (let index = 0; index < 21; index++) {
        const dormant = await h.call({ action: "create", persona: "worker", name: `newer-${index}`, purpose: `Retain newer context ${index}` });
        assert.equal(dormant.details.ok, true, dormant.content[0].text);
        await h.call({ action: "stop", id: dormant.details.subagent.id });
      }
      const waited = await h.wait(original);
      assert.equal(waited.details.ok, true, waited.content[0].text);
      assert.match(waited.content[0].text, /state=completed/);
      if (large) {
        assert.match(waited.content[0].text, /Read exact saved report bytes with action "report"/);
        const page = await h.call({ action: "report", id: original.details.run_id });
        assert.equal(page.details.ok, true);
        assert.equal(page.details.page.encoding, "utf8");
        assert.ok(page.details.page.data.includes(body.slice(0, 100)), "the decoded page retains exact report bytes");
        assert.doesNotMatch(waited.content[0].text, /Use action "prompt"/);
      } else assert.match(waited.content[0].text, /Original retained report/);
    });
  }
});

test("follow-up prompts require the latest report, not status or a timed-out wait", async (t) => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const h = await harness(t, (_text, history) => history.length === 1 ? pending : report("Follow-up report"));
  const first = await h.start("unread-report");
  const timed = await h.wait(first, { timeout_ms: 0 });
  assert.equal(timed.details.timedOut, true);
  release(report("Review findings"));
  await eventually(() => h.log.prompts.length === 1);
  await new Promise(setImmediate);
  const status = await h.call({ action: "status", id: first.details.child_id });
  assert.equal(status.details.runs[0].state, "completed");
  const request = { action: "prompt", id: first.details.child_id, prompt: "Review the next change" };
  const unread = await h.call(request);
  assert.equal(unread.details.ok, false);
  assert.match(unread.content[0].text, /Read the previous report.*action "wait"/);
  assert.ok(unread.content[0].text.includes(first.details.run_id));
  assert.match(unread.content[0].text, /No request was started/);
  assert.equal(h.log.prompts.length, 1);
  await h.wait(first);
  const second = await h.call(request);
  assert.equal(second.details.ok, true, second.content[0].text);
  await eventually(() => h.log.prompts.length === 2);
  await new Promise(setImmediate);
  await h.wait(first);
  const stale = await h.call(request);
  assert.equal(stale.details.ok, false);
  assert.ok(stale.content[0].text.includes(second.details.run_id));
  await h.wait(second);
  assert.equal((await h.call(request)).details.ok, true);
});

test("a wait in the same assistant turn cannot authorize a follow-up", async (t) => {
  const h = await harness(t);
  const first = await h.start("same-turn");
  h.beginTurn();
  await h.execute({ action: "wait", run_ids: [first.details.run_id] });
  const prompt = { action: "prompt", id: first.details.child_id, prompt: "Follow up" };
  const sameTurn = await h.execute(prompt);
  assert.equal(sameTurn.details.ok, false);
  assert.equal(h.log.prompts.length, 1);
  assert.equal((await h.call(prompt)).details.ok, true);
});

test("failed and blocked reports must be read before another request", async (t) => {
  for (const outcome of ["failed", "blocked"]) {
    await t.test(outcome, async (t) => {
      const h = await harness(t, () => report("Evidence from the previous request", outcome));
      const first = await h.start(`unread-${outcome}`);
      await eventually(() => h.log.prompts.length === 1);
      await new Promise(setImmediate);
      const request = { action: "prompt", id: first.details.child_id, prompt: "Use new evidence" };
      assert.equal((await h.call(request)).details.ok, false);
      await h.wait(first);
      assert.equal((await h.call(request)).details.ok, true);
    });
  }
});

test("a large-report discovery notice permits an index request", async (t) => {
  const h = await harness(t, (_text, history) => history.length === 1 ? report("x".repeat(20_000)) : report("1. Findings; 2. Evidence"));
  const first = await h.start("discovery-follow-up");
  assert.match((await h.wait(first)).content[0].text, /progressive discovery/);
  const next = await h.call({ action: "prompt", id: first.details.child_id, prompt: "Return the section index", wait_for_result: true });
  assert.equal(next.details.ok, true, next.content[0].text);
  assert.match(next.content[0].text, /1\. Findings/);
});

test("report delivery follows the selected branch after restore", async (t) => {
  const h = await harness(t);
  const first = await h.start("branch-report");
  await eventually(() => h.log.prompts.length === 1);
  await new Promise(setImmediate);
  const unreadBranch = structuredClone(h.ctx.sessionManager.getBranch());
  await h.wait(first);
  const readBranch = structuredClone(h.ctx.sessionManager.getBranch());
  h.switchBranch(unreadBranch);
  await h.events.get("session_tree")({}, h.ctx);
  const request = { action: "prompt", id: first.details.child_id, prompt: "Follow up" };
  assert.equal((await h.call(request)).details.ok, false);
  h.switchBranch(readBranch);
  await h.events.get("session_tree")({}, h.ctx);
  assert.equal((await h.call(request)).details.ok, true);
});

test("wait rejects timer values that Node.js would shorten to one millisecond", async (t) => {
  const h = await harness(t);
  const result = await h.call({ action: "wait", run_ids: ["not-started"], timeout_ms: 2_147_483_648 });
  assert.equal(result.details.ok, false);
  assert.equal(result.details.error.code, "INVALID_INPUT");
  assert.match(result.content[0].text, /timeout_ms/);
});
