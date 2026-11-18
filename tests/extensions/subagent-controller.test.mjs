import test from "node:test";
import assert from "node:assert/strict";

const {
  MAX_SUBAGENT_TRANSCRIPT_ITEM_CHARS,
  MAX_SUBAGENT_TRANSCRIPT_TOTAL_CHARS,
  SubagentSessionController,
  promptFingerprint,
} = await import("../../extensions/subagents/controller.ts");
const {
  AUTHORITATIVE_COMPLETION_TRUNCATION_NOTICE,
  MAX_AUTHORITATIVE_COMPLETION_BYTES,
} = await import("../../extensions/subagents/backend.ts");

const FULL_CAPABILITIES = {
  extensionUi: true, steering: true, queuedFollowUp: true, settledFollowUp: false,
  modelControls: true, thinkingControls: true, sessionHistory: true, sessionFile: true,
  usage: true, toolOutput: true,
};

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("Timed out waiting for the fake backend");
}

function makeControllerHarness({
  capabilities = {}, history = [], models = [], promptRuns = [], promptAttributions = [], scopedModels = [],
  settleSynchronouslyOnPrompt = false, promptAcceptance, getRunCompletion, clearQueueResult, clearQueueError,
  abortFailure, startPromise, onStart, parentUi = {}, select = async () => undefined,
  onPromptAccepted, onPromptDelivered, onActivityEvent, runSlot,
} = {}) {
  const calls = { prompt: [], steer: [], followUp: [], history: 0, stats: 0, models: 0, setModel: 0,
    setThinking: 0, cycleModel: 0, cycleThinking: 0, extensionResponses: 0 };
  let callbacks;
  let streaming = false;
  let promptIndex = 0;
  let startCalls = 0;
  let currentRun;
  const nextRun = () => promptRuns[promptIndex++] ?? { id: `fake-run-${promptIndex}`, runtime: "pi" };
  const emit = (event) => callbacks.onEvent(event);
  const startRun = (run = nextRun()) => {
    currentRun = run;
    streaming = true;
    emit({ type: "run_started", run });
    return run;
  };
  const controller = new SubagentSessionController({ ui: { select, ...parentUi } }, {
    args: [], cwd: "/tmp", mode: "fresh", initialPrompt: "", scopedModels, promptAttributions,
    onPromptAccepted, onPromptDelivered, onActivityEvent, runSlot,
  }, (options) => {
    callbacks = options;
    return {
      runtime: "pi", displayName: "Pi", capabilities: { ...FULL_CAPABILITIES, ...capabilities },
      async start() { startCalls++; onStart?.(); if (startPromise) await startPromise; },
      async stop() { streaming = false; }, getDiagnostics() { return ""; },
      async prompt(text, signal) {
        calls.prompt.push(text);
        const run = nextRun();
        if (promptAcceptance) return await promptAcceptance(text, signal, run, startRun);
        startRun(run);
        if (settleSynchronouslyOnPrompt) {
          emit({ type: "message_completed", run, message: { role: "assistant", text: `Result for ${text}`, thinking: "", stopReason: "stop" } });
          streaming = false;
          emit({ type: "run_settled", run });
        }
        return { run };
      },
      async steer(text) { calls.steer.push(text); },
      async followUp(text) { calls.followUp.push(text); return { run: currentRun }; },
      ...(clearQueueResult === undefined && clearQueueError === undefined ? {} : {
        async clearQueue() {
          calls.clearQueue = (calls.clearQueue ?? 0) + 1;
          if (clearQueueError) throw clearQueueError;
          return clearQueueResult;
        },
      }),
      async abort() {
        calls.abort = (calls.abort ?? 0) + 1;
        const failure = typeof abortFailure === "function" ? abortFailure() : abortFailure;
        if (failure) throw failure;
        streaming = false;
      },
      ...(getRunCompletion ? { getRunCompletion } : {}),
      async getState() {
        return { connection: { id: "fake-connection", runtime: "pi" },
          ...(streaming && currentRun ? { run: currentRun } : {}),
          thinkingLevel: "low", isStreaming: streaming, isCompacting: false };
      },
      async getHistory() { calls.history++; return history; },
      async getSessionStats() { calls.stats++; return {}; },
      async getAvailableModels() { calls.models++; return models; },
      async setModel(provider, id) { calls.setModel++; return { provider, id }; },
      async cycleModel() { calls.cycleModel++; return null; },
      async setThinkingLevel() { calls.setThinking++; },
      async cycleThinkingLevel() { calls.cycleThinking++; return null; },
      respondToExtensionUI() { calls.extensionResponses++; },
    };
  });
  return {
    controller, calls, emit, startRun, startCalls: () => startCalls, currentRun: () => currentRun,
    exit(details = {}) { callbacks.onExit({ code: 1, signal: null, intentional: false, diagnostics: "Child crashed", ...details }); },
    settle(run, aborted = false) { streaming = false; emit({ type: "run_settled", run, ...(aborted ? { aborted: true } : {}) }); },
    complete(run, text, stopReason = "stop") {
      emit({ type: "message_completed", run, message: { role: "assistant", text, thinking: "", stopReason } });
      streaming = false;
      emit({ type: "run_settled", run });
    },
  };
}

