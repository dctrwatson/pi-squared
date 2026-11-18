import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { InMemoryCredentialStore, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";

const {
  PiRpcBackend,
  PI_PROMPT_RECONCILIATION_DELAY_MS,
  MAX_NORMALIZED_DELTA_CHARS,
  MAX_NORMALIZED_ERROR_CHARS,
  MAX_NORMALIZED_EXTENSION_UI_ITEMS,
  MAX_NORMALIZED_EXTENSION_UI_TOTAL_CHARS,
  MAX_NORMALIZED_ID_CHARS,
  MAX_NORMALIZED_MESSAGE_TEXT_CHARS,
  MAX_NORMALIZED_THINKING_CHARS,
  MAX_NORMALIZED_TOOL_OUTPUT_CHARS,
  MAX_RETAINED_RUN_COMPLETIONS,
  MAX_RETAINED_RUN_COMPLETION_BYTES,
  RUN_COMPLETION_TRUNCATION_NOTICE,
} = await import("../../extensions/subagents/pi-backend.ts");
const { SubagentSessionController } = await import("../../extensions/subagents/controller.ts");

function makePiBackend({
  state = {
    model: { provider: "test", id: "model" },
    thinkingLevel: "high",
    isStreaming: true,
    isCompacting: false,
    sessionFile: "/tmp/fake.jsonl",
  },
  messages = [
    { role: "user", content: "Inspect the backend" },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Check the adapter." },
        { type: "text", text: "The adapter is normalized." },
      ],
      stopReason: "stop",
    },
  ],
  onPrompt,
  eventSink,
  clearQueueResult = { steering: [], followUp: [] },
  clearQueueError,
} = {}) {
  const events = [];
  const extensionUiResponses = [];
  const rpcCalls = [];
  let abortCalls = 0;
  let rpcOptions;
  const emit = (event) => rpcOptions.onOutput(event);
  const rpc = {
    async start() {},
    async stop() {},
    getStderr() { return ""; },
    async prompt(message, signal) { await onPrompt?.(message, emit, state, signal); },
    async steer() {},
    async followUp() {},
    async clearQueue() {
      rpcCalls.push("clear_queue");
      if (clearQueueError) throw clearQueueError;
      return clearQueueResult;
    },
    async abort() { rpcCalls.push("abort"); abortCalls++; },
    async getState() { return state; },
    async getMessages() { return { messages }; },
    async getSessionStats() { return { contextUsage: { tokens: 4, contextWindow: 16 } }; },
    async getAvailableModels() { return { models: [{ provider: "test", id: "model" }] }; },
    async setModel() { return { provider: "test", id: "model" }; },
    async cycleModel() { return null; },
    async setThinkingLevel() {},
    async cycleThinkingLevel() { return null; },
    respondToExtensionUI(response) { extensionUiResponses.push(response); },
  };
  const backend = new PiRpcBackend({
    cwd: "/tmp",
    args: [],
    onEvent(event) { events.push(event); eventSink?.(event); },
    onExit() {},
  }, (options) => {
    rpcOptions = options;
    return rpc;
  });
  return { backend, events, emit, extensionUiResponses, abortCalls: () => abortCalls, rpcCalls };
}

const reportToolName = "subagent_report";
const makeReport = (result = "Exact requested output") => ({ outcome: "completed", summary: "Task complete", result,
  changed_files: [], validation: [], risks: [], artifacts: [] });

function emitReport(emit, report, { id = "report-call", toolName = reportToolName, isError = false, resultError = false } = {}) {
  emit({ type: "tool_execution_start", toolName, toolCallId: id, args: report });
  emit({ type: "tool_execution_end", toolName, toolCallId: id, isError,
    result: { content: [{ type: "text", text: "Final report recorded." }], details: report, ...(resultError ? { isError: true } : {}) } });
}

test("a reopened panel recovers an actual saved report-only SDK response", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-report-history-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const settingsManager = SettingsManager.inMemory({ defaultTools: [], compaction: { enabled: false }, retry: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: join(cwd, "agent"), settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    systemPrompt: "", appendSystemPrompt: [],
    additionalExtensionPaths: [fileURLToPath(new URL("../../extensions/subagents/child-support.ts", import.meta.url))] });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const provider = fauxProvider({ provider: "saved-report-history" });
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null,
    allowModelNetwork: false, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(provider.provider);
  const sessionManager = SessionManager.create(cwd, join(cwd, "sessions"));
  const { session } = await createAgentSession({ cwd, agentDir: join(cwd, "agent"), resourceLoader, settingsManager,
    modelRuntime, sessionManager, model: provider.getModel() });
  t.after(() => session.dispose());
  const errors = [];
  await session.bindExtensions({ mode: "print", onError: (error) => errors.push(error) });
  const report = makeReport("  {\"exact\":true}\n");
  provider.setResponses([
    fauxAssistantMessage("Older assistant success"),
    fauxAssistantMessage(fauxToolCall(reportToolName, report), { stopReason: "toolUse" }),
  ]);
  await session.prompt("Previous request");
  await session.prompt("Return exact JSON");
  assert.deepEqual(errors, []);
  const messages = SessionManager.open(session.sessionFile).getBranch().filter((entry) => entry.type === "message").map((entry) => entry.message);
  assert.equal(messages.at(-1).role, "toolResult");
  assert.equal(messages.at(-1).toolName, reportToolName);
  const { backend } = makePiBackend({ messages, state: { thinkingLevel: "off", isStreaming: false, isCompacting: false } });
  const history = await backend.getHistory();
  assert.deepEqual(history.at(-1), { role: "report", report });
  const controller = new SubagentSessionController({ ui: {} }, {
    args: [], cwd, mode: "fresh", initialPrompt: "", scopedModels: [],
  }, () => backend);
  await controller.start();
  assert.equal(controller.returnText(), report.result);
  assert.equal(controller.state.items.at(-1).text, report.result);
  await controller.stop();
});

