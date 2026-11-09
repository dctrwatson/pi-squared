import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_SUBAGENT_WAIT_TIMEOUT_MS, PersistentSubagentRegistry } from "../../extensions/subagents/registry.ts";

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

const report = (summary = "Checked the requested scope") => ({
  outcome: "completed", summary, changed_files: [], validation: ["Focused checks passed"], risks: [], artifacts: [],
});
const flush = () => new Promise((resolve) => setImmediate(resolve));

async function environment(t, { holdStartup = false, holdDispatch = false, holdStop = false, holdCompletion = false, queuedFollowUp = false, history = [] } = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-subagent-runs-"));
  const sessionFile = join(root, "child.jsonl");
  await writeFile(sessionFile, "{}\n");
  const entries = [];
  const calls = [];
  const cleanup = [];
  const prompts = [];
  const promptWaiters = [];
  const startup = deferred();
  const acceptance = deferred();
  const stopping = deferred();
  const completion = deferred();
  if (!holdCompletion) completion.resolve();
  if (!holdStop) stopping.resolve();
  if (!holdStartup) startup.resolve();
  if (!holdDispatch) acceptance.resolve();
  let sequence = 0;
  let rejectPersistence = false;
  const api = {
    getThinkingLevel: () => "off",
    appendEntry(customType, data) {
      if (rejectPersistence) throw new Error("Persistence is not available");
      entries.push({ type: "custom", customType, data: structuredClone(data) });
    },
  };
  const context = (branch = entries) => ({
    cwd: root, scopedModels: [], ui: { getEditorText: () => "", setEditorText() {} },
    sessionManager: {
      getSessionId: () => "run-parent", getSessionFile: () => join(root, "parent.jsonl"), getBranch: () => branch,
    },
  });
  const factory = (options) => {
    const completions = new Map();
    const steered = [];
    const call = { options, steered, followed: [], starts: 0, stops: 0, aborts: 0, active: undefined };
    calls.push(call);
    return {
      runtime: "pi", displayName: "Controlled Pi",
      capabilities: {
        extensionUi: false, steering: true, queuedFollowUp, settledFollowUp: false, modelControls: false,
        thinkingControls: false, sessionHistory: history.length > 0, sessionFile: true, usage: false, toolOutput: false,
      },
      async start() {
        call.starts++;
        call.runsAtStart = registry.list().flatMap(({ id }) => registry.runsFor(id));
        await startup.promise;
      },
      async stop() { call.stops++; await stopping.promise; },
      getDiagnostics: () => "",
      async prompt(text) {
        const run = { id: `backend-${++sequence}`, runtime: "pi" };
        call.active = run;
        options.onEvent({ type: "run_started", run });
        options.onEvent({ type: "message_started", run, message: { role: "user", text } });
        const control = {
          run, call,
          emit(event) { options.onEvent({ ...event, run }); },
          continueWith(text) {
            options.onEvent({ type: "message_completed", run, message: { role: "assistant", text: "Intermediate response", thinking: "", stopReason: "stop" } });
            options.onEvent({ type: "run_ended", run, willRetry: false });
            options.onEvent({ type: "run_started", run });
            options.onEvent({ type: "message_started", run, message: { role: "user", text } });
          },
          deliver(message) { options.onEvent({ type: "message_started", run, message: { role: "user", text: message } }); },
          settle(text = "Task result", completionReport = report(text), aborted = false) {
            completions.set(run.id, { text, responseProduced: true, stopReason: "stop", ...(completionReport ? { report: completionReport } : {}) });
            options.onEvent({ type: "message_completed", run, message: { role: "assistant", text, thinking: "", stopReason: "stop" } });
            options.onEvent({ type: "run_settled", run, ...(aborted ? { aborted: true } : {}) });
          },
          crash() { options.onExit({ code: 1, signal: null, diagnostics: "Child failed", intentional: false }); },
        };
        prompts.push(control);
        promptWaiters.shift()?.resolve(control);
        await acceptance.promise;
        return { run };
      },
      async steer(text) { steered.push(text); },
      async followUp(text) {
        if (!queuedFollowUp) throw new Error("Unsupported");
        call.followed.push(text);
        return { run: call.active };
      },
      async clearQueue() { return { steering: [], followUp: [] }; },
      async abort() {
        call.aborts++;
        if (call.active) options.onEvent({ type: "run_settled", run: call.active, aborted: true });
      },
      async getState() { return {
        connection: { id: `connection-${calls.length}`, runtime: "pi" }, thinkingLevel: "off",
        isStreaming: false, isCompacting: false, sessionFile,
      }; },
      async getRunCompletion(run) { await completion.promise; return completions.get(run.id); },
      async getHistory() { return history; }, async getSessionStats() { return {}; }, async getAvailableModels() { return []; },
      async setModel() { throw new Error("Unsupported"); }, async cycleModel() { return null; },
      async setThinkingLevel() {}, async cycleThinkingLevel() { return null; }, respondToExtensionUI() {},
    };
  };
  const registry = new PersistentSubagentRegistry(api, factory);
  registry.restore(context());
  const child = registry.create(context(), { name: "worker", purpose: "Check the assigned scope", mode: "fresh" });
  let consumed = 0;
  const nextPrompt = async () => {
    if (prompts[consumed]) return prompts[consumed++];
    const waiter = deferred();
    promptWaiters.push(waiter);
    const prompt = await waiter.promise;
    consumed++;
    return prompt;
  };
  const openPanel = ({ initialPrompt = "", target = child.id, ctx = context() } = {}) => {
    const ready = deferred();
    ctx.ui.custom = (build) => {
      const closed = deferred();
      const panel = build({ requestRender() {} }, { fg: (_color, text) => text, bold: (text) => text }, {
        matches: (data, action) => data === action,
      }, closed.resolve);
      ready.resolve(panel);
      return closed.promise;
    };
    const result = registry.open(ctx, target, initialPrompt);
    cleanup.push(async () => {
      const panel = await ready.promise;
      panel.setInput("");
      panel.handleInput("app.exit");
      await result;
    });
    return { ready: ready.promise, result, ctx };
  };
  t.after(async () => {
    for (const close of cleanup) await close();
    stopping.resolve();
    await registry.shutdown();
    await rm(root, { recursive: true, force: true });
  });
  return { root, entries, calls, registry, context, child, factory, api, startup, acceptance, stopping, completion, nextPrompt, openPanel,
    failPersistence() { rejectPersistence = true; }, allowPersistence() { rejectPersistence = false; } };
}

