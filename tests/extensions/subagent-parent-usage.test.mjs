import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { InMemoryCredentialStore, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { PiRpcBackend } from "../../extensions/subagents/pi-backend.ts";
import { PersistentSubagentRegistry } from "../../extensions/subagents/registry.ts";

const usage = {
  input: 6, output: 3, cacheRead: 2, cacheWrite: 1, totalTokens: 12,
  cacheWrite1h: 1, reasoning: 0, imageOutput: 1,
  cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0.5, total: 7, totalFromProvider: true },
};
const zeroUsage = {
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(provider, model, timestamp, options = {}) {
  return { role: "assistant", provider, model, timestamp, content: [], stopReason: "stop", usage, ...options };
}

function backendHarness(calls, { history = [], onAbort, onPrompt } = {}) {
  return (options) => new PiRpcBackend(options, (rpcOptions) => {
    const emit = (output) => rpcOptions.onOutput(structuredClone(output));
    let begin;
    const prompted = new Promise((resolve) => { begin = resolve; });
    calls.push({ options, emit, prompted });
    return {
      async start() {}, async stop() {}, getStderr() { return ""; },
      async getMessages() { return { messages: history }; },
      async getState() { return { model: { provider: "configured", id: "configured-model" } }; },
      async getSessionStats() { return { tokens: { input: 500 }, cost: 80 }; },
      async prompt(text) { emit({ type: "agent_start" }); begin(); await onPrompt?.(text, emit); },
      async abort() { onAbort?.(emit); },
    };
  });
}

async function tempRoot(t) {
  const root = await mkdtemp(join(tmpdir(), "pi-subagent-usage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function offlineSession(t, cwd, extensionFactories = []) {
  const settingsManager = SettingsManager.inMemory({ defaultTools: [], compaction: { enabled: false }, retry: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: join(cwd, "agent"), settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    systemPrompt: "", appendSystemPrompt: [], extensionFactories });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const provider = fauxProvider({ provider: "usage-offline" });
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null,
    allowModelNetwork: false, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(provider.provider);
  const manager = SessionManager.create(cwd, join(cwd, "sessions"));
  const { session } = await createAgentSession({ cwd, agentDir: join(cwd, "agent"), resourceLoader, settingsManager,
    modelRuntime, sessionManager: manager, model: provider.getModel() });
  t.after(() => session.dispose());
  await session.bindExtensions({ mode: "rpc" });
  return { session, manager, provider };
}

async function promptStarted(calls, index) {
  for (let attempt = 0; calls.length <= index && attempt < 500; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.ok(calls[index], "The child backend must start");
  await calls[index].prompted;
  return calls[index];
}

function emitTurn(emit, message) {
  emit({ type: "turn_start" });
  const partial = { ...message, usage: zeroUsage };
  emit({ type: "message_start", message: partial });
  emit({ type: "message_update", usage: message.usage });
  emit({ type: "message_end", message });
  // Repeated completion, repeated pair within this turn, and the overlapping turn aggregate.
  emit({ type: "message_end", message });
  emit({ type: "message_start", message: partial });
  emit({ type: "message_end", message });
  emit({ type: "turn_end", message });
}

function recorded(manager) {
  return manager.getEntries().filter((entry) => entry.type === "usage")
    .map(({ kind, provider, model, usage }) => ({ kind, provider, model, usage }));
}

function subagentRecord(provider, model, observed = usage) {
  return { kind: "subagent", provider, model, usage: observed };
}

test("parent Pi totals include only new attributed child usage, including abort and background work", { timeout: 10000 }, async (t) => {
  const cwd = await tempRoot(t);
  const calls = [];
  const history = assistant("old-provider", "old-model", 1);
  const first = assistant("routed-provider", "requested-alias", 2, { responseModel: "served-model" });
  const retry = assistant("retry-provider", "retry-model", 2, { stopReason: "error" });
  const aborted = assistant("abort-provider", "abort-model", 4, { stopReason: "aborted" });
  const warmUsage = { ...usage, cost: { ...usage.cost, total: 3, totalFromProvider: false } };
  const cacheEntry = { type: "usage", id: "cache-1", kind: "cache_warm", provider: "cache-provider", model: "warm-model", usage: warmUsage };
  let registry;
  let context;
  let liveAbort = true;
  let canAppendUsage;
  const { session, manager, provider } = await offlineSession(t, cwd, [(pi) => {
    canAppendUsage = typeof pi.appendUsage === "function";
    registry = new PersistentSubagentRegistry(pi, backendHarness(calls, { history: [history], onAbort(emit) {
      if (!liveAbort) return;
      liveAbort = false;
      emit({ type: "message_end", message: aborted });
      emit({ type: "agent_settled", aborted: true });
    } }));
    pi.on("session_start", (_event, ctx) => { context = ctx; registry.restore(ctx); });
  }]);
  if (!canAppendUsage) return t.skip("Pi before 1.8 cannot append usage from extensions");
  provider.setResponses([fauxAssistantMessage("Parent baseline")]);
  await session.prompt("Record the parent baseline.");
  const baselineStats = session.getSessionStats();
  const baselineMessages = manager.buildSessionProjection().messages;
  const child = registry.create(context, { mode: "fresh", name: "accounted", purpose: "Check accounting" });
  const run = registry.startPrompt(context, child.id, "Run without a waiting caller");
  const { emit } = await promptStarted(calls, 0);
  assert.deepEqual(recorded(manager), []);
  emit({ type: "message_end", message: history });
  emitTurn(emit, first);
  emit({ type: "agent_end", messages: [history, first], willRetry: true });
  emit({ type: "agent_start" });
  emitTurn(emit, retry);
  emitTurn(emit, assistant("missing-provider-usage", "incomplete", 3, { usage: { input: 99 } }));
  emitTurn(emit, assistant(undefined, "unattributed", 3));
  emit({ type: "compaction_end", result: { usage } });
  emit({ type: "entry_appended", entry: { ...cacheEntry, type: "compaction" } });
  emit({ type: "entry_appended", entry: { ...cacheEntry, type: "message", message: first } });
  emit({ type: "entry_appended", entry: cacheEntry });
  emit({ type: "entry_appended", entry: cacheEntry });
  emit({ type: "turn_start" });
  emit({ type: "message_start", message: { ...aborted, usage: zeroUsage } });
  emit({ type: "message_end", message: first });
  assert.equal((await registry.cancel(run.id)).state, "cancelled");
  emit({ type: "entry_appended", entry: { ...cacheEntry, id: "closed" } });
  const expected = [subagentRecord("routed-provider", "served-model"), subagentRecord("retry-provider", "retry-model"),
    subagentRecord("cache-provider", "warm-model", warmUsage), subagentRecord("abort-provider", "abort-model")];
  assert.deepEqual(recorded(manager), expected);
  assert.equal(session.getSessionStats().tokens.total, baselineStats.tokens.total + 48);
  assert.equal(session.getSessionStats().cost, baselineStats.cost + 24);
  assert.deepEqual(manager.buildSessionProjection().messages, baselineMessages);
  assert.deepEqual(recorded(SessionManager.open(session.sessionFile)), expected);

  // Restore the same parent and hydrate a new controller. Neither action charges history.
  registry.restore(context);
  registry.startPrompt(context, child.id, "Resume the child");
  const resumed = await promptStarted(calls, 1);
  assert.deepEqual(recorded(manager), expected);
  resumed.emit({ type: "agent_settled" });
  resumed.emit({ type: "entry_appended", entry: { ...cacheEntry, id: "idle-cache" } });
  assert.deepEqual(recorded(manager), [...expected, subagentRecord("cache-provider", "warm-model", warmUsage)]);
  registry.restore(context);
  // Simulate late events from the former controller after the branch restored.
  resumed.emit({ type: "entry_appended", entry: { ...cacheEntry, id: "stale-owner" } });
  assert.equal(recorded(manager).length, 5);
  await registry.shutdown();
});

test("a parent API without appendUsage can launch and settle a child", { timeout: 10000 }, async (t) => {
  const cwd = await tempRoot(t);
  const calls = [];
  const sessionManager = SessionManager.create(cwd, join(cwd, "sessions"));
  const context = { cwd, sessionManager, scopedModels: [] };
  const registry = new PersistentSubagentRegistry({ appendEntry() {}, getThinkingLevel: () => "off" }, backendHarness(calls, {
    onPrompt(_text, emit) {
      emitTurn(emit, assistant("actual-provider", "actual-model", 1));
      emit({ type: "agent_settled" });
    },
  }));
  const child = registry.create(context, { mode: "fresh", purpose: "Check older Pi" });
  const run = registry.startPrompt(context, child.id, "Run on older Pi");
  const { options } = await promptStarted(calls, 0);
  assert.equal(options.onUsage, undefined);
  assert.equal((await registry.wait([run.id])).runs[0].completionIssue, "missing-report");
  assert.deepEqual(recorded(sessionManager), []);
  await registry.shutdown();
});

test("installed Pi emits the live turn boundary and finalized usage used by the adapter", { timeout: 10000 }, async (t) => {
  const cwd = await tempRoot(t);
  let childApi;
  const { session, provider } = await offlineSession(t, cwd, [(pi) => { childApi = pi; }]);
  const calls = [];
  const observed = [];
  const backend = backendHarness(calls, { onPrompt: (text) => session.prompt(text) })({
    cwd, args: [], onEvent() {}, onExit() {}, onUsage: (record) => observed.push(record),
  });
  session.subscribe(calls[0].emit);
  provider.setResponses([fauxAssistantMessage("Live response")]);
  await backend.start();
  await backend.prompt("Make a live request.");
  const message = session.messages.find((entry) => entry.role === "assistant");
  assert.ok(message.usage.totalTokens > 0);
  const expected = [
    { kind: "assistant", provider: message.provider, model: message.responseModel ?? message.model, usage: message.usage },
  ];
  if (typeof childApi.appendUsage === "function") {
    const separate = { kind: "external_operation", provider: "separate-provider", model: "separate-model", usage };
    childApi.appendUsage(separate);
    expected.push(separate);
  }
  assert.deepEqual(observed, expected);
  await backend.stop();
});