async function savedReportMessages(t, report, { toolName = reportToolName, isError = false, details = report,
  resultId = "report-call", callName = toolName, suffix = [] } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-report-messages-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const manager = SessionManager.create(cwd, join(cwd, "sessions"));
  manager.appendMessage({ role: "user", content: "Older request", timestamp: 1 });
  manager.appendMessage(fauxAssistantMessage("Older successful response"));
  manager.appendMessage({ role: "user", content: "Current request", timestamp: 2 });
  manager.appendMessage(fauxAssistantMessage(fauxToolCall(callName, report, { id: "report-call" }), { stopReason: "toolUse" }));
  manager.appendMessage({ role: "toolResult", toolName, toolCallId: resultId, content: [{ type: "text", text: "Final report recorded." }],
    details, isError, timestamp: 3 });
  for (const message of suffix) manager.appendMessage(message);
  return SessionManager.open(manager.getSessionFile()).getBranch().filter((entry) => entry.type === "message").map((entry) => entry.message);
}

test("saved report history requires valid successful details, an exact tool name, and the matching current call", async (t) => {
  for (const variant of ["valid", "failed-tool", "invalid", "oversized", "wrong-name", "wrong-call", "stale-call"]) {
    const report = makeReport("r".repeat(MAX_NORMALIZED_MESSAGE_TEXT_CHARS + 100_000));
    const messages = await savedReportMessages(t, report, {
      isError: variant === "failed-tool",
      details: variant === "invalid" ? { ...report, outcome: "success" }
        : variant === "oversized" ? makeReport("x".repeat(MAX_RETAINED_RUN_COMPLETION_BYTES + 1)) : report,
      toolName: variant === "wrong-name" ? "not_subagent_report" : reportToolName,
      callName: variant === "wrong-call" ? "other_tool" : reportToolName,
      resultId: variant === "stale-call" ? "previous-report-call" : "report-call",
    });
    const { backend } = makePiBackend({ messages, state: { thinkingLevel: "off", isStreaming: false, isCompacting: false } });
    const history = await backend.getHistory();
    const restoredReports = history.filter((message) => message.role === "report");
    if (variant === "valid") assert.deepEqual(restoredReports, [{ role: "report", report }]);
    else assert.equal(restoredReports.some((message) => message.report), false, variant);
    const controller = new SubagentSessionController({ ui: {} }, { args: [], cwd: "/tmp", mode: "fresh", initialPrompt: "", scopedModels: [] }, () => backend);
    await controller.start();
    assert.equal(controller.returnText(), variant === "valid" ? report.result : undefined, variant);
    if (variant === "valid") assert.ok(controller.state.items.at(-1).text.length < report.result.length);
    await controller.stop();
  }
});

test("saved reports cannot hide a later failed, aborted, incomplete, or unsuccessful response", async (t) => {
  for (const variant of ["failed-report", "blocked-report", "error", "aborted", "new-request", "new-response"]) {
    const report = { ...makeReport(), outcome: variant === "failed-report" ? "failed" : variant === "blocked-report" ? "blocked" : "completed" };
    const suffix = variant === "new-request" ? [{ role: "user", content: "New request", timestamp: 4 }]
      : variant === "error" || variant === "aborted" ? [fauxAssistantMessage("Partial response", { stopReason: variant })]
        : variant === "new-response" ? [fauxAssistantMessage(fauxToolCall("read", { path: "file" }), { stopReason: "toolUse" })] : [];
    const messages = await savedReportMessages(t, report, { suffix });
    const { backend } = makePiBackend({ messages, state: { thinkingLevel: "off", isStreaming: false, isCompacting: false } });
    const controller = new SubagentSessionController({ ui: {} }, { args: [], cwd: "/tmp", mode: "fresh", initialPrompt: "", scopedModels: [] }, () => backend);
    await controller.start();
    assert.equal(controller.returnText(), undefined, variant);
    await controller.stop();
  }
});

test("PiRpcBackend captures validated report details before display truncation and ignores later free text", async () => {
  const { backend, events, emit } = makePiBackend();
  emit({ type: "agent_start" });
  const run = events[0].run;
  const report = makeReport("r".repeat(MAX_NORMALIZED_MESSAGE_TEXT_CHARS + 10_000));
  emitReport(emit, report);
  emit({ type: "message_end", message: { role: "assistant", content: "Not the requested result", stopReason: "stop" } });
  emit({ type: "agent_settled" });
  const completion = await backend.getRunCompletion(run);
  assert.deepEqual(completion.report, report);
  assert.equal(completion.text, report.result);
  const tool = events.find((event) => event.type === "tool_completed");
  assert.equal(tool.output, "Final report recorded.");
  assert.ok(!JSON.stringify(events).includes(report.result), "raw report data stays outside display telemetry");
});

test("PiRpcBackend does not require assistant text after a successful report", async () => {
  const { backend, events, emit } = makePiBackend();
  emit({ type: "agent_start" });
  const run = events[0].run;
  const report = makeReport();
  delete report.result;
  emitReport(emit, report);
  emit({ type: "agent_settled" });
  assert.deepEqual(await backend.getRunCompletion(run), { text: report.summary, responseProduced: true, report });
});