test("run IDs and immutable references exist before backend construction", async (t) => {
  const env = await environment(t);
  const run = env.registry.startPrompt(env.context(), env.child.id, "Inspect the scope");
  assert.equal(run.state, "starting");
  assert.equal(env.calls.length, 0);
  assert.equal(env.registry.summaryFor(env.child.id).runId, run.id);
  const reference = env.entries.at(-1).data.runs[0];
  assert.equal(reference.id, run.id);
  assert.equal(JSON.stringify(env.entries).includes("Inspect the scope"), false);
  assert.equal(JSON.parse(await readFile(reference.path, "utf8")).run.id, run.id);
  const active = await env.nextPrompt();
  active.settle();
  const result = await env.registry.wait([run.id]);
  assert.equal(result.runs[0].state, "completed");
  assert.notEqual(result.runs[0].resultRef.path, reference.path);
  assert.equal(JSON.parse(await readFile(reference.path, "utf8")).run.state, "starting");
  assert.equal(env.registry.runFor(run.id).result.report.summary, "Task result");
  assert.deepEqual(env.registry.runFor(run.id), result.runs[0]);
});

test("inspection is read-only before startup and reports unavailable dormant activity", async (t) => {
  const env = await environment(t);
  const before = structuredClone(env.entries);
  const dormant = env.registry.inspect(env.child.id);
  assert.equal(dormant.state, "dormant");
  assert.equal(dormant.activity, undefined);
  assert.match(dormant.unavailableReason, /not retained/);
  assert.deepEqual(env.entries, before);
  assert.equal(env.calls.length, 0);
  const run = env.registry.startPrompt(env.context(), env.child.id, "Current request");
  const dispatched = structuredClone(env.entries);
  const starting = env.registry.inspect(run.id);
  assert.equal(starting.runId, run.id);
  assert.equal(starting.state, "starting");
  assert.equal(starting.activity.phase, "starting");
  assert.deepEqual(env.entries, dispatched);
  assert.equal(env.calls.length, 0);
  await env.registry.cancel(run.id);
});

test("inspection preserves parallel activity, tool details, and actual steering delivery without prompt leakage", async (t) => {
  const env = await environment(t, { history: [{ role: "assistant", text: "INHERITED_SECRET", thinking: "PRIVATE_HISTORY" }] });
  const run = env.registry.startPrompt(env.context(), env.child.id, "PRIVATE_REQUEST");
  const prompt = await env.nextPrompt();
  await flush();
  prompt.emit({ type: "tool_started", toolCallId: "read-call", name: "read", args: '{"path":"auth.ts"}' });
  prompt.emit({ type: "tool_started", toolCallId: "test-call", name: "bash", args: '{"command":"npm run test:quick"}' });
  prompt.emit({ type: "tool_updated", toolCallId: "test-call", output: "Tests are running" });
  prompt.emit({ type: "message_completed", message: { role: "assistant", text: "Checking expiry validation", thinking: "PRIVATE_THINKING" } });
  const message = await env.registry.send(run.id, "PRIVATE_STEERING");
  await flush();
  const before = structuredClone(env.entries);
  const inspection = env.registry.inspect(run.id);
  assert.equal(inspection.runId, run.id);
  assert.equal(inspection.activity.activeTools.length, 2);
  assert.deepEqual(inspection.messages, [{ id: message.id, status: "queued" }]);
  assert.doesNotMatch(JSON.stringify(inspection), /PRIVATE_|INHERITED_SECRET/);
  const details = env.registry.inspect(run.id, { toolCallId: "test-call" });
  assert.match(JSON.stringify(details.activity.tool), /npm run test:quick/);
  assert.match(JSON.stringify(details.activity.tool), /Tests are running/);
  assert.deepEqual(env.entries, before);
  assert.equal(env.calls.length, 1);
  assert.deepEqual(env.calls[0].steered, ["PRIVATE_STEERING"]);
  prompt.deliver(message.text);
  assert.equal(env.registry.inspect(run.id).messages[0].status, "delivered");
  prompt.emit({ type: "tool_completed", toolCallId: "read-call", output: "File contents", isError: false });
  assert.equal(env.registry.inspect(run.id).activity.activeTools.length, 1);
  prompt.settle();
  await env.registry.wait([run.id]);
  const settled = env.registry.inspect(run.id).activity;
  assert.equal(settled.activeTools.length, 0);
  await flush();
  assert.equal(env.registry.inspect(run.id).activity.elapsedMs, settled.elapsedMs);
});

