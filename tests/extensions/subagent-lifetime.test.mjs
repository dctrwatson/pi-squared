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
      async stop() {
        log.stops++;
        busy = false;
        await options.stop?.(log.stops);
      },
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
  await eventually(() => h.log.prompts.length === 1);
  const active = await h.call({ action: "wait", run_ids: [started.details.run_id], timeout_ms: 0 });
  assert.equal(active.details.timedOut, true);
  assert.equal(active.details.runs[0].id, started.details.run_id);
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

test("wait delivery exposes IDs before startup and list selects only the latest run", async (t) => {
  const h = await harness(t);
  const updates = [];
  const complete = await h.start("convenience", { delivery: "wait" });
  assert.equal(complete.details.ok, true, complete.content[0].text);
  const id = complete.details.subagent.id;
  const first = complete.details.runs[0];
  assert.equal(first.state, "completed");
  const followup = await h.call({ action: "prompt", id, prompt: "Follow up", delivery: "wait" },
    undefined, (update) => updates.push(update));
  const latest = followup.details.runs[0];
  assert.equal(latest.state, "completed");
  assert.ok(updates[0].content[0].text.includes(`run_id=${latest.id}`));
  assert.match(updates[0].content[0].text, /child_id=.*run_id=.*state=starting/);
  const listed = await h.call({ action: "list" });
  assert.equal(listed.details.subagents[0].runId, latest.id);
  assert.ok(listed.content[0].text.includes(`child_id=${id}`));
  assert.ok(listed.content[0].text.includes("persona=worker"));
  assert.ok(listed.content[0].text.includes(`run_id=${latest.id}`));
  assert.equal(listed.content[0].text.includes(first.id), false);
});

test("detached delivery applies to one follow-up, not the retained child", async (t) => {
  const h = await harness(t);
  const initial = await h.start("retained", { delivery: "wait" });
  const id = initial.details.subagent.id;
  h.events.get("before_agent_start")({ systemPromptOptions: {} });
  const detached = await h.call({ action: "prompt", id, prompt: "Optional check", delivery: "detached" });
  const notices = () => h.ctx.sessionManager.getBranch().filter((entry) => entry.customType === "subagent-background-completion");
  await eventually(() => notices().length === 1);
  assert.ok(notices()[0].data.includes(detached.details.run_id));
  const boundary = { outcome: "completed", entries: [], message: { role: "assistant", content: [] } };
  assert.equal(await h.events.get("turn_end")(boundary, h.ctx), undefined);
  await h.wait(detached);
  const next = await h.call({ action: "prompt", id, prompt: "Required check" });
  await eventually(() => h.log.prompts.length === 3);
  await new Promise(setImmediate);
  const delivery = await h.events.get("turn_end")(boundary, h.ctx);
  assert.deepEqual(delivery.entries[0].details.runIds, [next.details.run_id]);
  assert.equal(notices().length, 1);
});