const report = (result = "Exact requested output") => ({
  outcome: "completed", summary: "Task complete", result, changed_files: [], validation: [], risks: [], artifacts: [],
});

test("activity observation accepts only live events for the current run and never hydrates history", async () => {
  const observed = [];
  const harness = makeControllerHarness({
    history: [{ role: "assistant", text: "Inherited history", thinking: "Private history" }],
    onActivityEvent: (event) => observed.push(event),
  });
  await harness.controller.start();
  assert.deepEqual(observed, []);
  const pending = harness.controller.promptAndWait("Current request");
  await waitFor(() => harness.calls.prompt.length === 1);
  const run = harness.currentRun();
  const stale = { id: "stale-run", runtime: "pi" };
  harness.emit({ type: "tool_started", run: stale, toolCallId: "old", name: "read", args: "old.ts" });
  harness.emit({ type: "run_started", run: stale });
  harness.emit({ type: "tool_started", run, toolCallId: "current", name: "read", args: "current.ts" });
  harness.emit({ type: "ui_prompt_start", kind: "input" });
  assert.deepEqual(observed.map(({ type }) => type), ["run_started", "tool_started", "ui_prompt_start"]);
  harness.complete(run, "Current result");
  await pending;
  const count = observed.length;
  harness.emit({ type: "tool_completed", run, toolCallId: "current", output: "Too late", isError: false });
  assert.equal(observed.length, count);
  await harness.controller.stop();
  harness.emit({ type: "run_started", run: stale });
  assert.equal(observed.length, count);
});

test("an activity observer failure cannot block run settlement", async () => {
  const harness = makeControllerHarness({ onActivityEvent() { throw new Error("Capture failed"); } });
  const pending = harness.controller.promptAndWait("Current request");
  await waitFor(() => harness.calls.prompt.length === 1);
  harness.complete(harness.currentRun(), "Completed response");
  assert.equal((await pending).text, "Completed response");
  assert.equal(harness.controller.state.busy, false);
  assert.ok(harness.controller.state.items.some((item) => item.kind === "status" && /Capture failed/.test(item.text)));
  await harness.controller.stop();
});

test("promptAndWait preserves an explicit human source and defaults to parent", async () => {
  const accepted = [];
  const harness = makeControllerHarness({ settleSynchronouslyOnPrompt: true, onPromptAccepted: (value) => accepted.push(value) });
  await harness.controller.promptAndWait("Human request", undefined, undefined, "human");
  await harness.controller.promptAndWait("Parent request");
  assert.deepEqual(harness.controller.state.items.filter((item) => item.kind === "user").map((item) => item.source), ["human", "parent"]);
  assert.deepEqual(accepted.map((item) => item.source), ["human", "parent"]);
  await harness.controller.stop();
});

test("cancelled startup cannot restore an older report as the return candidate", async () => {
  let releaseStart;
  const harness = makeControllerHarness({ history: [{ role: "report", report: report("Older saved result") }],
    startPromise: new Promise((resolve) => { releaseStart = resolve; }) });
  const abort = new AbortController();
  const pending = harness.controller.promptAndWait("Cancelled new request", abort.signal);
  await waitFor(() => harness.startCalls() === 1);
  abort.abort(new Error("Cancel startup"));
  await assert.rejects(pending, /Cancel startup/);
  releaseStart();
  await harness.controller.start();
  assert.equal(harness.controller.returnText(), undefined);
  assert.equal(harness.controller.state.items.at(-1).text, "Older saved result", "history stays visible without being returned as the cancelled request");
  await harness.controller.stop();
});

test("controller restores report-only history and preserves the exact requested result", async () => {
  const finalReport = report("  {\"exact\":true}\n");
  const harness = makeControllerHarness({ history: [
    { role: "user", text: "Previous request" },
    { role: "assistant", text: "Old success", thinking: "", stopReason: "stop" },
    { role: "user", text: "Return exact JSON" },
    { role: "assistant", text: "", thinking: "", stopReason: "toolUse" },
    { role: "report", report: finalReport },
  ] });
  await harness.controller.start();
  assert.equal(harness.controller.returnText(), finalReport.result);
  assert.equal(harness.controller.state.items.at(-1).text, finalReport.result);
  await harness.controller.stop();
});