test("inspection isolates newer runs and old-run steering cannot reach new work", async (t) => {
  const env = await environment(t);
  const first = env.registry.startPrompt(env.context(), env.child.id, "First request");
  const firstPrompt = await env.nextPrompt();
  firstPrompt.emit({ type: "tool_started", toolCallId: "old-call", name: "read", args: "OLD_TARGET" });
  firstPrompt.settle();
  await env.registry.wait([first.id]);
  assert.ok(env.registry.inspect(first.id).activity);
  const second = env.registry.startPrompt(env.context(), env.child.id, "Second request");
  const secondPrompt = await env.nextPrompt();
  firstPrompt.emit({ type: "tool_started", toolCallId: "late-call", name: "read", args: "STALE_TARGET" });
  assert.equal(env.registry.inspect(first.id).activity, undefined);
  assert.equal(env.registry.inspect(env.child.name).runId, second.id);
  assert.doesNotMatch(JSON.stringify(env.registry.inspect(second.id)), /OLD_TARGET|STALE_TARGET/);
  await assert.rejects(env.registry.send(first.id, "Do not send"), /no active run/);
  assert.deepEqual(env.calls.at(-1).steered, []);
  await env.registry.cancel(second.id);
  assert.equal(env.registry.inspect(second.id).state, "cancelled");
  assert.equal(env.registry.inspect(second.id).activity.activeTools.length, 0);
  secondPrompt.settle("Late completion");
  await flush();
  assert.equal(env.registry.inspect(second.id).state, "cancelled");
});

test("inspection binds activity to the backend run that owns the registry request", async (t) => {
  const env = await environment(t, { holdCompletion: true });
  const run = env.registry.startPrompt(env.context(), env.child.id, "Inspect");
  const prompt = await env.nextPrompt();
  prompt.emit({ type: "tool_started", toolCallId: "owned", name: "read", args: "OWNED_TARGET" });
  prompt.settle();
  const foreign = { id: "another-backend-run", runtime: "pi" };
  const emit = (event) => env.calls[0].options.onEvent(event);
  emit({ type: "run_started", run: foreign });
  emit({ type: "tool_started", run: foreign, toolCallId: "foreign", name: "read", args: "FOREIGN_TARGET" });
  emit({ type: "extension_error", error: "FOREIGN_ERROR" });
  const inspection = env.registry.inspect(run.id);
  assert.match(JSON.stringify(inspection), /OWNED_TARGET/);
  assert.doesNotMatch(JSON.stringify(inspection), /FOREIGN_TARGET|FOREIGN_ERROR/);
  env.completion.resolve();
  await env.registry.wait([run.id]);
});

test("a temporary persistence failure does not freeze activity while the operation continues", async (t) => {
  const env = await environment(t);
  const run = env.registry.startPrompt(env.context(), env.child.id, "Inspect");
  env.failPersistence();
  const prompt = await env.nextPrompt();
  await flush();
  assert.equal(env.registry.runFor(run.id).state, "failed");
  prompt.emit({ type: "tool_started", toolCallId: "still-running", name: "read", args: "Current file" });
  assert.equal(env.registry.inspect(run.id).activity.activeTools.length, 1);
  env.allowPersistence();
  prompt.settle();
  await flush();
  assert.equal((await env.registry.wait([run.id])).runs[0].state, "completed");
  assert.equal(env.registry.inspect(run.id).activity.activeTools.length, 0);
});

test("restore discards inspection activity without starting work or accepting stale events", async (t) => {
  const env = await environment(t);
  const run = env.registry.startPrompt(env.context(), env.child.id, "Inspect");
  const prompt = await env.nextPrompt();
  prompt.emit({ type: "tool_started", toolCallId: "running", name: "bash", args: "command" });
  assert.equal(env.registry.inspect(run.id).activity.activeTools.length, 1);
  env.registry.restore(env.context(structuredClone(env.entries)));
  const before = structuredClone(env.entries);
  const inspection = env.registry.inspect(run.id);
  assert.equal(inspection.state, "interrupted");
  assert.equal(inspection.activity, undefined);
  assert.match(inspection.unavailableReason, /not retained/);
  prompt.emit({ type: "tool_completed", toolCallId: "running", output: "Late output", isError: false });
  assert.equal(env.registry.inspect(run.id).activity, undefined);
  assert.deepEqual(env.entries, before);
  assert.equal(env.calls.length, 1);
});