test("PiRpcBackend accepts reports only from successful exact-name tool result details", async () => {
  for (const variant of ["absent", "args-only", "invalid", "oversized", "failed", "result-error", "wrong-name", "missing-start", "name-mismatch"]) {
    const { backend, events, emit } = makePiBackend();
    emit({ type: "agent_start" });
    const run = events[0].run;
    if (variant === "args-only") emit({ type: "tool_execution_start", toolName: reportToolName, toolCallId: "args", args: makeReport() });
    else if (variant === "missing-start") emit({ type: "tool_execution_end", toolName: reportToolName, toolCallId: "missing", isError: false, result: { details: makeReport() } });
    else if (variant === "name-mismatch") {
      emit({ type: "tool_execution_start", toolName: "other_tool", toolCallId: "mismatch", args: {} });
      emit({ type: "tool_execution_end", toolName: reportToolName, toolCallId: "mismatch", isError: false, result: { details: makeReport() } });
    } else if (variant !== "absent") emitReport(emit,
      variant === "invalid" ? { ...makeReport(), outcome: "success" }
        : variant === "oversized" ? makeReport("x".repeat(MAX_RETAINED_RUN_COMPLETION_BYTES + 1)) : makeReport(),
      { isError: variant === "failed", resultError: variant === "result-error", toolName: variant === "wrong-name" ? "subagent_report_extra" : reportToolName });
    emit({ type: "message_end", message: { role: "assistant", content: "Legacy visible response", stopReason: "stop" } });
    emit({ type: "agent_settled" });
    const completion = await backend.getRunCompletion(run);
    assert.equal(completion.report, undefined, variant);
    assert.equal(completion.text, "Legacy visible response", variant);
  }
});

test("PiRpcBackend rejects stale report results across exact run boundaries", async () => {
  const { backend, events, emit } = makePiBackend();
  emit({ type: "agent_start" });
  const runA = events[0].run;
  emit({ type: "tool_execution_start", toolName: reportToolName, toolCallId: "old", args: makeReport() });
  emit({ type: "agent_settled", aborted: true });
  emit({ type: "tool_execution_end", toolName: reportToolName, toolCallId: "old", isError: false, result: { details: makeReport() } });
  assert.equal(events.filter((event) => event.type === "run_started").length, 1, "late results cannot create a phantom run");
  emit({ type: "agent_start" });
  const runB = events.filter((event) => event.type === "run_started").at(-1).run;
  emit({ type: "tool_execution_end", toolName: reportToolName, toolCallId: "old", isError: false, result: { details: makeReport() } });
  assert.equal(await backend.getRunCompletion(runB), undefined);
  const currentReport = makeReport("Current result");
  emitReport(emit, currentReport, { id: "new" });
  emit({ type: "agent_settled" });
  assert.equal((await backend.getRunCompletion(runA))?.report, undefined);
  assert.deepEqual((await backend.getRunCompletion(runB)).report, currentReport);
});

test("PiRpcBackend fences cancellation cleanup before the next prompt", async () => {
  let releaseClear;
  let promptStarted;
  const started = new Promise((resolve) => { promptStarted = resolve; });
  const queue = new Promise((resolve) => { releaseClear = resolve; });
  const promptTexts = [];
  const { backend, rpcCalls } = makePiBackend({
    state: { thinkingLevel: "off", isStreaming: false, isCompacting: false },
    clearQueueResult: queue,
    onPrompt(message, _emit, _state, signal) {
      promptTexts.push(message);
      if (message === "First") {
        promptStarted();
        return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      }
    },
  });
  const abort = new AbortController();
  const first = backend.prompt("First", abort.signal);
  const cancelled = assert.rejects(first, /cancel first/);
  await started;
  abort.abort(new Error("cancel first"));
  const next = backend.prompt("Next");
  await new Promise(setImmediate);
  assert.deepEqual(promptTexts, ["First"], "new dispatch waits for the previous clear_queue and abort");
  releaseClear({ steering: [], followUp: [] });
  await cancelled;
  assert.deepEqual(await next, { handledWithoutRun: true });
  assert.deepEqual(rpcCalls, ["clear_queue", "abort"]);
  assert.deepEqual(promptTexts, ["First", "Next"]);
});

test("PiRpcBackend abort settlement overrides successful report completion", async () => {
  const { backend, events, emit } = makePiBackend();
  emit({ type: "agent_start" });
  emitReport(emit, makeReport());
  emit({ type: "agent_settled", aborted: true });
  assert.equal((await backend.getRunCompletion(events[0].run)).stopReason, "aborted");
});