test("history cannot return an older success after a new request, response, or unsuccessful report", async () => {
  const success = { role: "report", report: report("Earlier report") };
  for (const suffix of [
    [{ role: "user", text: "New request" }],
    [{ role: "assistant", text: "", thinking: "", stopReason: "toolUse" }],
    [{ role: "assistant", text: "", thinking: "", stopReason: "stop" }],
    [{ role: "assistant", text: "Failed response", thinking: "", stopReason: "error" }],
    [{ role: "assistant", text: "Partial response", thinking: "", stopReason: "aborted" }],
    [{ role: "report", report: { ...report(), outcome: "failed" } }],
    [{ role: "report", report: { ...report(), outcome: "blocked" } }],
    [{ role: "report", errorMessage: "Invalid saved report" }],
    [{ role: "report", errorMessage: "Invalid saved report" }, { role: "assistant", text: "Not a valid report", thinking: "", stopReason: "stop" }],
  ]) {
    const harness = makeControllerHarness({ history: [{ role: "user", text: "Earlier request" }, success, ...suffix] });
    await harness.controller.start();
    assert.equal(harness.controller.state.lastCompletedAssistantText, undefined, JSON.stringify(suffix));
    assert.equal(harness.controller.returnText(), undefined);
    await harness.controller.stop();
  }
});

test("a later assistant cannot replace exact report text or revive a failed report", async () => {
  for (const outcome of ["completed", "failed", "blocked"]) {
    const finalReport = { ...report("Exact saved result\n"), outcome };
    const harness = makeControllerHarness({ history: [
      { role: "user", text: "Request" }, { role: "report", report: finalReport },
      { role: "assistant", text: "Different assistant text", thinking: "", stopReason: "stop" },
    ] });
    await harness.controller.start();
    assert.equal(harness.controller.returnText(), outcome === "completed" ? finalReport.result : undefined);
    await harness.controller.stop();
  }
});

test("failed and blocked live reports remain structured results but are not completed panel returns", async () => {
  for (const outcome of ["failed", "blocked"]) {
    const finalReport = { ...report("Failure details"), outcome };
    const harness = makeControllerHarness({ history: [
      { role: "assistant", text: "Old completed work", thinking: "", stopReason: "stop" },
    ], getRunCompletion: async () => ({ text: "ignored", report: finalReport, responseProduced: true, stopReason: "toolUse" }) });
    await harness.controller.start();
    assert.equal(harness.controller.returnText(), "Old completed work");
    const pending = harness.controller.promptAndWait("New request");
    await waitFor(() => harness.calls.prompt.length === 1);
    assert.equal(harness.controller.state.lastCompletedAssistantText, undefined);
    harness.settle(harness.currentRun());
    assert.equal((await pending).report.outcome, outcome, "the registry still needs the failure report");
    assert.equal(harness.controller.returnText(), undefined);
    assert.equal(harness.controller.latestSettledAssistantText, undefined);
    await harness.controller.stop();
  }
});

test("a live run without a response does not reuse an older report", async () => {
  const harness = makeControllerHarness({ history: [{ role: "report", report: report("Old completed work") }] });
  await harness.controller.start();
  const pending = harness.controller.promptAndWait("New request");
  await waitFor(() => harness.calls.prompt.length === 1);
  assert.equal(harness.controller.state.lastCompletedAssistantText, undefined);
  harness.settle(harness.currentRun());
  assert.equal((await pending).responseProduced, false);
  assert.equal(harness.controller.returnText(), undefined);
  await harness.controller.stop();
});