test("one child rejects concurrent runs and four starting runs reserve all slots", async (t) => {
  const env = await environment(t, { holdStartup: true });
  const children = [env.child, ...Array.from({ length: 4 }, (_, index) => env.registry.create(env.context(), {
    name: `worker-${index}`, purpose: "Keep related context", mode: "fresh",
  }))];
  const runs = children.slice(0, 4).map((child) => env.registry.startPrompt(env.context(), child.id, "Inspect"));
  assert.throws(() => env.registry.startPrompt(env.context(), env.child.id, "Concurrent"), /active run/);
  assert.throws(() => env.registry.startPrompt(env.context(), children[4].id, "Fifth"), /Concurrent subagent limit/);
  await Promise.all(runs.map((run) => env.registry.cancel(run.id)));
  const following = env.registry.startPrompt(env.context(), children[4].id, "Use the free slot");
  assert.equal(following.state, "starting");
  await env.registry.cancel(following.id);
  env.startup.resolve();
});

test("any and all waits use repeatable run results", async (t) => {
  const env = await environment(t);
  const second = env.registry.create(env.context(), { name: "second", purpose: "Check another scope", mode: "fresh" });
  const a = env.registry.startPrompt(env.context(), env.child.id, "First");
  const b = env.registry.startPrompt(env.context(), second.id, "Second");
  const firstPrompt = await env.nextPrompt();
  const secondPrompt = await env.nextPrompt();
  const any = env.registry.wait([a.id, b.id], "any");
  let allDone = false;
  const all = env.registry.wait([a.id, b.id], "all").then((value) => { allDone = true; return value; });
  secondPrompt.settle("Second result");
  const firstResult = await any;
  assert.equal(firstResult.timedOut, false);
  assert.equal(firstResult.runs.find(({ id }) => id === b.id).state, "completed");
  assert.equal(allDone, false);
  firstPrompt.settle("First result");
  assert.ok((await all).runs.every(({ state }) => state === "completed"));
  assert.deepEqual(await env.registry.wait([a.id, b.id]), await env.registry.wait([a.id, b.id]));
  const copied = env.registry.runFor(a.id);
  copied.result.report.summary = "Do not change the registry";
  assert.notEqual(env.registry.runFor(a.id).result.report.summary, copied.result.report.summary);
});

test("timeout and aborted waits do not cancel or consume a run", async (t) => {
  const env = await environment(t);
  const run = env.registry.startPrompt(env.context(), env.child.id, "Inspect");
  const prompt = await env.nextPrompt();
  const controller = new AbortController();
  const aborted = env.registry.wait([run.id], "all", undefined, controller.signal);
  controller.abort(new Error("Stop this wait"));
  await assert.rejects(aborted, /Stop this wait/);
  const timed = await env.registry.wait([run.id], "all", 1);
  assert.equal(timed.timedOut, true);
  assert.equal(timed.runs[0].state, "running");
  assert.equal(env.calls[0].aborts, 0);
  prompt.settle();
  assert.equal((await env.registry.wait([run.id])).runs[0].state, "completed");
  assert.equal(env.calls[0].aborts, 0);
});

test("send records actual delivery and marks remaining messages undelivered", async (t) => {
  const env = await environment(t);
  const run = env.registry.startPrompt(env.context(), env.child.id, "Inspect");
  const prompt = await env.nextPrompt();
  const delivered = await env.registry.send(run.id, "Check the edge case");
  assert.equal(delivered.status, "queued");
  await flush();
  assert.deepEqual(env.calls[0].steered, ["Check the edge case"]);
  prompt.deliver(delivered.text);
  const pending = await env.registry.send(env.child.id, "Check another edge case");
  prompt.settle();
  const settled = (await env.registry.wait([run.id])).runs[0];
  assert.deepEqual(settled.messages.map(({ status }) => status), ["delivered", "undelivered"]);
  assert.equal(settled.messages[1].id, pending.id);
  assert.deepEqual(env.registry.runsFor(env.child.name), [settled]);
  await assert.rejects(env.registry.send(run.id, "Too late"), /no active run/);
  const next = env.registry.startPrompt(env.context(), env.child.id, "Follow up");
  const nextPrompt = await env.nextPrompt();
  assert.equal(env.calls.length, 2);
  assert.deepEqual(env.calls.at(-1).steered, []);
  nextPrompt.settle();
  assert.deepEqual((await env.registry.wait([next.id])).runs[0].messages, []);
});

test("messages sent during startup are dispatched once and delivery is tracked", async (t) => {
  const env = await environment(t, { holdStartup: true });
  const run = env.registry.startPrompt(env.context(), env.child.id, "Inspect");
  const queued = await env.registry.send(run.id, "Use this evidence");
  assert.equal(queued.status, "queued");
  env.startup.resolve();
  const prompt = await env.nextPrompt();
  await flush();
  assert.deepEqual(env.calls[0].steered, [queued.text]);
  prompt.deliver(queued.text);
  prompt.settle();
  assert.equal((await env.registry.wait([run.id])).runs[0].messages[0].status, "delivered");
});

