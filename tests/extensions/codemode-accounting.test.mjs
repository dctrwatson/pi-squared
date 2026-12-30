import assert from "node:assert/strict";
import test from "node:test";
import { registerCodemodeAccounting } from "../../extensions/agent-tools/codemode-accounting.ts";

function fixture(options) {
  const handlers = new Map();
  const tracker = registerCodemodeAccounting({ on(name, handler) { handlers.set(name, handler); } }, options);
  const starts = new Set();
  const emit = (name, event) => {
    if (name === "tool_execution_start") starts.add(event.toolCallId);
    if (name === "tool_execution_end" && event.parentToolCallId && !starts.has(event.toolCallId)) {
      starts.add(event.toolCallId);
      handlers.get("tool_execution_start")?.(event);
    }
    return handlers.get(name)?.(event);
  };
  emit("tool_execution_start", { toolName: "codemode", toolCallId: "parent" });
  const finish = (isError = false) => emit("tool_result", { toolName: "codemode", toolCallId: "parent", content: [], details: { preserved: true }, isError });
  return { emit, finish, tracker };
}

test("accounting preserves executed, rejected and cancelled IDs on successful and failed scripts", () => {
  for (const failed of [false, true]) {
    const f = fixture();
    for (const [id, durationMs, isError] of [[1, undefined, true], [2, 0, false], [3, 12, true]]) {
      f.emit("tool_execution_end", { parentToolCallId: "parent", toolCallId: `parent/${id}`, toolName: "query", durationMs, isError });
    }
    const result = f.finish(failed);
    assert.equal(result.details.preserved, true);
    assert.deepEqual(result.details.call_accounting, {
      scope: "native_tool_execution", backend_dispatch: "not_tracked",
      calls: [
        { tool_call_id: "parent/1", tool: "query", executed: false, is_error: true, state: "finished" },
        { tool_call_id: "parent/2", tool: "query", executed: true, is_error: false, state: "finished" },
        { tool_call_id: "parent/3", tool: "query", executed: true, is_error: true, state: "finished" },
      ], usage: { tool_executions: 2, rejected_before_execution: 1 }, omitted_calls: 0, unfinished_calls: 0, complete: true,
    });
    assert.match(result.content[0].text, /parent\/3/);
    assert.equal(f.finish(), undefined);
  }
});

test("only explicit host admissions count against a script budget, including blocked and unfinished calls", () => {
  const { emit, finish, tracker } = fixture({ trackBudgetAdmissions: true });
  emit("tool_execution_start", { toolName: "codemode", toolCallId: "sibling" });
  const local = { parentToolCallId: "sibling", toolName: "local", toolCallId: "sibling/1" };
  const refused = { parentToolCallId: "parent", toolName: "query", toolCallId: "parent/1" };
  const pending = { ...refused, toolCallId: "parent/2" };
  for (const event of [local, refused, pending]) emit("tool_execution_start", event);
  tracker.recordBudgetAdmission({ toolCallId: "direct" });
  tracker.recordBudgetAdmission(refused);
  tracker.recordBudgetAdmission(pending);
  emit("tool_execution_end", { ...refused, isError: true });
  emit("tool_execution_end", { ...local, durationMs: 0, isError: false });
  const result = finish(true);
  tracker.recordBudgetAdmission(pending);
  const index = result.details.call_accounting;
  assert.equal(index.complete, false);
  assert.deepEqual(index.usage, { tool_executions: 0, rejected_before_execution: 1, execution_unknown: 1, budget_admissions: 2 });
  assert.equal(index.backend_dispatch, "not_tracked");
  assert.deepEqual(JSON.parse(result.content[0].text.split("Nested calls (JSON):\n")[1]), index);
  const sibling = emit("tool_result", { toolName: "codemode", toolCallId: "sibling", content: [], isError: false });
  assert.deepEqual(sibling.details.call_accounting.usage, { tool_executions: 1, rejected_before_execution: 0, budget_admissions: 0 });
});

test("accounting keeps the script Output suffix parseable without a consumer change", () => {
  const f = fixture();
  f.emit("tool_execution_end", { parentToolCallId: "parent", toolCallId: "parent/1", toolName: "query", durationMs: 0, isError: false });
  const output = JSON.stringify({ value: "literal λ", request: "exact input" });
  const result = f.emit("tool_result", { toolName: "codemode", toolCallId: "parent", content: [{ type: "text", text: `Script completed in 1ms\n\nOutput:\n${output}` }], details: {}, isError: false });
  const text = result.content.map(part => part.text).join("\n");
  assert.deepEqual(JSON.parse(text.split("Output:\n").at(-1)), JSON.parse(output));
  assert.ok(text.indexOf("Nested calls (JSON):") < text.indexOf("Output:\n"));
  assert.ok(text.startsWith("Script completed"));
});