test("controller retains Pi steering, follow-up, text, and zero usage", async () => {
  const harness = makeControllerHarness();
  const result = harness.controller.promptAndWait("Inspect the boundary");
  await waitFor(() => harness.calls.prompt.length === 1);
  assert.equal(await harness.controller.submit("Focus on events"), true);
  assert.equal(await harness.controller.submit("Then summarize", "followUp"), true);
  assert.deepEqual(harness.calls.steer, ["Focus on events"]);
  assert.deepEqual(harness.calls.followUp, ["Then summarize"]);
  harness.complete(harness.currentRun(), "The boundary is preserved.");
  const completion = await result;
  assert.equal(completion.text, "The boundary is preserved.");
  assert.equal(completion.report, undefined, "legacy free text remains available to panels");
  assert.deepEqual(completion.usage, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
  assert.equal(harness.controller.state.usage.turns, 0);
  assert.equal(harness.controller.returnText(), completion.text);
  await harness.controller.stop();
});

test("controller rejects concurrent parent runs instead of queueing them", async () => {
  const harness = makeControllerHarness();
  const first = harness.controller.promptAndWait("First");
  await waitFor(() => harness.calls.prompt.length === 1);
  const dispatch = { dispatched: false };
  await assert.rejects(harness.controller.promptAndWait("Second", undefined, dispatch), /already has an active run/);
  assert.deepEqual(dispatch, { dispatched: false });
  assert.deepEqual(harness.calls.followUp, []);
  harness.complete(harness.currentRun(), "First response");
  await first;
  await harness.controller.stop();
});

test("parent dispatch tracking excludes pre-aborted and startup requests", async () => {
  const harness = makeControllerHarness();
  const preAborted = new AbortController();
  preAborted.abort(new Error("cancel before dispatch"));
  const dispatch = { dispatched: false };
  await assert.rejects(harness.controller.promptAndWait("Skip", preAborted.signal, dispatch), /cancel before dispatch/);
  assert.deepEqual(dispatch, { dispatched: false });
  assert.deepEqual(harness.calls.prompt, []);
  await harness.controller.stop();
});

test("startup cancellation returns before readiness and retry shares startup", async () => {
  let releaseStart;
  const startPromise = new Promise((resolve) => { releaseStart = resolve; });
  const harness = makeControllerHarness({ startPromise, settleSynchronouslyOnPrompt: true });
  const parent = new AbortController();
  const dispatch = { dispatched: false };
  const pending = harness.controller.promptAndWait("Cancel", parent.signal, dispatch);
  await waitFor(() => harness.startCalls() === 1);
  parent.abort(new Error("cancel startup wait"));
  await assert.rejects(pending, /cancel startup wait/);
  assert.equal(dispatch.dispatched, false);
  const retry = harness.controller.promptAndWait("Retry");
  releaseStart();
  assert.equal((await retry).text, "Result for Retry");
  assert.equal(harness.startCalls(), 1);
  assert.deepEqual(harness.calls.prompt, ["Retry"]);
  await harness.controller.stop();
});

test("interrupt cancels a parent startup wait without stopping shared startup", async () => {
  let releaseStart;
  const harness = makeControllerHarness({ startPromise: new Promise((resolve) => { releaseStart = resolve; }), settleSynchronouslyOnPrompt: true });
  const pending = harness.controller.promptAndWait("Cancel startup");
  await waitFor(() => harness.startCalls() === 1);
  await harness.controller.interrupt();
  await assert.rejects(pending, /aborted/);
  assert.deepEqual(harness.calls.prompt, []);
  const retry = harness.controller.promptAndWait("Retry");
  releaseStart();
  assert.equal((await retry).text, "Result for Retry");
  await harness.controller.stop();
});

test("synchronous startup abort handles a later startup rejection", async () => {
  const parent = new AbortController();
  const harness = makeControllerHarness({ onStart() {
    parent.abort(new Error("cancel synchronously"));
    throw new Error("startup failed after cancellation");
  } });
  await assert.rejects(harness.controller.promptAndWait("Skip", parent.signal), /cancel synchronously/);
  await new Promise(setImmediate);
  assert.deepEqual(harness.calls.prompt, []);
  await harness.controller.stop();
});

test("cancellation during acceptance records only the dispatched run", async () => {
  const harness = makeControllerHarness({ promptAcceptance(_text, signal, run, startRun) {
    startRun(run);
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  } });
  const parent = new AbortController();
  const dispatch = { dispatched: false };
  const pending = harness.controller.promptAndWait("Dispatch", parent.signal, dispatch);
  await waitFor(() => dispatch.run);
  parent.abort(new Error("cancel dispatched request"));
  await assert.rejects(pending, /cancel dispatched request/);
  assert.equal(dispatch.dispatched, true);
  assert.equal(dispatch.run.id, "fake-run-1");
  assert.equal(harness.controller.state.busy, true);
  assert.equal(await harness.controller.submit("Late steer", "steer"), false);
  harness.settle(dispatch.run, true);
  await waitFor(() => !harness.controller.state.busy);
  await harness.controller.stop();
});

test("cancelled acceptance without a run clears the command and permits retry", async () => {
  let attempts = 0;
  const harness = makeControllerHarness({ promptAcceptance(_text, signal) {
    if (++attempts > 1) return { handledWithoutRun: true };
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  } });
  const parent = new AbortController();
  const pending = harness.controller.promptAndWait("Wait", parent.signal);
  await waitFor(() => harness.calls.prompt.length === 1);
  parent.abort(new Error("cancel acceptance"));
  await assert.rejects(pending, /cancel acceptance/);
  await new Promise(setImmediate);
  assert.equal(harness.controller.state.busy, false);
  assert.equal(await harness.controller.submit("Retry"), true);
  await harness.controller.stop();
});

test("controller clears queues before abort and preserves panel drafts", async () => {
  const harness = makeControllerHarness({ clearQueueResult: { steering: ["Change direction"], followUp: ["Then summarize"] } });
  await harness.controller.start();
  harness.startRun();
  const restored = [];
  harness.controller.attach({ ui: {} }, () => {}, (text) => restored.push(text), () => "Unsent draft");
  await harness.controller.interrupt();
  assert.deepEqual(restored, ["Change direction\n\nThen summarize\n\nUnsent draft"]);
  assert.equal(harness.calls.clearQueue, 1);
  assert.equal(harness.calls.abort, 1);
  await harness.controller.stop();
});

test("controller preserves parent drafts when no panel is attached", async () => {
  const restored = [];
  const harness = makeControllerHarness({ clearQueueResult: { steering: ["Queued"], followUp: [] }, parentUi: {
    getEditorText() { return "Parent draft"; }, setEditorText(text) { restored.push(text); },
  } });
  await harness.controller.start();
  harness.startRun();
  await harness.controller.interrupt();
  assert.deepEqual(restored, ["Queued\n\nParent draft"]);
  await harness.controller.stop();
});

test("controller aborts when clear_queue is unavailable", async () => {
  const harness = makeControllerHarness({ clearQueueError: new Error("Timed out waiting for clear_queue") });
  await harness.controller.start();
  harness.startRun();
  await harness.controller.interrupt();
  assert.equal(harness.calls.abort, 1);
  await harness.controller.stop();
});

test("interrupt blocks all submissions until settlement and can retry a failed abort", async () => {
  let releaseClearQueue;
  let failAbort = true;
  const harness = makeControllerHarness({ clearQueueResult: new Promise((resolve) => { releaseClearQueue = resolve; }),
    abortFailure: () => failAbort ? new Error("Abort request failed") : undefined });
  await harness.controller.start();
  const run = harness.startRun();
  const first = harness.controller.interrupt();
  const second = harness.controller.interrupt();
  for (const mode of ["prompt", "steer", "followUp"]) assert.equal(await harness.controller.submit("Blocked", mode), false);
  releaseClearQueue({ steering: [], followUp: [] });
  await Promise.all([first, second]);
  assert.equal(harness.calls.clearQueue, 1);
  failAbort = false;
  await harness.controller.interrupt();
  assert.equal(harness.calls.abort, 2);
  assert.equal(await harness.controller.submit("Still blocked", "steer"), false);
  harness.settle(run, true);
  await waitFor(() => !harness.controller.state.busy);
  assert.equal(await harness.controller.submit("Next", "prompt"), true);
  await harness.controller.stop();
});

test("delivery callbacks require actual user-message events, not queue acceptance", async () => {
  const delivered = [];
  const accepted = [];
  const harness = makeControllerHarness({ onPromptDelivered: (value) => delivered.push(value), onPromptAccepted: (value) => accepted.push(value) });
  await harness.controller.start();
  const run = harness.startRun();
  assert.equal(await harness.controller.submit("Steer me", "steer", "parent"), true);
  assert.equal(accepted.length, 1);
  assert.deepEqual(delivered, []);
  harness.emit({ type: "queue_changed", run, steering: 0, followUp: 0 });
  assert.deepEqual(delivered, []);
  const full = promptFingerprint("Full untruncated delivery");
  harness.emit({ type: "message_started", run, message: { role: "user", text: "bounded", fullTextFingerprint: full, truncated: true } });
  assert.deepEqual(delivered, [full]);
  harness.emit({ type: "message_started", run: { id: "stale", runtime: "pi" }, message: { role: "user", text: "Wrong run" } });
  assert.deepEqual(delivered, [full]);
  await harness.controller.stop();
});

test("controller waits for settlement and returns the report result without final assistant text", async () => {
  const finalReport = report("{\"exact\":true}");
  const harness = makeControllerHarness({ getRunCompletion: async () => ({ text: "ignored", report: finalReport, responseProduced: true, stopReason: "toolUse" }) });
  let completed = false;
  const pending = harness.controller.promptAndWait("Return JSON").then((value) => { completed = true; return value; });
  await waitFor(() => harness.calls.prompt.length === 1);
  harness.emit({ type: "tool_completed", run: harness.currentRun(), toolCallId: "report", output: "Final report recorded.", isError: false });
  await new Promise(setImmediate);
  assert.equal(completed, false);
  harness.settle(harness.currentRun());
  const result = await pending;
  assert.deepEqual(result.report, finalReport);
  assert.equal(result.text, finalReport.result);
  assert.equal(harness.controller.returnText(), finalReport.result);
  await harness.controller.stop();
});

test("report summary is the authoritative text when result is absent", async () => {
  const finalReport = report();
  delete finalReport.result;
  const harness = makeControllerHarness({ getRunCompletion: async () => ({ text: "ignored", report: finalReport, responseProduced: false }) });
  const pending = harness.controller.promptAndWait("Summarize");
  await waitFor(() => harness.calls.prompt.length === 1);
  harness.settle(harness.currentRun());
  assert.equal((await pending).text, finalReport.summary);
  await harness.controller.stop();
});

test("an abort overrides a successful report and the next run does not receive it", async () => {
  const runA = { id: "cancelled", runtime: "pi" };
  const runB = { id: "next", runtime: "pi" };
  const harness = makeControllerHarness({ promptRuns: [runA, runB], getRunCompletion: async (run) => run.id === runA.id
    ? { text: "success", report: report(), responseProduced: true, stopReason: "stop" } : undefined });
  const pending = harness.controller.promptAndWait("Cancel");
  await waitFor(() => harness.calls.prompt.length === 1);
  harness.settle(runA, true);
  await assert.rejects(pending, /aborted/);
  const next = harness.controller.promptAndWait("Continue");
  await waitFor(() => harness.calls.prompt.length === 2);
  harness.emit({ type: "run_settled", run: runA });
  harness.emit({ type: "message_completed", run: runA, message: { role: "assistant", text: "stale", thinking: "", stopReason: "stop" } });
  harness.complete(runB, "Next result");
  const result = await next;
  assert.equal(result.text, "Next result");
  assert.equal(result.report, undefined);
  await harness.controller.stop();
});

test("a run error or crash overrides a successful report", async () => {
  for (const crash of [false, true]) {
    const harness = makeControllerHarness({ getRunCompletion: async () => ({ text: "success", report: report(), responseProduced: true, stopReason: "stop" }) });
    const pending = harness.controller.promptAndWait("Fail");
    await waitFor(() => harness.calls.prompt.length === 1);
    if (crash) harness.exit();
    else harness.complete(harness.currentRun(), "failure", "error");
    await assert.rejects(pending, crash ? /Child crashed/ : /response failed/);
    await harness.controller.stop();
  }
});

test("controller does not reactivate a synchronously settled run", async () => {
  const harness = makeControllerHarness({ settleSynchronouslyOnPrompt: true });
  assert.equal((await harness.controller.promptAndWait("First")).text, "Result for First");
  assert.equal(harness.controller.state.run, undefined);
  assert.equal((await harness.controller.promptAndWait("Second")).text, "Result for Second");
  assert.equal(harness.controller.state.busy, false);
  await harness.controller.stop();
});

test("older completion lookup cannot clear a newer active run", async () => {
  const runA = { id: "a", runtime: "pi" };
  const runB = { id: "b", runtime: "pi" };
  let resolveCompletion;
  const harness = makeControllerHarness({ promptRuns: [runA], getRunCompletion: () => new Promise((resolve) => { resolveCompletion = resolve; }) });
  const first = harness.controller.promptAndWait("First");
  await waitFor(() => harness.calls.prompt.length === 1);
  harness.complete(runA, "Bounded first");
  harness.startRun(runB);
  resolveCompletion({ text: "Full first", responseProduced: true, stopReason: "stop" });
  assert.equal((await first).text, "Full first");
  assert.equal(harness.controller.state.run.id, runB.id);
  assert.equal(harness.controller.state.busy, true);
  await harness.controller.stop();
});

test("older completion lookup cannot clear a newer settlement gate", async () => {
  const runA = { id: "lookup-a", runtime: "pi" };
  const runB = { id: "lookup-b", runtime: "pi" };
  const lookups = new Map();
  const harness = makeControllerHarness({ promptRuns: [runA], getRunCompletion: (run) => new Promise((resolve) => lookups.set(run.id, resolve)) });
  const first = harness.controller.promptAndWait("First");
  await waitFor(() => harness.calls.prompt.length === 1);
  harness.complete(runA, "First response");
  harness.startRun(runB);
  harness.complete(runB, "Second response");
  lookups.get(runA.id)({ text: "Full first", responseProduced: true, stopReason: "stop" });
  await first;
  assert.equal(harness.controller.state.busy, true, "the second lookup still owns the finalization gate");
  assert.equal(await harness.controller.submit("Do not start", "prompt"), false);
  lookups.get(runB.id)({ text: "Full second", responseProduced: true, stopReason: "stop" });
  await waitFor(() => !harness.controller.state.busy);
  assert.equal(harness.controller.latestSettledAssistantText, "Full second");
  await harness.controller.stop();
});

test("a crash during completion lookup overrides the report and ignores the late lookup", async () => {
  let resolveCompletion;
  const harness = makeControllerHarness({ getRunCompletion: () => new Promise((resolve) => { resolveCompletion = resolve; }) });
  const pending = harness.controller.promptAndWait("Read report");
  await waitFor(() => harness.calls.prompt.length === 1);
  harness.settle(harness.currentRun());
  harness.exit();
  await assert.rejects(pending, /Child crashed/);
  resolveCompletion({ text: "success", report: report(), responseProduced: true });
  await new Promise(setImmediate);
  assert.equal(harness.controller.latestSettledAssistantText, undefined);
  assert.equal(harness.controller.state.lifecycle, "failed");
  await harness.controller.stop();
});

test("controller bounds authoritative text while retaining the separate report", async () => {
  const finalReport = report("x".repeat(MAX_AUTHORITATIVE_COMPLETION_BYTES + 1));
  const harness = makeControllerHarness({ getRunCompletion: async () => ({ text: "bounded", report: finalReport, responseProduced: true }) });
  const pending = harness.controller.promptAndWait("Large result");
  await waitFor(() => harness.calls.prompt.length === 1);
  harness.settle(harness.currentRun());
  const result = await pending;
  assert.equal(result.truncated, true);
  assert.equal(result.report, finalReport, "the controller trusts the backend report contract");
  assert.ok(Buffer.byteLength(result.text, "utf8") <= MAX_AUTHORITATIVE_COMPLETION_BYTES);
  assert.ok(result.text.endsWith(AUTHORITATIVE_COMPLETION_TRUNCATION_NOTICE));
  await harness.controller.stop();
});

test("controller retains usage and UI prompt/tool preparation phases", async () => {
  const harness = makeControllerHarness();
  const pending = harness.controller.promptAndWait("Work");
  await waitFor(() => harness.calls.prompt.length === 1);
  const run = harness.currentRun();
  harness.emit({ type: "ui_prompt_start", run, kind: "input", title: "Need confirmation" });
  assert.equal(harness.controller.state.phase, "Waiting for user: Need confirmation");
  harness.emit({ type: "ui_prompt_end", run, kind: "input" });
  harness.emit({ type: "message_delta", run, toolCallStarted: true, toolName: "read" });
  assert.equal(harness.controller.state.phase, "Preparing read…");
  harness.emit({ type: "message_completed", run, message: { role: "assistant", text: "Done", thinking: "", stopReason: "stop",
    usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, totalTokens: 18, cost: { total: 0.2 } } } });
  harness.settle(run);
  const result = await pending;
  assert.equal(result.usage.input, 10);
  assert.equal(result.usage.cost.total, 0.2);
  assert.equal(harness.controller.state.usage.turns, 1);
  await harness.controller.stop();
});