test("cancel before startup or during a run keeps child context for follow-up", async (t) => {
  const env = await environment(t);
  const neverStarted = env.registry.startPrompt(env.context(), env.child.id, "Do not dispatch");
  const cancel = env.registry.cancel(neverStarted.id);
  assert.equal((await cancel).state, "cancelled");
  assert.equal(env.calls.length, 0);
  const running = env.registry.startPrompt(env.context(), env.child.id, "Inspect");
  const firstPrompt = await env.nextPrompt();
  await env.registry.send(running.id, "Queued evidence");
  const cancelled = await env.registry.cancel(running.id);
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.result, undefined);
  assert.equal(cancelled.messages[0].status, "undelivered");
  firstPrompt.settle("Late result");
  assert.equal(env.registry.runFor(running.id).state, "cancelled");
  const followup = env.registry.startPrompt(env.context(), env.child.id, "Continue with the same context");
  const secondPrompt = await env.nextPrompt();
  assert.ok(env.calls[1].options.args.includes("--session"));
  secondPrompt.settle();
  assert.equal((await env.registry.wait([followup.id])).runs[0].state, "completed");
  assert.equal(env.registry.runsFor(env.child.id).length, 3);
});

test("reload restores reports and messages without dispatch and fences stale callbacks", async (t) => {
  const env = await environment(t);
  const first = env.registry.startPrompt(env.context(), env.child.id, "First");
  const firstPrompt = await env.nextPrompt();
  const sent = await env.registry.send(first.id, "Delivered evidence");
  await flush();
  firstPrompt.deliver(sent.text);
  firstPrompt.settle("First result");
  await env.registry.wait([first.id]);
  const firstBranch = structuredClone(env.entries);
  const second = env.registry.startPrompt(env.context(), env.child.id, "Second");
  const secondPrompt = await env.nextPrompt();
  await env.registry.send(second.id, "Undelivered evidence");
  const activeBranch = structuredClone(env.entries);
  env.registry.restore(env.context(activeBranch));
  assert.equal(env.registry.runFor(first.id).result.text, "First result");
  assert.equal(env.registry.runFor(first.id).messages[0].status, "delivered");
  assert.equal(env.registry.runFor(second.id).state, "interrupted");
  assert.equal(env.registry.runFor(second.id).messages[0].status, "undelivered");
  assert.equal(env.calls.length, 1);
  const before = structuredClone(env.entries);
  secondPrompt.deliver("Undelivered evidence");
  secondPrompt.settle("Future result");
  await flush();
  assert.deepEqual(env.entries, before);
  env.registry.restore(env.context(firstBranch));
  assert.equal(env.registry.runFor(first.id).result.text, "First result");
  assert.throws(() => env.registry.runFor(second.id), /Unknown subagent run/);
  assert.equal(env.calls.length, 1);
  env.registry.restore(env.context(activeBranch));
  assert.equal(env.registry.runFor(second.id).state, "interrupted");
});

test("a report is required for success, but prompt still returns response text", async (t) => {
  const env = await environment(t);
  const result = env.registry.prompt(env.context(), env.child.id, "Inspect");
  const prompt = await env.nextPrompt();
  prompt.settle("Text without a report", null);
  const completion = await result;
  assert.equal(completion.text, "Text without a report");
  assert.equal(env.registry.runFor(completion.runId).state, "failed");
  assert.match(env.registry.runFor(completion.runId).error, /valid completion report/);
});

test("a crash or result persistence failure cannot leave a completed run", async (t) => {
  const env = await environment(t);
  const failed = env.registry.startPrompt(env.context(), env.child.id, "Inspect");
  const prompt = await env.nextPrompt();
  prompt.crash();
  assert.equal((await env.registry.wait([failed.id])).runs[0].state, "failed");
  const run = env.registry.startPrompt(env.context(), env.child.id, "Retry");
  const retry = await env.nextPrompt();
  await flush();
  env.failPersistence();
  retry.settle("Do not claim durable success");
  const settled = (await env.registry.wait([run.id])).runs[0];
  assert.equal(settled.state, "failed");
  assert.match(settled.error, /persist/);
  assert.equal(settled.result, undefined);
  env.allowPersistence();
  env.registry.restore(env.context(structuredClone(env.entries)));
  assert.equal(env.registry.runFor(run.id).state, "interrupted");
});

test("cancel during startup prevents late dispatch and permits a new run", async (t) => {
  const env = await environment(t, { holdStartup: true });
  const run = env.registry.startPrompt(env.context(), env.child.id, "Wait for startup");
  await flush();
  assert.equal(env.calls[0].starts, 1);
  const message = await env.registry.send(run.id, "Do not carry this message forward");
  const cancelled = await env.registry.cancel(run.id);
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.messages[0].id, message.id);
  assert.equal(cancelled.messages[0].status, "undelivered");
  env.startup.resolve();
  await flush();
  assert.equal(env.registry.runFor(run.id).state, "cancelled");
  const next = env.registry.startPrompt(env.context(), env.child.id, "Start new work");
  const prompt = await env.nextPrompt();
  assert.equal(env.calls.length, 2);
  assert.deepEqual(env.calls[1].steered, []);
  prompt.settle();
  assert.equal((await env.registry.wait([next.id])).runs[0].state, "completed");
});

test("cancel fences a dispatch acknowledgement that arrives after stop", async (t) => {
  const env = await environment(t, { holdDispatch: true });
  const run = env.registry.startPrompt(env.context(), env.child.id, "Wait for acceptance");
  const prompt = await env.nextPrompt();
  assert.equal((await env.registry.cancel(run.id)).state, "cancelled");
  const before = structuredClone(env.entries);
  env.acceptance.resolve();
  prompt.settle("Late report");
  await flush();
  assert.deepEqual(env.entries, before);
  assert.equal(env.registry.runFor(run.id).result, undefined);
  const next = env.registry.startPrompt(env.context(), env.child.id, "Follow up");
  (await env.nextPrompt()).settle();
  assert.equal((await env.registry.wait([next.id])).runs[0].state, "completed");
});