test("PiRpcBackend normalizes Pi RPC output with the active run", async () => {
  const { backend, events, emit } = makePiBackend();
  emit({ type: "agent_start" });
  emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "partial" } });
  emit({ type: "tool_execution_start", toolCallId: "tool-1", toolName: "read", args: { path: "README.md" } });
  emit({ type: "tool_execution_end", toolCallId: "tool-1", result: { content: [{ type: "text", text: "done" }] }, isError: false });

  const run = events[0].run;
  assert.deepEqual(events.slice(1), [
    { type: "message_delta", run, textDelta: "partial" },
    { type: "tool_started", run, toolCallId: "tool-1", name: "read", args: "README.md" },
    { type: "tool_completed", run, toolCallId: "tool-1", output: "done", isError: false },
  ]);
  emit({ type: "turn_end" });
  emit({ type: "compaction_start", reason: "automatic" });
  emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 50, errorMessage: "retry" });
  emit({ type: "summarization_retry_scheduled", errorMessage: "summary retry" });
  emit({ type: "summarization_retry_attempt_start" });
  emit({ type: "summarization_retry_finished" });
  assert.ok(events.slice(1).every((event) => event.run === run));
  assert.deepEqual(await backend.getHistory(), [
    { role: "user", text: "Inspect the backend" },
    {
      role: "assistant",
      text: "The adapter is normalized.",
      thinking: "Check the adapter.",
      stopReason: "stop",
    },
  ]);
  assert.deepEqual(await backend.getAvailableModels(), [{ provider: "test", id: "model" }]);
  assert.deepEqual(await backend.getSessionStats(), { contextUsage: { tokens: 4, contextWindow: 16 } });
  const backendState = await backend.getState();
  assert.equal(backendState.connection.runtime, "pi");
  assert.match(backendState.connection.id, /^pi-connection-/);
  assert.match(backendState.run?.id ?? "", /^pi-run-1-/);
});

test("PiRpcBackend clears and bounds queued Pi messages before an interrupt", async () => {
  const oversized = "queued-".repeat(20_000);
  const { backend, rpcCalls } = makePiBackend({
    clearQueueResult: { steering: ["Change direction", oversized], followUp: ["Then summarize"] },
  });

  const [queue, repeatedQueue] = await Promise.all([backend.clearQueue(), backend.clearQueue()]);
  await backend.abort();

  assert.deepEqual(rpcCalls, ["clear_queue", "abort"]);
  assert.deepEqual(repeatedQueue, queue);
  assert.deepEqual(queue?.steering[0], "Change direction");
  assert.equal(queue?.steering[1].length, MAX_NORMALIZED_MESSAGE_TEXT_CHARS);
  assert.deepEqual(queue?.followUp, ["Then summarize"]);
  assert.equal(queue?.truncated, true);

  const timedOut = makePiBackend({ clearQueueError: new Error("Timed out waiting for clear_queue") });
  assert.equal(await timedOut.backend.clearQueue(), undefined);
  await timedOut.backend.abort();
  assert.deepEqual(timedOut.rpcCalls, ["clear_queue", "abort"]);
});

test("PiRpcBackend forwards bounded UI prompt lifecycle events", () => {
  const longTitle = "Prompt ".repeat(1_000);
  const { events, emit } = makePiBackend();
  emit({ type: "agent_start" });
  const run = events[0].run;
  emit({ type: "ui_prompt_start", kind: "input", title: longTitle });
  emit({ type: "ui_prompt_end", kind: "input", title: longTitle });

  assert.deepEqual(events.slice(1), [
    { type: "ui_prompt_start", run, kind: "input", title: longTitle.slice(0, MAX_NORMALIZED_ERROR_CHARS), truncated: true },
    { type: "ui_prompt_end", run, kind: "input", title: longTitle.slice(0, MAX_NORMALIZED_ERROR_CHARS), truncated: true },
  ]);
});

test("PiRpcBackend sanitizes control characters in displayed RPC metadata", () => {
  const { events, emit } = makePiBackend();
  emit({ type: "agent_start" });
  const run = events[0].run;
  emit({ type: "ui_prompt_start", kind: "input", title: "Confirm\u001b[31m\nnow\u009b" });
  emit({
    type: "message_update",
    assistantMessageEvent: { type: "toolcall_start", id: "call\u0000one\u009b", toolName: "read\tfile\u001b[2J" },
  });

  const prompt = events[1];
  const tool = events[2];
  assert.equal(prompt.title, "Confirm [31m now ");
  assert.equal(tool.toolCallId, "call one ");
  assert.equal(tool.toolName, "read file [2J");
  assert.doesNotMatch(`${prompt.title}${tool.toolCallId}${tool.toolName}`, /[\u0000-\u001f\u007f-\u009f]/);
  assert.equal(prompt.run, run);
  assert.equal(tool.run, run);
});

test("PiRpcBackend retains toolcall start identities for streamed status", () => {
  const longId = `call-${"x".repeat(2_000)}`;
  const longName = "tool-".repeat(200);
  const { events, emit } = makePiBackend();
  emit({ type: "agent_start" });
  const run = events[0].run;
  emit({
    type: "message_update",
    assistantMessageEvent: { type: "toolcall_start", id: longId, toolName: longName },
  });

  assert.equal(events[1]?.type, "message_delta");
  assert.equal(events[1]?.run, run);
  assert.equal(events[1]?.toolCallStarted, true);
  assert.notEqual(events[1]?.toolCallId, longId);
  assert.ok(events[1]?.toolCallId.length <= MAX_NORMALIZED_ID_CHARS);
  assert.equal(events[1]?.toolName, longName.slice(0, MAX_NORMALIZED_ID_CHARS));
  assert.equal(events[1]?.truncated, true);
});