test("unsupported capabilities prevent history, usage, model, thinking, and UI calls", async () => {
  const harness = makeControllerHarness({ capabilities: { sessionHistory: false, usage: false, modelControls: false,
    thinkingControls: false, steering: false, queuedFollowUp: false, extensionUi: false } });
  await harness.controller.start();
  const run = harness.startRun();
  await harness.controller.selectModel();
  await harness.controller.cycleModel();
  await harness.controller.cycleThinking();
  assert.equal(await harness.controller.submit("No steer"), false);
  assert.equal(await harness.controller.submit("No queue", "followUp"), false);
  harness.emit({ type: "extension_ui_request", run, request: { method: "confirm", id: "x", title: "No", message: "No" } });
  assert.equal(harness.calls.history + harness.calls.stats + harness.calls.models + harness.calls.setThinking + harness.calls.extensionResponses, 0);
  await harness.controller.stop();
});

test("scoped model selection preserves thinking capability guards", async () => {
  const harness = makeControllerHarness({ capabilities: { thinkingControls: false }, models: [{ provider: "test", id: "model" }],
    scopedModels: [{ provider: "test", id: "model", thinkingLevel: "high" }], select: async () => "test/model" });
  await harness.controller.start();
  await harness.controller.selectModel();
  assert.equal(harness.calls.setModel, 1);
  assert.equal(harness.calls.setThinking, 0);
  harness.startRun();
  await harness.controller.selectModel();
  await harness.controller.cycleModel();
  assert.equal(harness.calls.setModel, 1);
  assert.equal(harness.calls.cycleModel, 0);
  await harness.controller.stop();
});