test("an earlier branch cannot read a later report or message delivery", async (t) => {
  const env = await environment(t);
  const run = env.registry.startPrompt(env.context(), env.child.id, "Inspect");
  const prompt = await env.nextPrompt();
  const message = await env.registry.send(run.id, "Evidence on this branch");
  await flush();
  const earlierBranch = structuredClone(env.entries);
  prompt.deliver(message.text);
  prompt.settle("Future branch result");
  await env.registry.wait([run.id]);
  const laterBranch = structuredClone(env.entries);
  env.registry.restore(env.context(earlierBranch));
  const earlier = env.registry.runFor(run.id);
  assert.equal(earlier.state, "interrupted");
  assert.equal(earlier.result, undefined);
  assert.equal(earlier.messages[0].status, "undelivered");
  env.registry.restore(env.context(laterBranch));
  const later = env.registry.runFor(run.id);
  assert.equal(later.state, "completed");
  assert.equal(later.result.report.summary, "Future branch result");
  assert.equal(later.messages[0].status, "delivered");
  assert.equal(env.calls.length, 1);
});

test("report outcomes remain distinct and interruption overrides an earlier report", async (t) => {
  const env = await environment(t);
  await env.registry.setLifetime(env.child.id, "one-shot");
  const blocked = env.registry.startPrompt(env.context(), env.child.id, "Check requirements");
  (await env.nextPrompt()).settle("Need input", { ...report("Need input"), outcome: "blocked" });
  assert.equal((await env.registry.wait([blocked.id])).runs[0].state, "blocked");
  assert.equal(env.registry.summaryFor(env.child.id).status, "blocked");
  assert.equal(env.registry.summaryFor(env.child.id).lifetime, "task");
  const failed = env.registry.startPrompt(env.context(), env.child.id, "Try the check");
  (await env.nextPrompt()).settle("Check failed", { ...report("Check failed"), outcome: "failed" });
  assert.equal((await env.registry.wait([failed.id])).runs[0].state, "failed");
  const interrupted = env.registry.startPrompt(env.context(), env.child.id, "Check again");
  (await env.nextPrompt()).settle("Do not claim success", report(), true);
  const stopped = (await env.registry.wait([interrupted.id])).runs[0];
  assert.equal(stopped.state, "interrupted");
  assert.equal(stopped.result, undefined);
});

test("wait cannot return completed before queue cleanup and result persistence", async (t) => {
  const env = await environment(t, { holdStop: true });
  const run = env.registry.startPrompt(env.context(), env.child.id, "Inspect");
  const prompt = await env.nextPrompt();
  await flush();
  await env.registry.send(run.id, "Queued evidence");
  prompt.settle("Do not return an early completion");
  await flush();
  const pending = await env.registry.wait([run.id], "all", 0);
  assert.equal(pending.timedOut, true);
  assert.equal(pending.runs[0].state, "running");
  assert.equal(pending.runs[0].result, undefined);
  env.failPersistence();
  env.stopping.resolve();
  const settled = (await env.registry.wait([run.id])).runs[0];
  assert.equal(settled.state, "failed");
  assert.equal(settled.result, undefined);
  env.allowPersistence();
});

test("stop blocks a new prompt before cancellation cleanup completes", async (t) => {
  const env = await environment(t);
  const run = env.registry.startPrompt(env.context(), env.child.id, "Inspect");
  await env.nextPrompt();
  const stop = env.registry.stop(env.child.id);
  assert.throws(() => env.registry.startPrompt(env.context(), env.child.id, "Do not race stop"), /stopping/);
  assert.equal((await stop).status, "stopped");
  assert.equal((await env.registry.wait([run.id])).runs[0].state, "cancelled");
});

test("wait rejects timer overflow without cancelling active work", async (t) => {
  const env = await environment(t);
  const run = env.registry.startPrompt(env.context(), env.child.id, "Inspect");
  const prompt = await env.nextPrompt();
  for (const timeout of [MAX_SUBAGENT_WAIT_TIMEOUT_MS + 1, Number.MAX_SAFE_INTEGER, Infinity, NaN, -1]) {
    await assert.rejects(env.registry.wait([run.id], "all", timeout), /timeout must be between 0 and 2147483647/);
  }
  const abort = new AbortController();
  const maximum = env.registry.wait([run.id], "all", MAX_SUBAGENT_WAIT_TIMEOUT_MS, abort.signal);
  abort.abort(new Error("Stop only this wait"));
  await assert.rejects(maximum, /Stop only this wait/);
  assert.equal(env.calls[0].aborts, 0);
  prompt.settle();
  assert.equal((await env.registry.wait([run.id])).runs[0].state, "completed");
});