test("PiRpcBackend reconciles Pi delayed starts and keeps extension-handled prompts without agent runs", async () => {
  const delayedState = { thinkingLevel: "off", isStreaming: false, isCompacting: false };
  const delayed = makePiBackend({
    state: delayedState,
    onPrompt(_message, emit, state) {
      setTimeout(() => {
        state.isStreaming = true;
        emit({ type: "agent_start" });
      }, Math.max(1, Math.floor(PI_PROMPT_RECONCILIATION_DELAY_MS / 2)));
    },
  });
  const delayedResult = await delayed.backend.prompt("ordinary prompt");
  assert.ok("run" in delayedResult);
  assert.equal(delayed.events[0]?.type, "run_started");
  assert.equal(delayed.events[0]?.run.id, delayedResult.run.id);

  const handled = makePiBackend({ state: { thinkingLevel: "off", isStreaming: false, isCompacting: false } });
  assert.deepEqual(await handled.backend.prompt("/extension-command"), { handledWithoutRun: true });
});

test("PiRpcBackend assigns one synthetic identity to each settled Pi run", () => {
  const { events, emit } = makePiBackend({ state: { thinkingLevel: "off", isStreaming: false, isCompacting: false } });
  emit({ type: "agent_start" });
  emit({ type: "agent_start" });
  emit({ type: "agent_settled" });
  emit({ type: "agent_start" });
  emit({ type: "agent_settled" });

  const starts = events.filter((event) => event.type === "run_started");
  const settlements = events.filter((event) => event.type === "run_settled");
  assert.equal(starts.length, 3);
  assert.equal(settlements.length, 2);
  assert.equal(starts[0].run.id, starts[1].run.id);
  assert.equal(starts[0].run.id, settlements[0].run.id);
  assert.notEqual(starts[0].run.id, starts[2].run.id);
  assert.equal(starts[2].run.id, settlements[1].run.id);
});

test("PiRpcBackend forwards only an explicit settled abort flag", () => {
  const { events, emit } = makePiBackend({ state: { thinkingLevel: "off", isStreaming: false, isCompacting: false } });
  emit({ type: "agent_start" });
  emit({ type: "agent_settled", aborted: true });
  emit({ type: "agent_start" });
  emit({ type: "agent_settled", aborted: false });
  emit({ type: "agent_start" });
  emit({ type: "agent_settled" });

  const settlements = events.filter((event) => event.type === "run_settled");
  assert.deepEqual(settlements.map((event) => event.aborted), [true, undefined, undefined]);
  assert.equal("aborted" in settlements[1], false);
  assert.equal("aborted" in settlements[2], false);
});

test("PiRpcBackend bounds normalized events and fingerprints full delivered user text", async () => {
  const longPrompt = "prompt-".repeat(20_000);
  const longResponse = "response-".repeat(20_000);
  const longThinking = "thinking-".repeat(10_000);
  const longToolOutput = "tool-output-".repeat(20_000);
  const longId = "id-".repeat(1_000);
  const practicalOptions = Array.from({ length: 250 }, (_value, index) => `option-${index}`);
  practicalOptions[200] = "option-".repeat(1_000);
  const practicalWidgetLines = Array.from({ length: 250 }, (_value, index) => `widget-${index}`);
  practicalWidgetLines[200] = "widget-".repeat(20_000);
  const oversizedOptions = Array.from({ length: MAX_NORMALIZED_EXTENSION_UI_ITEMS + 100 }, () => "x".repeat(1_000));
  const { backend, events, emit } = makePiBackend({
    state: { thinkingLevel: "off", isStreaming: false, isCompacting: false },
    messages: [
      { role: "user", content: longPrompt },
      { role: "assistant", content: [{ type: "text", text: longResponse }], stopReason: "stop" },
    ],
  });

  const history = await backend.getHistory();
  assert.equal(history[0]?.text, longPrompt);
  assert.equal(history[1]?.role, "assistant");
  assert.equal(history[1]?.text, longResponse);

  emit({ type: "agent_start" });
  const run = events[0].run;
  emit({ type: "message_start", message: { role: "user", content: longPrompt } });
  emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: longResponse } });
  emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: longThinking } });
  emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: longResponse }, { type: "thinking", thinking: longThinking }],
      stopReason: longId,
      errorMessage: longResponse,
    },
  });
  emit({ type: "tool_execution_end", toolCallId: longId, result: { content: [{ type: "text", text: longToolOutput }] }, isError: true });
  emit({ type: "extension_ui_request", method: "select", id: "select-id", title: "Select", options: practicalOptions });
  emit({ type: "extension_ui_request", method: "setWidget", widgetKey: "widget", widgetLines: practicalWidgetLines });
  emit({ type: "extension_ui_request", method: "select", id: longId, title: "Oversized", options: oversizedOptions });

  const user = events[1];
  assert.equal(user.type, "message_started");
  assert.equal(user.run, run);
  assert.equal(user.message.role, "user");
  assert.equal(user.message.text.length, MAX_NORMALIZED_MESSAGE_TEXT_CHARS);
  assert.equal(user.message.fullTextFingerprint, createHash("sha256").update(longPrompt).digest("hex"));
  assert.equal(user.message.truncated, true);

  const textDelta = events[2];
  const thinkingDelta = events[3];
  const assistant = events[4];
  const tool = events[5];
  assert.equal(textDelta.textDelta.length, MAX_NORMALIZED_DELTA_CHARS);
  assert.equal(thinkingDelta.thinkingDelta.length, MAX_NORMALIZED_DELTA_CHARS);
  assert.equal(assistant.message.text.length, MAX_NORMALIZED_MESSAGE_TEXT_CHARS);
  assert.equal(assistant.message.thinking.length, MAX_NORMALIZED_THINKING_CHARS);
  assert.equal(assistant.message.stopReason.length, MAX_NORMALIZED_ID_CHARS);
  assert.equal(assistant.message.errorMessage.length, MAX_NORMALIZED_ERROR_CHARS);
  assert.ok(tool.toolCallId.length <= MAX_NORMALIZED_ID_CHARS);
  assert.notEqual(tool.toolCallId, longId);
  assert.equal(tool.output.length, MAX_NORMALIZED_TOOL_OUTPUT_CHARS);

  const practicalSelect = events[6];
  const practicalWidget = events[7];
  const oversizedSelect = events[8];
  assert.deepEqual(practicalSelect.request.options, practicalOptions);
  assert.deepEqual(practicalWidget.request.widgetLines, practicalWidgetLines);
  assert.equal(oversizedSelect.request.options.length, MAX_NORMALIZED_EXTENSION_UI_ITEMS);
  const uiTotal = oversizedSelect.request.id.length
    + oversizedSelect.request.title.length
    + oversizedSelect.request.options.reduce((total, option) => total + option.length, 0);
  assert.ok(uiTotal <= MAX_NORMALIZED_EXTENSION_UI_TOTAL_CHARS);
  assert.equal(oversizedSelect.request.truncated, true);
});