test("controller fingerprints full history before panel truncation", async () => {
  const text = "prompt-".repeat(20_000);
  const harness = makeControllerHarness({ history: [{ role: "user", text }], promptAttributions: [{ source: "parent", fingerprint: promptFingerprint(text) }] });
  await harness.controller.start();
  assert.equal(harness.controller.state.items[0].source, "parent");
  assert.ok(harness.controller.state.items[0].text.length < text.length);
  await harness.controller.stop();
});

test("streaming trim protects an active bounded assistant after later tools and statuses", async () => {
  const harness = makeControllerHarness();
  await harness.controller.start();
  const run = harness.startRun();
  for (let index = 0; index < 5; index++) {
    harness.emit({ type: "message_started", run, message: { role: "assistant", text: "", thinking: "" } });
    harness.emit({ type: "message_completed", run, message: { role: "assistant", text: "x".repeat(MAX_SUBAGENT_TRANSCRIPT_ITEM_CHARS), thinking: "", stopReason: "stop" } });
  }
  harness.emit({ type: "message_started", run, message: { role: "assistant", text: "", thinking: "" } });
  harness.emit({ type: "message_delta", run, textDelta: "active:" + "x".repeat(90_000) });
  const active = harness.controller.state.items.at(-1);
  harness.emit({ type: "tool_started", run, toolCallId: "later", name: "read", args: "a".repeat(20_000) });
  harness.emit({ type: "runtime_warning", run, warning: "w".repeat(MAX_SUBAGENT_TRANSCRIPT_ITEM_CHARS) });
  harness.emit({ type: "message_delta", run, textDelta: "-later" });
  assert.ok(harness.controller.state.items.includes(active));
  assert.ok(active.text.endsWith("-later"));
  const total = harness.controller.state.items.reduce((sum, item) => sum + (item.kind === "assistant"
    ? item.text.length + item.thinking.length : item.kind === "tool" ? item.args.length + item.output.length : item.text.length), 0);
  assert.ok(total <= MAX_SUBAGENT_TRANSCRIPT_TOTAL_CHARS);
  assert.ok(harness.controller.state.omittedItems > 0);
  await harness.controller.stop();
});