test("interrupted wait delivery leaves the original run available by ID", async (t) => {
  const { promise, resolve } = Promise.withResolvers();
  const h = await harness(t, () => promise);
  const abort = new AbortController();
  const started = h.call({ action: "create", persona: "worker", prompt: "Inspect", delivery: "wait" }, abort.signal);
  await eventually(() => h.log.prompts.length === 1);
  abort.abort();
  const interrupted = await started;
  assert.equal(interrupted.details.error.code, "CANCELLED");
  assert.ok(interrupted.details.run_id);
  resolve(report("Recovered result"));
  const waited = await h.wait(interrupted);
  assert.ok(waited.content[0].text.includes("Recovered result"));
  assert.equal(h.log.aborts, 0);
  assert.equal(h.log.prompts.length, 1);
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

test("one-shot delivery includes a report that fits exactly with its cleanup notice", async (t) => {
  let body = "sample";
  const h = await harness(t, () => report(body));
  const options = { lifetime: "one-shot", delivery: "wait" };
  // Equal-length names and fixed-width IDs give the two responses the same overhead.
  const sample = await h.start("sample-a", options);
  const overhead = Buffer.byteLength(sample.content[0].text) - Buffer.byteLength(body);
  body = "x".repeat(MAX_SUBAGENT_RESPONSE_BYTES - overhead);
  const exact = await h.start("sample-b", options);
  assert.equal(Buffer.byteLength(exact.content[0].text), MAX_SUBAGENT_RESPONSE_BYTES);
  assert.ok(exact.content[0].text.includes(body));
  assert.equal(exact.details.subagent.status, "stopped");
});

test("a repeated wait retries a failed one-shot stop without repeating the work", async (t) => {
  const h = await harness(t, () => report("Saved findings"), {
    stop(attempt) {
      if (attempt === 1) throw new Error("stop failed\n".repeat(1_000));
    },
  });
  const launch = await h.start("retry-cleanup", { lifetime: "one-shot" });
  const status = { action: "status", id: launch.details.child_id };
  const first = await h.wait(launch);
  assert.ok(first.content[0].text.includes("Saved findings"));
  assert.ok(first.content[0].text.includes("stop failed"));
  assert.ok(first.content[0].text.split("\n").length <= MAX_SUBAGENT_RESPONSE_LINES);
  assert.equal((await h.call(status)).details.subagent.status, "stopping");
  const retry = await h.wait(launch);
  assert.ok(retry.content[0].text.includes("Saved findings"));
  assert.equal((await h.call(status)).details.subagent.status, "stopped");
  assert.equal(h.log.stops, 2);
  assert.equal(h.log.prompts.length, 1);
});

test("wait defers only the reports that exceed the shared byte or line limit", async (t) => {
  for (const mode of ["bytes", "lines"]) {
    await t.test(mode, async (t) => {
      // Each report fits alone. Only the two smaller ones fit together.
      const large = `LARGE_HEAD${mode === "bytes" ? "界".repeat(4_000) : "large\n".repeat(300)}LARGE_TAIL`;
      const medium = `MEDIUM_HEAD${mode === "bytes" ? "é".repeat(3_000) : "medium\n".repeat(180)}MEDIUM_TAIL`;
      const small = mode === "bytes" ? "small".repeat(1_000) : "small\n".repeat(120);
      const bodies = { large, medium, small };
      const h = await harness(t, (name) => report(bodies[name]));
      const runs = await Promise.all(Object.keys(bodies).map((name) => h.start(name, { lifetime: "one-shot" })));
      const run_ids = runs.map((launch) => launch.details.run_id);
      const waited = await h.call({ action: "wait", run_ids });
      const text = waited.content[0].text;
      assert.ok(Buffer.byteLength(text) <= MAX_SUBAGENT_RESPONSE_BYTES);
      assert.ok(text.split("\n").length <= MAX_SUBAGENT_RESPONSE_LINES);
      assert.ok(text.includes(medium) && text.includes(small));
      assert.ok(text.indexOf(medium) < text.indexOf(small));
      assert.doesNotMatch(text, /LARGE_HEAD|LARGE_TAIL|界|large\n/);
      assert.ok(text.includes(`run_id=${run_ids[0]}`));
      assert.ok(text.includes(`report_sha256=${waited.details.runs[0].reportRef.sha256}`));
      for (const [index, launch] of runs.entries()) {
        const status = await h.call({ action: "status", id: launch.details.child_id });
        assert.equal(status.details.subagent.lifetime, index === 0 ? "task" : "one-shot");
        assert.equal(status.details.subagent.status === "stopped", index !== 0);
      }
      assert.ok(JSON.stringify(waited.details).length < 4_000);
      const recovered = await h.wait(runs[0]);
      assert.ok(recovered.content[0].text.includes(large));
      assert.equal(h.log.prompts.length, 3);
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
      const status = await h.call({ action: "status", id: original.details.child_id });
      assert.equal(status.details.error.code, "SUBAGENT_FAILED");
      const id = original.details.run_id;
      const waited = await h.wait(original);
      assert.equal(waited.details.ok, true, waited.content[0].text);
      const [run] = waited.details.runs;
      assert.equal(run.id, id);
      assert.equal(run.state, "completed");
      if (large) {
        assert.ok(!waited.content[0].text.includes(body.slice(0, 100)));
        const chunks = [];
        let offset = 0;
        do {
          const response = await h.call({ action: "report", id, byte_offset: offset, sha256: run.reportRef.sha256 });
          assert.equal(response.details.ok, true);
          const page = response.details.page;
          assert.equal(page.runId, id);
          assert.equal(page.encoding, "utf8");
          chunks.push(page.data);
          if (page.nextOffset !== null) {
            assert.ok(page.nextOffset > offset);
            assert.equal(page.nextOffset, offset + Buffer.byteLength(page.data));
          }
          offset = page.nextOffset;
        } while (offset !== null);
        assert.ok(chunks.length > 1);
        assert.equal(chunks.join(""), JSON.stringify(report(body)));
      } else {
        assert.ok(waited.content[0].text.includes(body));
      }
      assert.equal(h.log.prompts.length, 1);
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
  assert.equal(unread.details.error.code, "INVALID_INPUT");
  assert.equal(unread.details.child_id, request.id);
  assert.ok(unread.details.error.message.includes(first.details.run_id));
  assert.equal(unread.details.run_id, undefined);
  assert.equal(h.log.prompts.length, 1);
  await h.wait(first);
  const second = await h.call(request);
  assert.equal(second.details.ok, true, second.content[0].text);
  await eventually(() => h.log.prompts.length === 2);
  await new Promise(setImmediate);
  await h.wait(first);
  const stale = await h.call(request);
  assert.equal(stale.details.error.code, "INVALID_INPUT");
  assert.ok(stale.details.error.message.includes(second.details.run_id));
  assert.equal(h.log.prompts.length, 2);
  await h.wait(second);
  const retry = await h.call(request);
  assert.equal(retry.details.ok, true);
  assert.notEqual(retry.details.run_id, second.details.run_id);
  await h.wait(retry);
  assert.equal(h.log.prompts.length, 3);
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
  const next = await h.call({ action: "prompt", id: first.details.child_id, prompt: "Return the section index", delivery: "wait" });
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