test("PiRpcBackend correlates opaque extension UI IDs and keeps long identities distinct", () => {
  const longA = `request-a-${"a".repeat(2_000)}`;
  const longB = `request-b-${"b".repeat(2_000)}`;
  const { backend, events, emit, extensionUiResponses } = makePiBackend({
    state: { thinkingLevel: "off", isStreaming: false, isCompacting: false },
  });
  emit({ type: "agent_start" });
  emit({ type: "extension_ui_request", method: "select", id: longA, title: "First", options: ["one"] });
  emit({ type: "extension_ui_request", method: "confirm", id: longB, title: "Second", message: "Continue?" });
  emit({ type: "tool_execution_start", toolCallId: longA, toolName: "read", args: {} });
  emit({ type: "tool_execution_start", toolCallId: longB, toolName: "read", args: {} });
  emit({ type: "tool_execution_update", toolCallId: longA, partialResult: { content: [] } });
  emit({ type: "tool_execution_end", toolCallId: longB, result: { content: [] }, isError: false });
  emit({ type: "extension_ui_request", method: "setStatus", statusKey: longA, statusText: "First" });
  emit({ type: "extension_ui_request", method: "setStatus", statusKey: longB, statusText: "Second" });
  emit({ type: "extension_ui_request", method: "setWidget", widgetKey: longA, widgetLines: ["First"] });
  emit({ type: "extension_ui_request", method: "setWidget", widgetKey: longB, widgetLines: ["Second"] });

  const requests = events.filter((event) => event.type === "extension_ui_request");
  const select = requests[0].request;
  const confirm = requests[1].request;
  assert.notEqual(select.id, longA);
  assert.notEqual(confirm.id, longB);
  assert.notEqual(select.id, confirm.id);
  assert.ok(select.id.length <= MAX_NORMALIZED_ID_CHARS);
  backend.respondToExtensionUI({ id: select.id, value: "one" });
  backend.respondToExtensionUI({ id: confirm.id, cancelled: true });
  assert.deepEqual(extensionUiResponses, [
    { type: "extension_ui_response", id: longA, value: "one" },
    { type: "extension_ui_response", id: longB, cancelled: true },
  ]);

  const tools = events.filter((event) => event.type === "tool_started");
  const toolUpdate = events.find((event) => event.type === "tool_updated");
  const toolCompleted = events.find((event) => event.type === "tool_completed");
  assert.notEqual(tools[0].toolCallId, tools[1].toolCallId);
  assert.equal(toolUpdate.toolCallId, tools[0].toolCallId);
  assert.equal(toolCompleted.toolCallId, tools[1].toolCallId);
  assert.ok(tools.every((event) => event.toolCallId.length <= MAX_NORMALIZED_ID_CHARS));
  const statusRequests = requests.filter((event) => event.request.method === "setStatus");
  const widgetRequests = requests.filter((event) => event.request.method === "setWidget");
  assert.notEqual(statusRequests[0].request.statusKey, statusRequests[1].request.statusKey);
  assert.notEqual(widgetRequests[0].request.widgetKey, widgetRequests[1].request.widgetKey);
});