test("cost totals are provider-reported only when every usage part is provider-reported", async () => {
  for (const flags of [[true, true], [true, false], [false, true], [true, undefined], [undefined, true]]) {
    const harness = makeControllerHarness();
    const pending = harness.controller.promptAndWait("Work");
    await waitFor(() => harness.calls.prompt.length === 1);
    const run = harness.currentRun();
    for (const [index, flag] of flags.entries()) {
      const usage = { cost: { total: index + 1, ...(flag === undefined ? {} : { totalFromProvider: flag }) } };
      harness.emit(index === 0 ? { type: "usage_update", run, usage } : {
        type: "compaction_completed", run, usage, aborted: false, willRetry: false,
        tokensBefore: 0, estimatedTokensAfter: 0,
      });
    }
    harness.complete(run, "Done");
    const result = await pending;
    const expected = flags.every((flag) => flag === true);
    assert.equal(result.usage.cost.total, 3);
    assert.equal(result.usage.cost.totalFromProvider, expected, JSON.stringify(flags));
    assert.equal(harness.controller.state.usage.cost.totalFromProvider, expected);
    await harness.controller.stop();
  }
});

test("cache refreshes update panel totals without adding turns or charging idle work to a prompt", async () => {
  let releaseCompletion;
  const harness = makeControllerHarness({ getRunCompletion: () => new Promise((resolve) => { releaseCompletion = resolve; }) });
  const usage = (total, provider = true) => ({ input: 1, output: 0, cacheRead: 9, cacheWrite: 0, totalTokens: 10,
    cost: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total, totalFromProvider: provider } });
  await harness.controller.start();
  harness.emit({ type: "cache_warmed", usage: usage(0.125, false) });
  assert.equal(harness.controller.state.busy, false);
  assert.equal(harness.controller.state.run, undefined);
  assert.deepEqual(harness.controller.state.items, []);
  assert.equal(harness.controller.state.usage.turns, 0);
  assert.equal(harness.controller.state.usage.cost.total, 0.125);
  const pending = harness.controller.promptAndWait("Work");
  await waitFor(() => harness.calls.prompt.length === 1);
  const run = harness.currentRun();
  harness.emit({ type: "cache_warmed", run: { id: "stale", runtime: "pi" }, usage: usage(50) });
  harness.emit({ type: "cache_warmed", run, usage: usage(0.25) });
  harness.emit({ type: "message_completed", run, message: { role: "assistant", text: "Done", thinking: "",
    stopReason: "stop", usage: usage(0.5) } });
  harness.settle(run);
  harness.emit({ type: "cache_warmed", usage: usage(0.125, false) });
  releaseCompletion(undefined);
  const result = await pending;
  assert.equal(result.usage.cost.total, 0.75, "idle refreshes during finalization stay outside prompt usage");
  assert.equal(result.usage.cost.totalFromProvider, true);
  assert.equal(result.usage.totalTokens, 20);
  assert.equal(harness.controller.state.usage.cost.total, 1);
  assert.equal(harness.controller.state.usage.cost.totalFromProvider, false);
  assert.equal(harness.controller.state.usage.totalTokens, 40);
  assert.equal(harness.controller.state.usage.turns, 1);
  await harness.controller.stop();
  harness.emit({ type: "cache_warmed", usage: usage(10) });
  assert.equal(harness.controller.state.usage.cost.total, 1, "stopped controllers ignore late usage");
});