test("accounting is bounded and ignores late or foreign results", () => {
  const f = fixture();
  f.emit("tool_execution_end", { parentToolCallId: "foreign", toolCallId: "foreign/1", toolName: "query", durationMs: 2 });
  for (let i = 0; i < 140; i++) f.emit("tool_execution_end", { parentToolCallId: "parent", toolCallId: `parent/${i}`, toolName: "query", durationMs: 1, isError: false });
  const result = f.finish().details.call_accounting;
  assert.equal(result.calls.length, 128);
  assert.equal(result.usage.tool_executions, 140);
  assert.equal(result.omitted_calls, 12);
  assert.equal(result.complete, false);
});

test("real Pi codemode accounts for validation refusal and completed calls on either outcome", async (t) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { InMemoryCredentialStore, fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const { DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, createAgentSession } = await import("@earendil-works/pi-coding-agent");
  const { createCodemodeExtension } = await import("../../node_modules/@earendil-works/pi-coding-agent/dist/extensions/codemode/index.js");
  const { Type } = await import("typebox");
  const cwd = await mkdtemp(join(tmpdir(), "accounting-native-"));
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, defaultTools: ["+codemode"], codemode: { mode: "only" } });
  let executed = 0;
  let cancelled = 0;
  let releaseAbort;
  let finishUnwind;
  let unwound;
  let blockRoot = false;
  const nativeOrder = [];
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir: join(cwd, "agent"), settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    systemPrompt: "", appendSystemPrompt: [], additionalExtensionPaths: ["builtin:codemode"],
    extensionFactories: [
      { name: "codemode", builtin: true, factory: createCodemodeExtension({ models: false }) },
      (pi) => {
        registerCodemodeAccounting(pi);
        pi.on("tool_execution_start", (event) => nativeOrder.push(event.parentToolCallId ? "nested" : "root"));
        pi.on("tool_call", (event) => {
          if (blockRoot && event.toolName === "codemode") return { block: true, reason: "offline root refusal" };
        });
        pi.registerTool({ name: "accounted", label: "accounted", description: "Offline value", parameters: Type.Object({ value: Type.Integer() }),
          async execute(_id, input, signal, onUpdate) {
            executed++;
            if (input.value === 3 || input.value === 4) {
              if (input.value === 4) onUpdate({ content: [{ type: "text", text: "admitted" }], details: {} });
              try {
                await new Promise((_resolve, reject) => {
                  const abort = () => { releaseAbort = () => reject(new Error("delayed abort settlement")); };
                  if (signal.aborted) abort();
                  else signal.addEventListener("abort", abort, { once: true });
                });
              } finally { finishUnwind(); }
            }
            if (input.value === 2) {
              await new Promise((_resolve, reject) => {
                const abort = () => { cancelled++; reject(new Error("offline call cancelled")); };
                if (signal.aborted) abort();
                else signal.addEventListener("abort", abort, { once: true });
              });
            }
            return { content: [{ type: "text", text: "ok" }], details: {} };
          },
        });
      },
    ],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const provider = fauxProvider({ provider: "accounting-offline" });
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(provider.provider);
  const { session } = await createAgentSession({ cwd, agentDir: join(cwd, "agent"), resourceLoader, settingsManager, modelRuntime, sessionManager: SessionManager.inMemory(cwd), model: provider.getModel() });
  t.after(async () => { session.dispose(); await rm(cwd, { recursive: true, force: true }); });
  const errors = [];
  await session.bindExtensions({ mode: "print", onError: (error) => errors.push(error) });
  // Both refusals emit a root end but no root tool_result. Neither may consume the eight-parent cap.
  for (const blocked of [false, true]) {
    blockRoot = blocked;
    for (let i = 0; i < 8; i++) {
      provider.setResponses([
        fauxAssistantMessage(fauxToolCall("codemode", blocked ? { code: "return 1;" } : {}), { stopReason: "toolUse" }),
        fauxAssistantMessage("done"),
      ]);
      await session.prompt("Reject this offline root before execution");
      const refused = session.messages.findLast((message) => message.role === "toolResult" && message.toolName === "codemode");
      assert.equal(refused.isError, true);
    }
  }
  blockRoot = false;
  for (const failed of [false, true]) {
    const code = `await Promise.allSettled([tools.accounted({value: "not-an-integer"}), tools.accounted({value: 1})]); ${failed ? 'throw new Error("after live call");' : 'return "done";'}`;
    provider.setResponses([fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
    await session.prompt("Run the offline accounting test");
    const result = session.messages.findLast((message) => message.role === "toolResult" && message.toolName === "codemode");
    assert.equal(result.isError, failed);
    assert.ok(result.details.call_accounting, JSON.stringify(result));
    assert.deepEqual(result.details.call_accounting.usage, { tool_executions: 1, rejected_before_execution: 1 });
    assert.equal(result.details.call_accounting.calls.length, 2);
    assert.equal(new Set(result.details.call_accounting.calls.map((call) => call.tool_call_id)).size, 2);
  }
  assert.equal(executed, 2);
  provider.setResponses([
    fauxAssistantMessage(fauxToolCall("codemode", { code: 'tools.accounted({value: 2}); await tools.accounted({value: 1}); return "complete with unawaited sibling";' }), { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  await session.prompt("Cancel the offline unawaited sibling");
  const cancelledResult = session.messages.findLast((message) => message.role === "toolResult" && message.toolName === "codemode");
  assert.equal(cancelled, 1);
  assert.equal(executed, 4);
  assert.deepEqual(cancelledResult.details.call_accounting.usage, { tool_executions: 2, rejected_before_execution: 0 });
  assert.equal(cancelledResult.details.call_accounting.calls.length, 2);
  assert.equal(cancelledResult.details.call_accounting.calls.filter((call) => call.executed && call.is_error).length, 1);
  for (const value of [3, 4]) {
    releaseAbort = undefined;
    unwound = new Promise((resolve) => { finishUnwind = resolve; });
    provider.setResponses([
      fauxAssistantMessage(fauxToolCall("codemode", { code: `tools.accounted({value: ${value}}); await tools.accounted({value: 1}); return "leave slow unwinding sibling";` }), { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);
    await session.prompt("Record an offline call whose abort has not settled");
    const slow = session.messages.findLast((message) => message.role === "toolResult" && message.toolName === "codemode");
    const accounting = structuredClone(slow.details.call_accounting);
    assert.equal(typeof releaseAbort, "function");
    assert.equal(accounting.calls.length, 2);
    assert.equal(accounting.complete, false);
    assert.equal(accounting.unfinished_calls, 1);
    const unfinished = accounting.calls.find((call) => call.state === "unfinished");
    assert.ok(unfinished);
    assert.equal(unfinished.executed, value === 4 ? true : null, "only an execution update proves pending execution");
    assert.equal(unfinished.is_error, null);
    assert.deepEqual(accounting.usage, value === 4
      ? { tool_executions: 2, rejected_before_execution: 0 }
      : { tool_executions: 1, rejected_before_execution: 0, execution_unknown: 1 });
    releaseAbort();
    await unwound;
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(slow.details.call_accounting, accounting, "late settlement cannot mutate a published index");
  }
  const beforeBatch = session.messages.length;
  nativeOrder.length = 0;
  provider.setResponses([
    fauxAssistantMessage(Array.from({ length: 9 }, () => fauxToolCall("codemode", { code: 'return await tools.accounted({value: 1});' })), { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  await session.prompt("Run nine offline roots in one native parallel batch");
  const batch = session.messages.slice(beforeBatch).filter((message) => message.role === "toolResult" && message.toolName === "codemode");
  assert.equal(batch.length, 9);
  assert.ok(nativeOrder.indexOf("nested") >= 9, "native preflight starts every root before nested calls");
  for (const result of batch) {
    assert.equal(result.details.call_accounting.complete, true);
    assert.equal(result.details.call_accounting.calls.length, 1);
    assert.equal(result.details.call_accounting.scope, "native_tool_execution");
    assert.equal(result.details.call_accounting.backend_dispatch, "not_tracked");
    assert.ok(result.content.some((part) => part.text?.includes('"backend_dispatch":"not_tracked"')));
  }
  assert.deepEqual(errors, []);
});

test("a pending execution update does not prove completion or backend dispatch", () => {
  for (const updated of [false, true]) {
    const f = fixture();
    const event = { parentToolCallId: "parent", toolCallId: "parent/1", toolName: "slow" };
    f.emit("tool_execution_start", event);
    if (updated) f.emit("tool_execution_update", { ...event, partialResult: { content: [], details: {} } });
    const accounting = f.finish().details.call_accounting;
    assert.deepEqual(accounting.calls, [{ tool_call_id: "parent/1", tool: "slow", executed: updated ? true : null, is_error: null, state: "unfinished" }]);
    assert.equal(accounting.complete, false);
    assert.equal(accounting.unfinished_calls, 1);
    assert.equal(accounting.usage.tool_executions, updated ? 1 : 0);
    assert.equal(accounting.usage.rejected_before_execution, 0);
    assert.equal(accounting.usage.execution_unknown ?? 0, updated ? 0 : 1);
    assert.equal(accounting.backend_dispatch, "not_tracked");
  }
});

test("root abort ends without results release parent buffers", () => {
  const f = fixture();
  f.emit("tool_execution_end", { toolName: "codemode", toolCallId: "parent", isError: true });
  for (let i = 0; i < 8; i++) {
    f.emit("tool_execution_start", { toolName: "codemode", toolCallId: `aborted-${i}` });
    f.emit("tool_execution_end", { toolName: "codemode", toolCallId: `aborted-${i}`, isError: true });
  }
  f.emit("tool_execution_start", { toolName: "codemode", toolCallId: "parent" });
  f.emit("tool_execution_end", { parentToolCallId: "parent", toolName: "query", toolCallId: "parent/1", durationMs: 0, isError: false });
  assert.equal(f.finish().details.call_accounting.usage.tool_executions, 1);
});

for (const overlapping of [false, true]) {
  test(`twelve preflight roots retain either full accounting or explicit capacity omission (overlapping=${overlapping})`, () => {
    const f = fixture({ trackBudgetAdmissions: true });
    const roots = Array.from({ length: 12 }, (_, i) => `root-${i}`);
    for (const id of roots) f.emit("tool_execution_start", { toolName: "codemode", toolCallId: id });
    const nested = (id) => ({ parentToolCallId: id, toolName: "query", toolCallId: `${id}/1` });
    if (overlapping) for (const id of roots) f.emit("tool_execution_start", nested(id));
    for (const [i, id] of roots.entries()) {
      if (!overlapping) f.emit("tool_execution_start", nested(id));
      f.emit("tool_execution_end", { ...nested(id), durationMs: 0, isError: false });
      const result = f.emit("tool_result", { toolName: "codemode", toolCallId: id, content: [{ type: "text", text: 'Output:\n{"value":1}' }], details: {}, isError: false });
      assert.ok(result, `root ${id} cannot silently lose accounting`);
      const index = result.details.call_accounting;
      assert.equal(index.scope, "native_tool_execution");
      assert.equal(index.backend_dispatch, "not_tracked");
      if (overlapping && i >= 8) {
        assert.equal(index.complete, false);
        assert.equal(index.reason, "parent-capacity");
        assert.equal(index.usage.tool_executions, null);
        assert.equal(index.usage.budget_admissions, null);
        assert.equal(index.omitted_calls, null);
        assert.ok(Buffer.byteLength(result.content[0].text) < 1024);
      } else {
        assert.equal(index.complete, true);
        assert.equal(index.calls.length, 1);
      }
      assert.deepEqual(JSON.parse(result.content[0].text.split("Output:\n").at(-1)), { value: 1 });
    }
  });
}

test("capacity-refused and rejected roots clean up without admitting a partial prefix", () => {
  const f = fixture();
  for (let i = 0; i < 9; i++) {
    f.emit("tool_execution_start", { toolName: "codemode", toolCallId: `root-${i}` });
    f.emit("tool_execution_start", { parentToolCallId: `root-${i}`, toolName: "query", toolCallId: `root-${i}/1` });
  }
  for (let i = 0; i < 8; i++) f.emit("tool_execution_end", { toolName: "codemode", toolCallId: `root-${i}`, isError: true });
  // The ninth root lost its first start. Free capacity must not certify a later suffix.
  f.emit("tool_execution_start", { parentToolCallId: "root-8", toolName: "query", toolCallId: "root-8/2" });
  const omitted = f.emit("tool_result", { toolName: "codemode", toolCallId: "root-8", content: [], details: {}, isError: false });
  assert.equal(omitted.details.call_accounting.reason, "parent-capacity");
  f.emit("tool_execution_start", { toolName: "codemode", toolCallId: "new-root" });
  f.emit("tool_execution_end", { parentToolCallId: "new-root", toolName: "query", toolCallId: "new-root/1", durationMs: 0, isError: false });
  const admitted = f.emit("tool_result", { toolName: "codemode", toolCallId: "new-root", content: [], details: {}, isError: false });
  assert.equal(admitted.details.call_accounting.complete, true);
});

test("unbounded native batch sizes do not require an unbounded root identity set", () => {
  const handlers = new Map();
  registerCodemodeAccounting({ on(name, handler) { handlers.set(name, handler); } });
  for (let i = 0; i < 128000; i++) handlers.get("tool_execution_start")({ toolName: "codemode", toolCallId: `root-${i}` });
  const result = handlers.get("tool_result")({ toolName: "codemode", toolCallId: "root-127999", content: [], details: {}, isError: false });
  const index = result.details.call_accounting;
  assert.equal(index.complete, false);
  assert.equal(index.reason, "parent-tracking-capacity");
  assert.equal(index.usage.tool_executions, null);
  assert.ok(Buffer.byteLength(JSON.stringify(index)) < 512);
  handlers.get("session_start")();
});