test("PiRpcBackend cancels pending extension UI with original IDs during prompt cancellation", async () => {
  const originalId = `request-${"x".repeat(2_000)}`;
  const abort = new AbortController();
  const { backend, events, emit, extensionUiResponses, abortCalls, rpcCalls } = makePiBackend({
    state: { thinkingLevel: "off", isStreaming: false, isCompacting: false },
    onPrompt(_message, _emit, _state, signal) {
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  });
  const pending = backend.prompt("Wait for extension input", abort.signal);
  emit({ type: "extension_ui_request", method: "input", id: originalId, title: "Input" });
  const request = events[0].request;
  assert.notEqual(request.id, originalId);
  abort.abort(new Error("Parent prompt cancelled"));
  await assert.rejects(pending, /Parent prompt cancelled/);
  assert.deepEqual(extensionUiResponses, [
    { type: "extension_ui_response", id: originalId, cancelled: true },
  ]);
  assert.equal(abortCalls(), 1);
  assert.deepEqual(rpcCalls, ["clear_queue", "abort"]);
});

test("controller rejects cancellation when Pi prompt acceptance never responds", async () => {
  const state = { thinkingLevel: "off", isStreaming: false, isCompacting: false };
  let rpcOptions;
  let promptCalls = 0;
  let notifyPromptStarted;
  const promptStarted = new Promise((resolve) => { notifyPromptStarted = resolve; });
  const rpc = {
    async start() {},
    async stop() {},
    getStderr() { return ""; },
    async prompt() {
      promptCalls++;
      if (promptCalls > 1) return;
      notifyPromptStarted();
      await new Promise(() => {});
    },
    async steer() {},
    async followUp() {},
    async abort() {},
    async getState() { return state; },
    async getMessages() { return { messages: [] }; },
    async getSessionStats() { return {}; },
    async getAvailableModels() { return { models: [] }; },
    async setModel() { throw new Error("Unsupported"); },
    async cycleModel() { return null; },
    async setThinkingLevel() {},
    async cycleThinkingLevel() { return null; },
    respondToExtensionUI() {},
  };
  const backendFactory = (options) => new PiRpcBackend(options, (optionsForRpc) => {
    rpcOptions = optionsForRpc;
    return rpc;
  });
  const controller = new SubagentSessionController({ ui: {} }, {
    args: [],
    cwd: "/tmp",
    mode: "fresh",
    initialPrompt: "",
    scopedModels: [],
  }, backendFactory);
  const abort = new AbortController();
  const pending = controller.promptAndWait("Wait forever", abort.signal);
  await promptStarted;
  abort.abort(new Error("Parent prompt cancelled"));
  await assert.rejects(pending, /Parent prompt cancelled/);
  assert.equal(controller.state.busy, false);
  assert.equal(await controller.submit("Retry from panel"), true);
  assert.equal(promptCalls, 2);
  await controller.stop();
});

test("PiRpcBackend bounds retained full completions and clears them on stop", async () => {
  const { backend, events, emit } = makePiBackend({ state: { thinkingLevel: "off", isStreaming: false, isCompacting: false } });
  for (let index = 0; index <= MAX_RETAINED_RUN_COMPLETIONS; index++) {
    emit({ type: "agent_start" });
    emit({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: `full completion ${index}` }],
        stopReason: "stop",
      },
    });
    emit({ type: "agent_settled" });
  }
  const runs = events.filter((event) => event.type === "run_started").map((event) => event.run);
  assert.equal(runs.length, MAX_RETAINED_RUN_COMPLETIONS + 1);
  assert.equal(await backend.getRunCompletion(runs[0]), undefined);
  assert.equal((await backend.getRunCompletion(runs.at(-1))).text, `full completion ${MAX_RETAINED_RUN_COMPLETIONS}`);
  await backend.stop();
  assert.equal(await backend.getRunCompletion(runs.at(-1)), undefined);
});

test("PiRpcBackend caps retained full completion bytes with a session notice", async () => {
  const response = "x".repeat(MAX_RETAINED_RUN_COMPLETION_BYTES + 10_000);
  const { backend, events, emit } = makePiBackend({ state: { thinkingLevel: "off", isStreaming: false, isCompacting: false } });
  emit({ type: "agent_start" });
  const run = events[0].run;
  emit({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: response }], stopReason: "stop" },
  });
  const completion = await backend.getRunCompletion(run);
  assert.equal(completion?.truncated, true);
  assert.ok(Buffer.byteLength(completion?.text ?? "", "utf8") <= MAX_RETAINED_RUN_COMPLETION_BYTES);
  assert.ok(completion?.text.endsWith(RUN_COMPLETION_TRUNCATION_NOTICE));
  await backend.stop();
});

test("PiRpcBackend returns a full final response through the controller completion lookup", async () => {
  const fullResponse = "full-response-".repeat(10_000);
  const state = { thinkingLevel: "off", isStreaming: false, isCompacting: false };
  let rpcOptions;
  const rpc = {
    async start() {},
    async stop() {},
    getStderr() { return ""; },
    async prompt() {
      state.isStreaming = true;
      rpcOptions.onOutput({ type: "agent_start" });
      rpcOptions.onOutput({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: fullResponse }],
          stopReason: "stop",
        },
      });
      state.isStreaming = false;
      rpcOptions.onOutput({ type: "agent_settled" });
    },
    async steer() {},
    async followUp() {},
    async abort() {},
    async getState() { return state; },
    async getMessages() { return { messages: [] }; },
    async getSessionStats() { return {}; },
    async getAvailableModels() { return { models: [] }; },
    async setModel() { throw new Error("Unsupported"); },
    async cycleModel() { return null; },
    async setThinkingLevel() {},
    async cycleThinkingLevel() { return null; },
    respondToExtensionUI() {},
  };
  const backendFactory = (options) => new PiRpcBackend(options, (optionsForRpc) => {
    rpcOptions = optionsForRpc;
    return rpc;
  });
  const controller = new SubagentSessionController({ ui: {} }, {
    args: [],
    cwd: "/tmp",
    mode: "fresh",
    initialPrompt: "",
    scopedModels: [],
  }, backendFactory);

  const completion = await controller.promptAndWait("Return a complete response");
  assert.equal(completion.text, fullResponse);
  assert.equal(controller.latestSettledAssistantText, fullResponse);
  assert.equal(controller.returnText(), fullResponse);
  const panelItem = controller.state.items.find((item) => item.kind === "assistant");
  assert.equal(panelItem?.kind, "assistant");
  assert.ok(panelItem.text.length <= MAX_NORMALIZED_MESSAGE_TEXT_CHARS);
  assert.ok(panelItem.text.length < fullResponse.length);
  assert.equal(controller.state.lastCompletedAssistantText, fullResponse);
  await controller.stop();
});