test("active cache refresh estimates affect only the prompt that incurred them", async () => {
  const harness = makeControllerHarness();
  for (const index of [0, 1]) {
    const pending = harness.controller.promptAndWait(`Work ${index}`);
    await waitFor(() => harness.calls.prompt.length === index + 1);
    const run = harness.currentRun();
    if (index === 0) harness.emit({ type: "cache_warmed", run, usage: { cost: { total: 0 } } });
    harness.emit({ type: "message_completed", run, message: { role: "assistant", text: "Done", thinking: "",
      stopReason: "stop", usage: { cost: { total: 0.25, totalFromProvider: true } } } });
    harness.settle(run);
    const result = await pending;
    assert.equal(result.usage.cost.total, 0.25);
    assert.equal(result.usage.cost.totalFromProvider, index === 1);
  }
  await harness.controller.stop();
});

test("prompt cost metadata excludes earlier usage, including zero-cost estimates", async () => {
  const harness = makeControllerHarness();
  for (const [index, flags] of [[true], [undefined], [true, true], [true, false], []].entries()) {
    const pending = harness.controller.promptAndWait(`Request ${index}`);
    await waitFor(() => harness.calls.prompt.length === index + 1);
    const run = harness.currentRun();
    for (const flag of flags) {
      harness.emit({ type: "message_completed", run, message: {
        role: "assistant", text: "Done", thinking: "", stopReason: "stop",
        usage: { cost: { total: 0, ...(flag === undefined ? {} : { totalFromProvider: flag }) } },
      } });
    }
    harness.settle(run);
    const result = await pending;
    assert.equal(result.usage.cost.total, 0);
    assert.equal(result.usage.cost.totalFromProvider, flags.length ? flags.every((flag) => flag === true) : undefined);
    assert.equal(harness.controller.state.usage.cost.totalFromProvider, index === 0);
  }
  await harness.controller.stop();
});