test("an idle panel prompt gets a durable human run after a completed parent run", async (t) => {
  const env = await environment(t);
  const previous = env.registry.startPrompt(env.context(), env.child.id, "Parent request");
  (await env.nextPrompt()).settle("Parent report");
  await env.registry.wait([previous.id]);
  const view = env.openPanel();
  const panel = await view.ready;
  await flush();
  panel.setInput("Human request");
  panel.handleInput("\r");
  const runId = env.registry.summaryFor(env.child.id).runId;
  assert.notEqual(runId, previous.id);
  assert.equal(env.registry.runFor(runId).source, "human");
  assert.equal(env.registry.runFor(runId).state, "starting");
  const prompt = await env.nextPrompt();
  const sent = await env.registry.send(env.child.id, "Parent evidence");
  await flush();
  prompt.deliver(sent.text);
  prompt.settle("Panel result", { outcome: "completed", summary: "Panel summary", result: "Panel report result" });
  const run = (await env.registry.wait([runId])).runs[0];
  assert.equal(run.state, "completed");
  assert.equal(run.messages[0].status, "delivered");
  assert.equal(env.registry.runFor(previous.id).result.text, "Parent report");
  const controller = env.registry.resolve(env.child.id).controller;
  assert.deepEqual(controller.state.items.filter(({ kind }) => kind === "user").map(({ source }) => source), ["parent", "human", "parent"]);
  panel.handleInput("app.message.copy");
  assert.equal((await view.result).text, "Panel report result");
  const branch = structuredClone(env.entries);
  env.registry.restore(env.context(branch));
  assert.equal(env.registry.runFor(runId).source, "human");
  assert.equal(env.registry.runFor(runId).result.report.result, "Panel report result");
  assert.equal(env.registry.summaryFor(env.child.id).runId, runId);
});

test("a routed panel initial prompt has identity before startup and does not require parent context", async (t) => {
  const env = await environment(t, { holdStartup: true });
  const child = env.registry.create(env.context(), {
    name: "requires-context", purpose: "Inspect the human scope", mode: "fresh", persona: {
      name: "reviewer", description: "Inspect scope", systemPrompt: "Inspect only this scope.",
      contextRequirements: "Provide the parent objective.", extensions: [], skills: [], filePath: "/personas/reviewer.md",
    },
  });
  const view = env.openPanel({ initialPrompt: "Human scope", target: child.id });
  await view.ready;
  await flush();
  const runId = env.registry.summaryFor(child.id).runId;
  assert.ok(runId);
  assert.equal(env.registry.runFor(runId).source, "human");
  assert.equal(env.registry.runFor(runId).state, "starting");
  assert.equal(env.calls[0].starts, 1);
  assert.equal(env.calls[0].runsAtStart.find(({ id }) => id === runId).source, "human");
  env.startup.resolve();
  (await env.nextPrompt()).settle("Human report");
  await env.registry.wait([runId]);
  const stored = env.registry.resolve(child.id).stored;
  const attributions = JSON.parse(await readFile(stored.promptAttributionsRef, "utf8"));
  assert.equal(attributions.entries[0].source, "human");
  assert.throws(() => env.registry.startPrompt(env.context(), child.id, "Parent request"), /requires context/);
});

test("panel startup can be shared with a new parent run", async (t) => {
  const env = await environment(t, { holdStartup: true });
  const view = env.openPanel();
  await view.ready;
  await flush();
  assert.equal(env.calls[0].starts, 1);
  const run = env.registry.startPrompt(env.context(), env.child.id, "Parent request during startup");
  await flush();
  assert.equal(env.calls.length, 1);
  env.startup.resolve();
  (await env.nextPrompt()).settle();
  assert.equal((await env.registry.wait([run.id])).runs[0].state, "completed");
  assert.equal(env.calls[0].starts, 1);
});

test("panel steering and queued follow-ups stay in the active registry run", async (t) => {
  const env = await environment(t, { queuedFollowUp: true });
  const view = env.openPanel({ initialPrompt: "First human request" });
  const panel = await view.ready;
  const prompt = await env.nextPrompt();
  await flush();
  const runId = env.registry.summaryFor(env.child.id).runId;
  panel.setInput("Human steering");
  panel.handleInput("\r");
  await flush();
  assert.deepEqual(env.calls[0].steered, ["Human steering"]);
  panel.setInput("Human queued follow-up");
  panel.handleInput("app.message.followUp");
  await flush();
  assert.deepEqual(env.calls[0].followed, ["Human queued follow-up"]);
  prompt.continueWith("Human queued follow-up");
  assert.equal(env.registry.runFor(runId).state, "running");
  assert.equal(env.registry.runsFor(env.child.id).length, 1);
  prompt.settle("Final follow-up report");
  const run = (await env.registry.wait([runId])).runs[0];
  assert.equal(run.state, "completed");
  assert.equal(run.result.report.summary, "Final follow-up report");
  panel.handleInput("app.message.copy");
  assert.equal((await view.result).text, "Final follow-up report");
});

test("cancel targets panel work, including a queued follow-up, not an earlier completed run", async (t) => {
  const env = await environment(t, { queuedFollowUp: true });
  const previous = env.registry.startPrompt(env.context(), env.child.id, "Earlier parent work");
  (await env.nextPrompt()).settle();
  await env.registry.wait([previous.id]);
  const view = env.openPanel({ initialPrompt: "New human work" });
  const panel = await view.ready;
  const prompt = await env.nextPrompt();
  await flush();
  panel.setInput("Queued human work");
  panel.handleInput("app.message.followUp");
  await flush();
  const activeId = env.registry.summaryFor(env.child.id).runId;
  const cancelled = await env.registry.cancel(env.child.id);
  assert.equal(cancelled.id, activeId);
  assert.notEqual(cancelled.id, previous.id);
  assert.equal(cancelled.state, "cancelled");
  assert.equal(env.registry.runFor(previous.id).state, "completed");
  prompt.settle("Late human result");
  await flush();
  assert.equal(env.registry.runFor(activeId).state, "cancelled");
});