test("PiRpcBackend preserves boolean provider cost metadata in history, messages, and compaction", async () => {
  for (const flag of [true, false, undefined, "true", 1, null]) {
    const cost = { total: 0.25, ...(flag === undefined ? {} : { totalFromProvider: flag }) };
    const message = { role: "assistant", content: "Done", stopReason: "stop", usage: { cost } };
    const { backend, events, emit } = makePiBackend({ messages: [message] });
    emit({ type: "agent_start" });
    emit({ type: "message_end", message });
    emit({ type: "compaction_end", result: { usage: { cost } } });
    const history = await backend.getHistory();
    const costs = [history[0].usage.cost, events[1].message.usage.cost, events[2].usage.cost];
    for (const parsed of costs) {
      assert.equal(parsed.total, 0.25);
      assert.equal(parsed.totalFromProvider, typeof flag === "boolean" ? flag : undefined);
      assert.equal(Object.hasOwn(parsed, "totalFromProvider"), typeof flag === "boolean");
    }
    await backend.stop();
  }
});

test("a transport retry delivers its recorded report without another prompt", async () => {
  for (const withReport of [true, false]) {
    let prompts = 0;
    const report = makeReport("Recovered UTF-8: café 😀");
    const controller = new SubagentSessionController({ ui: {} }, {
      args: [], cwd: "/tmp", mode: "fresh", initialPrompt: "", scopedModels: [],
    }, (callbacks) => makePiBackend({
      messages: [], eventSink: callbacks.onEvent,
      state: { thinkingLevel: "off", isStreaming: false, isCompacting: false },
      onPrompt(_message, emit) {
        prompts++;
        emit({ type: "agent_start" });
        emit({ type: "message_end", message: { role: "assistant", content: "", stopReason: "error", errorMessage: "stream disconnected" } });
        emit({ type: "agent_end", willRetry: true });
        emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 0, errorMessage: "stream disconnected" });
        emit({ type: "agent_start" });
        if (withReport) {
          emit({ type: "message_end", message: { role: "assistant", content: [], stopReason: "toolUse" } });
          emitReport(emit, report);
        }
        emit({ type: "auto_retry_end", success: withReport, ...(withReport ? {} : { finalError: "stream disconnected" }) });
        emit({ type: "agent_settled" });
      },
    }).backend);
    try {
      if (withReport) {
        const completion = await controller.promptAndWait("Finish the assigned request");
        assert.deepEqual(completion.report, report);
        assert.equal(controller.returnText(), report.result);
      } else {
        await assert.rejects(controller.promptAndWait("Finish the assigned request"), /stream disconnected/);
        assert.equal(controller.returnText(), undefined);
      }
      assert.equal(prompts, 1);
    } finally {
      await controller.stop();
    }
  }
});

test("PiRpcBackend forwards cache refresh usage without creating an idle run", () => {
  const { events, emit } = makePiBackend();
  const manager = SessionManager.inMemory("/tmp");
  const usage = { input: 2, output: 0, cacheRead: 10, cacheWrite: 0, totalTokens: 12,
    cost: { input: 0.01, output: 0, cacheRead: 0.02, cacheWrite: 0, total: 0.03, totalFromProvider: true } };
  const entry = manager.appendUsage("cache_warm", "test", "model", usage);
  emit({ type: "entry_appended", entry });
  assert.deepEqual(events, [{ type: "cache_warmed", usage }]);
  emit({ type: "agent_start" });
  const run = events[1].run;
  emit({ type: "entry_appended", entry: manager.appendUsage("cache_warm", "test", "model", usage) });
  assert.deepEqual(events[2], { type: "cache_warmed", run, usage });
  emit({ type: "agent_settled" });
  emit({ type: "entry_appended", entry: manager.appendUsage("cache_warm", "test", "model", usage) });
  assert.deepEqual(events.at(-1), { type: "cache_warmed", usage });
  assert.equal(events.filter((event) => event.type === "run_started").length, 1);
  assert.deepEqual(manager.buildSessionContext().messages, [], "usage entries do not enter model context");
});

test("PiRpcBackend ignores other entries and invalid cache refresh usage", () => {
  const { events, emit } = makePiBackend();
  for (const entry of [undefined, null, [], {}, { type: "custom", kind: "cache_warm", usage: {} },
    { type: "usage", kind: "other", usage: {} }, { type: "usage", kind: "cache_warm", usage: null }]) {
    emit({ type: "entry_appended", entry });
  }
  assert.deepEqual(events, []);
  emit({ type: "entry_appended", entry: { type: "usage", kind: "cache_warm", usage: {
    input: Infinity, output: "4", cost: { total: NaN, totalFromProvider: "true" },
  } } });
  assert.deepEqual(events[0].usage, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
});

test("a later report in the same unsettled run replaces the earlier report", async () => {
  const { backend, events, emit } = makePiBackend();
  emit({ type: "agent_start" });
  const run = events[0].run;
  const first = makeReport("First full report");
  emitReport(emit, first, { id: "first" });
  emit({ type: "message_start", message: { role: "user", content: "Correct the report" } });
  const corrected = makeReport("Corrected full report");
  emitReport(emit, corrected, { id: "corrected" });
  emit({ type: "agent_settled" });
  assert.deepEqual((await backend.getRunCompletion(run)).report, corrected);
  assert.notDeepEqual((await backend.getRunCompletion(run)).report, first);
});
