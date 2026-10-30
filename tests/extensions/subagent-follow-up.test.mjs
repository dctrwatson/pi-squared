import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import subagents from "../../extensions/subagents/index.ts";

async function harness(t) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-subagent-follow-up-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const personaDirectory = join(cwd, "personas");
  await mkdir(personaDirectory);
  await writeFile(join(personaDirectory, "reviewer.md"), "---\nname: reviewer\ndescription: Review assigned work\n---\nReview only assigned work.\n");
  let sequence = 0;
  let nestedMode = "complete";
  const backendFactory = (callbacks) => ({
    runtime: "pi", displayName: "Offline Pi",
    capabilities: { extensionUi: false, steering: false, queuedFollowUp: false, modelControls: false,
      thinkingControls: false, sessionHistory: false, sessionFile: false, usage: false, toolOutput: false },
    async start() {}, async stop() {}, getDiagnostics: () => "",
    async getState() { return { connection: { runtime: "pi", id: "offline" }, thinkingLevel: "off", isStreaming: false, isCompacting: false }; },
    async prompt() {
      const run = { runtime: "pi", id: `offline-${++sequence}` };
      callbacks.onEvent({ type: "run_started", run });
      callbacks.onEvent({ type: "run_settled", run });
      return { run };
    },
    async getRunCompletion() { return { text: "Review findings", report: { outcome: "completed", summary: "Review complete", result: "Review findings" }, responseProduced: true, stopReason: "toolUse" }; },
  });
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, images: { autoResize: false }, defaultTools: [] });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: join(cwd, "agent"), settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    systemPrompt: "", appendSystemPrompt: [],
    extensionFactories: [(pi) => subagents(pi, { personaDirectory, backendFactory }), (pi) => {
      pi.registerTool({ name: "nested_subagent", label: "Nested subagent", description: "Call the subagent tool",
        parameters: Type.Object({}, { additionalProperties: true }),
        async execute(_id, input, signal, _update, ctx) {
          const outcome = await ctx.executeTool("subagent", input, { signal });
          if (nestedMode === "throw") throw new Error("Outer tool failed after the nested wait");
          if (nestedMode === "same-turn") {
            const followup = await ctx.executeTool("subagent", { action: "prompt", id: outcome.result.details.runs[0].childId, prompt: "Review the next change" }, { signal });
            return { ...followup.result, isError: followup.isError };
          }
          const content = nestedMode === "omit"
            ? [{ type: "text", text: "The report was not returned." }]
            : nestedMode === "json"
              ? [{ type: "text", text: JSON.stringify(outcome.result.content[0].text) }]
              : outcome.result.content;
          if (nestedMode === "image") content.push({ type: "image", mimeType: "IMAGE/PNG", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X5ioAAAAASUVORK5CYII=" });
          return { ...outcome.result, content, isError: outcome.isError };
        },
      });
      pi.on("tool_result", (event) => {
        if ((event.toolName === "nested_subagent" && nestedMode === "redact") ||
            (event.toolName === "subagent" && nestedMode === "direct-redact")) {
          return { content: [{ type: "text", text: "Report removed by a later hook." }] };
        }
      });
    }],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const provider = fauxProvider({ provider: "subagent-follow-up-offline" });
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null,
    allowModelNetwork: false, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(provider.provider);
  const { session } = await createAgentSession({ cwd, agentDir: join(cwd, "agent"), resourceLoader, settingsManager,
    modelRuntime, sessionManager: SessionManager.create(cwd, join(cwd, "sessions")), model: provider.getModel() });
  t.after(() => session.dispose());
  const errors = [];
  await session.bindExtensions({ mode: "print", onError: (error) => errors.push(error) });
  const call = async (toolName, input, expectedError = false) => {
    provider.setResponses([
      fauxAssistantMessage(fauxToolCall(toolName, input), { stopReason: "toolUse" }),
      fauxAssistantMessage("Received the tool result."),
    ]);
    await session.prompt("Execute the requested tool call.");
    assert.deepEqual(errors, []);
    const result = session.messages.findLast((message) => message.role === "toolResult");
    assert.equal(result.isError, expectedError, JSON.stringify(result));
    return result;
  };
  return { session, call, provider, prompts: () => sequence, setNestedMode(value) { nestedMode = value; } };
}

for (const toolName of ["subagent", "nested_subagent"]) {
  test(`offline SDK accepts a follow-up after a ${toolName} report`, async (t) => {
    const h = await harness(t);
    const first = await h.call(toolName, { action: "create", persona: "reviewer", prompt: "Review the assigned work", wait_for_result: true });
    assert.equal(first.details.ok, true, first.content[0].text);
    const next = await h.call(toolName, { action: "prompt", id: first.details.subagent.id, prompt: "Review the integration change", wait_for_result: true });
    assert.equal(next.details.ok, true, next.content[0].text);
    assert.equal(h.prompts(), 2);
  });
}

test("offline SDK restores a nested delivery receipt only with its saved outer result", async (t) => {
  const h = await harness(t);
  const first = await h.call("nested_subagent", { action: "create", persona: "reviewer", prompt: "Review the work", wait_for_result: true });
  const receivedLeaf = h.session.sessionManager.getLeafId();
  const receipt = h.session.sessionManager.getBranch().find((entry) => entry.type === "custom" && entry.customType === "subagent-result-delivery");
  assert.ok(receipt);
  assert.equal(JSON.stringify(receipt.data).includes("Review findings"), false);
  const request = { action: "prompt", id: first.details.subagent.id, prompt: "Review the integration", wait_for_result: true };
  h.session.sessionManager.branch(receipt.id);
  await h.session.reload();
  assert.equal((await h.call("subagent", request)).details.ok, false);
  h.session.sessionManager.branch(receivedLeaf);
  await h.session.reload();
  const next = await h.call("subagent", request);
  assert.equal(next.details.ok, true, next.content[0].text);
  assert.equal(h.prompts(), 2);
});

test("offline SDK rejects a wait and follow-up inside one nested call", async (t) => {
  const h = await harness(t);
  const first = await h.call("subagent", { action: "create", persona: "reviewer", prompt: "Review the work" });
  h.setNestedMode("same-turn");
  const result = await h.call("nested_subagent", { action: "wait", run_ids: [first.details.run_id] });
  assert.equal(result.details.ok, false, result.content[0].text);
  assert.match(result.content[0].text, /Read the previous report/);
  assert.equal(h.prompts(), 1);
});

test("offline SDK saves delivery evidence with the report text", async (t) => {
  const h = await harness(t);
  const first = await h.call("nested_subagent", { action: "create", persona: "reviewer", prompt: "Review the work", wait_for_result: true });
  const restored = SessionManager.open(h.session.sessionManager.getSessionFile());
  const receipt = restored.getBranch().find((entry) => entry.type === "custom" && entry.customType === "subagent-result-delivery");
  assert.ok(receipt.data.runIds.includes(first.details.runs[0].id));
  const result = restored.getBranch().find((entry) => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === receipt.data.toolCallId);
  assert.deepEqual(result.message.content, first.content);
});

test("offline SDK accepts report text when Pi normalizes a sibling image", async (t) => {
  const h = await harness(t);
  h.setNestedMode("image");
  const first = await h.call("nested_subagent", { action: "create", persona: "reviewer", prompt: "Review the work", wait_for_result: true });
  assert.equal(first.content.find((block) => block.type === "image").mimeType, "image/png");
  const next = await h.call("subagent", { action: "prompt", id: first.details.subagent.id, prompt: "Review the integration", wait_for_result: true });
  assert.equal(next.details.ok, true, next.content[0].text);
});

test("offline SDK rejects a direct report removed by a later hook", async (t) => {
  const h = await harness(t);
  const first = await h.call("subagent", { action: "create", persona: "reviewer", prompt: "Review the work" });
  h.setNestedMode("direct-redact");
  await h.call("subagent", { action: "wait", run_ids: [first.details.run_id] });
  h.setNestedMode("complete");
  const request = { action: "prompt", id: first.details.child_id, prompt: "Review the integration", wait_for_result: true };
  const unread = await h.call("subagent", request);
  assert.equal(unread.details.ok, false, unread.content[0].text);
  assert.equal(h.prompts(), 1);
  await h.call("subagent", { action: "wait", run_ids: [first.details.run_id] });
  assert.equal((await h.call("subagent", request)).details.ok, true);
});

test("offline SDK accepts a complete report returned as a JSON string", async (t) => {
  const h = await harness(t);
  h.setNestedMode("json");
  const first = await h.call("nested_subagent", { action: "create", persona: "reviewer", prompt: "Review the work", wait_for_result: true });
  const next = await h.call("subagent", { action: "prompt", id: first.details.subagent.id, prompt: "Review the integration", wait_for_result: true });
  assert.equal(next.details.ok, true, next.content[0].text);
  assert.equal(h.prompts(), 2);
});

for (const mode of ["omit", "throw", "redact"]) {
  test(`offline SDK rejects a nested wait whose outer result uses ${mode}`, async (t) => {
    const h = await harness(t);
    const first = await h.call("subagent", { action: "create", persona: "reviewer", prompt: "Review the work" });
    h.setNestedMode(mode);
    await h.call("nested_subagent", { action: "wait", run_ids: [first.details.run_id] }, mode === "throw");
    const request = { action: "prompt", id: first.details.child_id, prompt: "Review the integration", wait_for_result: true };
    const unread = await h.call("subagent", request);
    assert.equal(unread.details.ok, false, unread.content[0].text);
    assert.match(unread.content[0].text, /Read the previous report/);
    assert.equal(h.prompts(), 1);
    await h.call("subagent", { action: "wait", run_ids: [first.details.run_id] });
    assert.equal((await h.call("subagent", request)).details.ok, true);
  });
}

test("offline SDK rejects follow-up calls issued with an unread wait result", async (t) => {
  const h = await harness(t);
  const first = await h.call("subagent", { action: "create", persona: "reviewer", prompt: "Review the assigned work" });
  const childId = first.details.child_id;
  const runId = first.details.run_id;
  h.provider.setResponses([
    fauxAssistantMessage([
      fauxToolCall("subagent", { action: "wait", run_ids: [runId] }),
      fauxToolCall("subagent", { action: "prompt", id: childId, prompt: "Review the next change" }),
    ], { stopReason: "toolUse" }),
    fauxAssistantMessage("Read the previous report before continuing."),
  ]);
  await h.session.prompt("Wait and request follow-up work in one turn.");
  const result = h.session.messages.findLast((message) => message.role === "toolResult");
  assert.equal(result.details.ok, false, result.content[0].text);
  assert.equal(h.prompts(), 1);
  const next = await h.call("subagent", { action: "prompt", id: childId, prompt: "Review the next change", wait_for_result: true });
  assert.equal(next.details.ok, true, next.content[0].text);
  assert.equal(h.prompts(), 2);
});