test("reload restores active panel metadata and rejects stale panel callbacks", async (t) => {
  const env = await environment(t);
  const view = env.openPanel({ initialPrompt: "Human scope" });
  const panel = await view.ready;
  const prompt = await env.nextPrompt();
  const id = env.registry.summaryFor(env.child.id).runId;
  const message = await env.registry.send(env.child.id, "Parent evidence");
  await flush();
  const branch = structuredClone(env.entries);
  env.registry.restore(env.context(branch));
  const restored = env.registry.runFor(id);
  assert.equal(restored.state, "interrupted");
  assert.equal(restored.source, "human");
  assert.equal(restored.messages[0].id, message.id);
  assert.equal(restored.messages[0].status, "undelivered");
  const before = structuredClone(env.entries);
  panel.input.onSubmit("Stale human prompt");
  prompt.settle("Late report");
  await flush();
  assert.equal(panel.getInput(), "Stale human prompt");
  panel.setInput("");
  panel.handleInput("app.exit");
  await view.result;
  assert.deepEqual(env.entries, before);
  assert.equal(env.registry.runsFor(env.child.id).length, 1);
});

test("a restored panel uses the durable latest run even when session history lacks its boundary", async (t) => {
  for (const outcome of ["completed", "cancelled", "failed", "interrupted"]) {
    await t.test(outcome, async (t) => {
      const env = await environment(t, { history: [
        { role: "user", text: "Older request" },
        { role: "report", report: { outcome: "completed", summary: "Older summary", result: "Older saved completion" } },
      ] });
      const first = env.registry.startPrompt(env.context(), env.child.id, "Complete the current request");
      (await env.nextPrompt()).settle("Latest completed report");
      await env.registry.wait([first.id]);
      if (outcome !== "completed") {
        const next = env.registry.startPrompt(env.context(), env.child.id, "A later request");
        if (outcome === "cancelled") await env.registry.cancel(next.id);
        else if (outcome === "failed") {
          (await env.nextPrompt()).settle("No valid report", null);
          await env.registry.wait([next.id]);
        }
      }
      env.registry.restore(env.context(structuredClone(env.entries)));
      const view = env.openPanel();
      await view.ready;
      await flush();
      const controller = env.registry.resolve(env.child.id).controller;
      assert.equal(controller.state.connected, true);
      assert.equal(controller.returnText(), outcome === "completed" ? "Latest completed report" : undefined);
    });
  }
});

test("a panel cannot return the previous result between run allocation and deferred dispatch", async (t) => {
  const env = await environment(t);
  const previous = env.registry.startPrompt(env.context(), env.child.id, "Earlier request");
  (await env.nextPrompt()).settle("Earlier result");
  await env.registry.wait([previous.id]);
  const view = env.openPanel();
  const panel = await view.ready;
  await flush();
  let returned = false;
  void view.result.then(() => { returned = true; });
  panel.setInput("Next human request");
  panel.handleInput("\r");
  const runId = env.registry.summaryFor(env.child.id).runId;
  assert.equal(env.registry.runFor(runId).state, "starting");
  const controller = env.registry.resolve(env.child.id).controller;
  assert.equal(controller.returnText(), undefined);
  panel.handleInput("app.message.copy");
  await Promise.resolve();
  assert.equal(returned, false);
  (await env.nextPrompt()).settle("New completed result");
  await env.registry.wait([runId]);
  panel.handleInput("app.message.copy");
  assert.equal((await view.result).text, "New completed result");
});

test("live panels cannot return failed durable outcomes as completed work", async (t) => {
  for (const persistenceFailure of [false, true]) {
    await t.test(persistenceFailure ? "result persistence failed" : "completion report missing", async (t) => {
      const env = await environment(t);
      const view = env.openPanel({ initialPrompt: "Check the requested scope" });
      const panel = await view.ready;
      const prompt = await env.nextPrompt();
      await flush();
      const runId = env.registry.summaryFor(env.child.id).runId;
      if (persistenceFailure) env.failPersistence();
      prompt.settle("Text is not proof of a completed run", persistenceFailure ? report() : null);
      assert.equal((await env.registry.wait([runId])).runs[0].state, "failed");
      const controller = env.registry.resolve(env.child.id).controller;
      assert.equal(controller.returnText(), undefined);
      let returned = false;
      void view.result.then(() => { returned = true; });
      panel.handleInput("app.message.copy");
      await Promise.resolve();
      assert.equal(returned, false);
      env.allowPersistence();
      panel.setInput("Recover the task");
      panel.handleInput("\r");
      const recovery = env.registry.summaryFor(env.child.id).runId;
      (await env.nextPrompt()).settle("Recovery completed");
      await env.registry.wait([recovery]);
      panel.handleInput("app.message.copy");
      assert.equal((await view.result).text, "Recovery completed");
    });
  }
});
