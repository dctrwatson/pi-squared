import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import subagents from "../../extensions/subagents/index.ts";
import { createCodemodeExtension } from "../../node_modules/@earendil-works/pi-coding-agent/dist/extensions/codemode/index.js";

async function harness(t, { holdRun = false, codemode = false, reportResult = "Review findings", reportOutcome = "completed", explicitDeliveryPersonas } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-subagent-follow-up-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const personaDirectory = join(cwd, "personas");
  await mkdir(personaDirectory);
  await writeFile(join(personaDirectory, "reviewer.md"), "---\nname: reviewer\ndescription: Review assigned work\n---\nReview only assigned work.\n");
  let sequence = 0;
  let nestedMode = "complete";
  const steered = [];
  const settleRun = new Map();
  const runStarted = new Map();
  const started = (index) => {
    if (!runStarted.has(index)) runStarted.set(index, Promise.withResolvers());
    return runStarted.get(index);
  };
  const joins = [];
  const joining = Promise.withResolvers();
  const backendFactory = (callbacks) => ({
    runtime: "pi", displayName: "Offline Pi",
    capabilities: { extensionUi: false, steering: true, queuedFollowUp: false, modelControls: false,
      thinkingControls: false, sessionHistory: false, sessionFile: false, usage: false, toolOutput: false },
    async start() {}, async stop() {}, getDiagnostics: () => "",
    async getState() { return { connection: { runtime: "pi", id: "offline" }, thinkingLevel: "off", isStreaming: false, isCompacting: false }; },
    async prompt() {
      const run = { runtime: "pi", id: `offline-${++sequence}` };
      callbacks.onEvent({ type: "run_started", run });
      const settle = () => callbacks.onEvent({ type: "run_settled", run });
      settleRun.set(sequence, settle);
      started(sequence).resolve();
      if (!holdRun) settle();
      return { run };
    },
    async steer(text) { steered.push(text); },
    async getRunCompletion(run) {
      const result = typeof reportResult === "function" ? reportResult(run) : reportResult;
      return {
        text: result,
        report: { outcome: reportOutcome, summary: "Review complete", result },
        responseProduced: true,
        stopReason: "toolUse",
      };
    },
  });
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, images: { autoResize: false }, defaultTools: codemode ? ["+codemode"] : [] });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: join(cwd, "agent"), settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    systemPrompt: "", appendSystemPrompt: [],
    additionalExtensionPaths: codemode ? ["builtin:codemode"] : [],
    extensionFactories: [...(codemode ? [{ name: "codemode", builtin: true, factory: createCodemodeExtension({ models: false }) }] : []), (pi) => subagents(pi, { personaDirectory, backendFactory, explicitDeliveryPersonas }), (pi) => {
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
  await session.bindExtensions({ mode: "tui", onError: (error) => errors.push(error), uiContext: {
    setStatus(key, value) {
      if (key === "subagent-join") {
        joins.push(value);
        if (value) joining.resolve();
      }
    },
  } });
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
  return { session, call, provider, errors, joins, steered, joining: joining.promise,
    prompts: () => sequence, started: (index) => started(index).promise, settle: (index = sequence) => settleRun.get(index)(),
    setNestedMode(value) { nestedMode = value; } };
}

for (const toolName of ["subagent", "nested_subagent"]) {
  test(`offline SDK accepts a follow-up after a ${toolName} report`, async (t) => {
    const h = await harness(t);
    const first = await h.call(toolName, { action: "create", persona: "reviewer", prompt: "Review the assigned work", delivery: "wait" });
    assert.equal(first.details.ok, true, first.content[0].text);
    const next = await h.call(toolName, { action: "prompt", id: first.details.subagent.id, prompt: "Review the integration change", delivery: "wait" });
    assert.equal(next.details.ok, true, next.content[0].text);
    assert.equal(h.prompts(), 2);
  });
}

test("offline SDK restores a nested delivery receipt only with its saved outer result", async (t) => {
  const h = await harness(t);
  const first = await h.call("nested_subagent", { action: "create", persona: "reviewer", prompt: "Review the work", delivery: "wait" });
  const receivedLeaf = h.session.sessionManager.getLeafId();
  const receipt = h.session.sessionManager.getBranch().find((entry) => entry.type === "custom" && entry.customType === "subagent-result-delivery");
  assert.ok(receipt);
  assert.equal(JSON.stringify(receipt.data).includes("Review findings"), false);
  const request = { action: "prompt", id: first.details.subagent.id, prompt: "Review the integration", delivery: "wait" };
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
  const first = await h.call("subagent", { action: "create", persona: "reviewer", prompt: "Review the work", delivery: "detached" });
  h.setNestedMode("same-turn");
  const result = await h.call("nested_subagent", { action: "wait", run_ids: [first.details.run_id] });
  assert.equal(result.details.error.code, "INVALID_INPUT");
  assert.equal(result.details.child_id, first.details.child_id);
  assert.ok(result.details.error.message.includes(first.details.run_id));
  assert.equal(h.prompts(), 1);
  await h.call("subagent", { action: "wait", run_ids: [first.details.run_id] });
  const retry = await h.call("subagent", {
    action: "prompt", id: first.details.child_id, prompt: "Review the next change", delivery: "wait",
  });
  assert.equal(retry.details.runs[0].state, "completed");
  assert.equal(h.prompts(), 2);
});

test("offline SDK saves delivery evidence with the report text", async (t) => {
  const h = await harness(t);
  const first = await h.call("nested_subagent", { action: "create", persona: "reviewer", prompt: "Review the work", delivery: "wait" });
  const restored = SessionManager.open(h.session.sessionManager.getSessionFile());
  const receipt = restored.getBranch().find((entry) => entry.type === "custom" && entry.customType === "subagent-result-delivery");
  assert.ok(receipt.data.runIds.includes(first.details.runs[0].id));
  const result = restored.getBranch().find((entry) => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === receipt.data.toolCallId);
  assert.deepEqual(result.message.content, first.content);
});

test("offline SDK accepts report text when Pi normalizes a sibling image", async (t) => {
  const h = await harness(t);
  h.setNestedMode("image");
  const first = await h.call("nested_subagent", { action: "create", persona: "reviewer", prompt: "Review the work", delivery: "wait" });
  assert.equal(first.content.find((block) => block.type === "image").mimeType, "image/png");
  const next = await h.call("subagent", { action: "prompt", id: first.details.subagent.id, prompt: "Review the integration", delivery: "wait" });
  assert.equal(next.details.ok, true, next.content[0].text);
});

test("offline SDK rejects a direct report removed by a later hook", async (t) => {
  const h = await harness(t);
  const first = await h.call("subagent", { action: "create", persona: "reviewer", prompt: "Review the work", delivery: "detached" });
  h.setNestedMode("direct-redact");
  await h.call("subagent", { action: "wait", run_ids: [first.details.run_id] });
  h.setNestedMode("complete");
  const request = { action: "prompt", id: first.details.child_id, prompt: "Review the integration", delivery: "wait" };
  const unread = await h.call("subagent", request);
  assert.equal(unread.details.ok, false, unread.content[0].text);
  assert.equal(h.prompts(), 1);
  await h.call("subagent", { action: "wait", run_ids: [first.details.run_id] });
  assert.equal((await h.call("subagent", request)).details.ok, true);
});

test("offline SDK accepts a complete report returned as a JSON string", async (t) => {
  const h = await harness(t);
  h.setNestedMode("json");
  const first = await h.call("nested_subagent", { action: "create", persona: "reviewer", prompt: "Review the work", delivery: "wait" });
  const next = await h.call("subagent", { action: "prompt", id: first.details.subagent.id, prompt: "Review the integration", delivery: "wait" });
  assert.equal(next.details.ok, true, next.content[0].text);
  assert.equal(h.prompts(), 2);
});

for (const mode of ["omit", "throw", "redact"]) {
  test(`offline SDK rejects a nested wait whose outer result uses ${mode}`, async (t) => {
    const h = await harness(t);
    const first = await h.call("subagent", { action: "create", persona: "reviewer", prompt: "Review the work", delivery: "detached" });
    h.setNestedMode(mode);
    await h.call("nested_subagent", { action: "wait", run_ids: [first.details.run_id] }, mode === "throw");
    const request = { action: "prompt", id: first.details.child_id, prompt: "Review the integration", delivery: "wait" };
    const unread = await h.call("subagent", request);
    assert.equal(unread.details.error.code, "INVALID_INPUT");
    assert.equal(unread.details.child_id, first.details.child_id);
    assert.ok(unread.details.error.message.includes(first.details.run_id));
    assert.equal(h.prompts(), 1);
    await h.call("subagent", { action: "wait", run_ids: [first.details.run_id] });
    const retry = await h.call("subagent", request);
    assert.equal(retry.details.runs[0].state, "completed");
    assert.equal(h.prompts(), 2);
  });
}

test("offline SDK rejects follow-up calls issued with an unread wait result", async (t) => {
  const h = await harness(t);
  const first = await h.call("subagent", { action: "create", persona: "reviewer", prompt: "Review the assigned work", delivery: "detached" });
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
  const next = await h.call("subagent", { action: "prompt", id: childId, prompt: "Review the next change", delivery: "wait" });
  assert.equal(next.details.ok, true, next.content[0].text);
  assert.equal(h.prompts(), 2);
});

test("purpose defaults use the initial prompt or persona description and remain create-only", async (t) => {
  const h = await harness(t);
  const first = await h.call("subagent", { action: "create", persona: "reviewer", prompt: "Review alpha", delivery: "wait" });
  assert.equal(first.details.subagent.purpose, "Review alpha");
  const duplicate = await h.call("subagent", { action: "create", persona: "reviewer", prompt: "Review alpha" });
  assert.equal(duplicate.details.error.code, "INVALID_INPUT");
  assert.ok(duplicate.details.error.message.includes(`child_id=${first.details.subagent.id}`));
  const listed = await h.call("subagent", { action: "list" });
  assert.deepEqual(listed.details.subagents.map(({ id }) => id), [first.details.subagent.id]);
  assert.equal(h.prompts(), 1);
  const second = await h.call("subagent", { action: "create", persona: "reviewer", purpose: "Review beta", prompt: "Review alpha", delivery: "wait" });
  assert.equal(second.details.subagent.purpose, "Review beta");
  const invalid = await h.call("subagent", { action: "prompt", id: first.details.subagent.id, purpose: "Replacement", prompt: "Next" });
  assert.equal(invalid.details.error.code, "INVALID_INPUT");
  const retained = await h.call("subagent", { action: "status", id: first.details.subagent.id });
  assert.equal(retained.details.subagent.purpose, "Review alpha");
  assert.deepEqual(retained.details.runs.map(({ id }) => id), [first.details.runs[0].id]);
  assert.equal(h.prompts(), 2);
  const followup = await h.call("subagent", { action: "prompt", id: first.details.subagent.id, prompt: "Review gamma", delivery: "wait" });
  assert.equal(followup.details.subagent.purpose, "Review alpha");
  const dormant = await h.call("subagent", { action: "create", persona: "reviewer" });
  assert.equal(dormant.details.subagent.purpose, "Review assigned work");
});

test("send steers the active run and exposes the report replacement warning", async (t) => {
  const h = await harness(t, { holdRun: true });
  const first = await h.call("subagent", { action: "create", persona: "reviewer", prompt: "Review the work", delivery: "detached" });
  await h.started(1);
  await new Promise(setImmediate);
  const runId = first.details.run_id;
  const prompt = "Return the full corrected report";
  const sent = await h.call("subagent", { action: "send", id: runId, prompt });
  assert.equal(sent.details.ok, true, sent.content[0].text);
  assert.equal(sent.details.message.runId, runId);
  assert.deepEqual(h.steered, [prompt]);
  const warning = sent.details.reportReplacementWarning;
  assert.ok(warning?.trim());
  // The parent must receive the same warning in the tool text and details.
  assert.ok(sent.content[0].text.includes(warning));
  h.settle();
  const waited = await h.call("subagent", { action: "wait", run_ids: [runId] });
  assert.equal(waited.details.runs[0].state, "completed");
  assert.equal(h.prompts(), 1);
});

test("native codemode parses and prints a Unicode report with one output item and no decoder", async (t) => {
  const reportResult = 'Exact UTF-8 café 😀 {"checked":true}\n';
  const h = await harness(t, { codemode: true, reportResult });
  const first = await h.call("subagent", { action: "create", persona: "reviewer", prompt: "Review the work", delivery: "wait" });
  const runId = first.details.runs[0].id;
  const result = await h.call("codemode", { code: `const page = JSON.parse(await tools.subagent({action:"report",id:${JSON.stringify(runId)}})); text(JSON.parse(page.data));` });
  const outputs = result.content.filter((block) => block.type === "text");
  assert.equal(result.details.calls.length, 1, "one report read and one text call deliver the complete decoded report");
  assert.deepEqual(JSON.parse(outputs.at(-1).text), { outcome: "completed", summary: "Review complete", result: reportResult });
});

function completionEntries(session) {
  return session.sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === "subagent-completion");
}

function createReview(prompt, options = {}) {
  return fauxToolCall("subagent", { action: "create", persona: "reviewer", prompt, ...options });
}

test("host-selected personas deliver only through tool results, including follow-ups and filtered waits", async (t) => {
  const reportResult = "HOST_CHECKED_REPORT";
  const h = await harness(t, { explicitDeliveryPersonas: ["reviewer"], reportResult });
  const first = await h.call("subagent", { action: "create", persona: "reviewer", prompt: "Review the work" });
  const id = first.details.child_id;
  const waited = await h.call("subagent", { action: "wait", run_ids: [first.details.run_id] });
  assert.ok(waited.content[0].text.includes(reportResult));
  const next = await h.call("subagent", { action: "prompt", id, prompt: "Check again", delivery: "automatic" });
  const second = await h.call("subagent", { action: "wait", run_ids: [next.details.run_id] });
  assert.ok(second.content[0].text.includes(reportResult));
  h.setNestedMode("direct-redact");
  const filtered = await h.call("subagent", { action: "prompt", id, prompt: "Check the fix", delivery: "wait" });
  assert.equal(filtered.details.runs[0].state, "completed");
  assert.ok(!filtered.content[0].text.includes(reportResult));
  assert.deepEqual(completionEntries(h.session), []);
  assert.deepEqual(h.joins, []);
  assert.equal(h.prompts(), 3);
});

test("Pi does independent work, discards an early answer, and joins all required runs without polling", { timeout: 5_000 }, async (t) => {
  const h = await harness(t, { holdRun: true, explicitDeliveryPersonas: ["other"] });
  const draft = "An answer written before either child finishes";
  const finished = "An answer that uses the two reports";
  const ended = [];
  const settled = [];
  h.session.subscribe((event) => {
    if (event.type === "message_end" && event.message.role === "assistant") ended.push(event.message);
    if (event.type === "agent_settled") settled.push(event);
  });
  h.provider.setResponses([
    fauxAssistantMessage([createReview("Review alpha"), createReview("Review beta")], { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("subagent", { action: "list", kind: "personas" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(draft),
    (context) => {
      const modelInput = JSON.stringify(context.messages);
      assert.doesNotMatch(modelInput, new RegExp(draft));
      assert.equal(modelInput.split("Review findings").length - 1, 2);
      return fauxAssistantMessage(finished);
    },
  ]);
  const parent = h.session.prompt("Review both changes and collect their evidence.");
  await h.joining;
  await h.started(2);
  assert.equal(h.prompts(), 2);
  assert.equal(h.provider.state.callCount, 3);
  assert.equal(h.session.isIdle, false);
  assert.deepEqual(ended.at(-1).content, []);
  assert.match(h.session.messages.findLast((message) => message.role === "toolResult").content[0].text, /reviewer/);
  h.settle(1);
  await new Promise(setImmediate);
  assert.equal(h.provider.state.callCount, 3);
  assert.deepEqual(settled, []);
  h.settle(2);
  await parent;
  assert.equal(h.provider.state.callCount, 4);
  assert.equal(settled.length, 1);
  assert.equal(completionEntries(h.session).length, 1);
  assert.equal(completionEntries(h.session)[0].details.runIds.length, 2);
  assert.equal(h.joins.at(-1), undefined);
  assert.deepEqual(h.session.messages.at(-1).content, [{ type: "text", text: finished }]);
  assert.deepEqual(h.errors, []);
});

test("Pi delivers a finished run on a natural tool boundary and accepts a follow-up", { timeout: 5_000 }, async (t) => {
  const h = await harness(t, { holdRun: true });
  const independent = Promise.withResolvers();
  let childId;
  h.session.subscribe((event) => {
    if (event.type === "message_end" && event.message.role === "toolResult" && event.message.details?.action === "create") {
      childId = event.message.details.child_id;
    }
  });
  h.provider.setResponses([
    fauxAssistantMessage(createReview("Review the first change"), { stopReason: "toolUse" }),
    async () => {
      await independent.promise;
      return fauxAssistantMessage(fauxToolCall("subagent", { action: "list", kind: "personas" }), { stopReason: "toolUse" });
    },
    (context) => {
      assert.match(JSON.stringify(context.messages), /Review findings/);
      return fauxAssistantMessage(fauxToolCall("subagent", { action: "prompt", id: childId, prompt: "Review the integration", delivery: "wait" }), { stopReason: "toolUse" });
    },
    fauxAssistantMessage("Finished reviews."),
  ]);
  const parent = h.session.prompt("Review the change before continuing.");
  await h.started(1);
  h.settle(1);
  await new Promise(setImmediate);
  independent.resolve();
  await h.started(2);
  h.settle(2);
  await parent;
  assert.equal(h.provider.state.callCount, 4);
  assert.equal(h.prompts(), 2);
  assert.equal(completionEntries(h.session).length, 1, "the explicit wait must not duplicate the automatic report");
  assert.deepEqual(h.joins, []);
  assert.deepEqual(h.errors, []);
});

test("consecutive detached completions render separately without continuing the parent", { timeout: 5_000 }, async (t) => {
  const h = await harness(t, { holdRun: true });
  const noticeType = "subagent-background-completion";
  const notices = [];
  const received = Promise.withResolvers();
  t.after(h.session.subscribe((event) => {
    if (event.type !== "entry_appended" || event.entry.type !== "custom" || event.entry.customType !== noticeType) return;
    notices.push(event.entry);
    if (notices.length === 2) received.resolve();
  }));
  const runs = [];
  for (const area of ["alpha", "beta"]) {
    const launch = await h.call("subagent", { action: "create", persona: "reviewer", prompt: `Review ${area} for later`, delivery: "detached" });
    assert.ok(launch.details.ok);
    runs.push(launch.details.run_id);
  }
  assert.equal(h.session.isIdle, true);
  await h.started(2);
  assert.deepEqual(notices, []);
  const modelContext = h.session.sessionManager.buildSessionContext().messages;
  h.settle(1);
  h.settle(2);
  await received.promise;
  const render = h.session.extensionRunner.getEntryRenderer(noticeType);
  assert.ok(render, "Pi must have a transcript renderer for the notice");
  const theme = { fg: (_color, text) => text };
  const rendered = notices.map((entry) => render(entry, { expanded: false }, theme)?.render(80).join("\n"));
  for (const runId of runs) {
    assert.equal(rendered.filter((text) => text?.includes(runId) && text.includes("completed")).length, 1);
  }
  const restored = SessionManager.open(h.session.sessionManager.getSessionFile());
  assert.deepEqual(restored.getBranch().filter((entry) => entry.type === "custom" && entry.customType === noticeType), notices);
  assert.deepEqual(h.session.sessionManager.buildSessionContext().messages, modelContext);
  assert.deepEqual(h.joins, []);
  assert.equal(completionEntries(h.session).length, 0);
  assert.equal(h.provider.state.callCount, 4);
  assert.equal(h.session.isIdle, true);
  const report = await h.call("subagent", { action: "wait", run_ids: runs });
  assert.ok(report.content[0].text.includes("Review findings"));
});

test("Escape stops the automatic join without cancelling the child or waking the parent later", { timeout: 5_000 }, async (t) => {
  const h = await harness(t, { holdRun: true });
  h.provider.setResponses([
    fauxAssistantMessage(createReview("Review prior to interruption"), { stopReason: "toolUse" }),
    fauxAssistantMessage("A premature answer"),
  ]);
  const parent = h.session.prompt("Review this change.");
  await h.joining;
  const runId = h.session.messages.findLast((message) => message.role === "toolResult").details.run_id;
  await h.session.abort();
  await parent;
  assert.equal(h.session.isIdle, true);
  assert.equal(completionEntries(h.session).length, 0);
  assert.equal(h.joins.at(-1), undefined);
  await h.started(1);
  h.settle();
  await new Promise(setImmediate);
  assert.equal(h.provider.state.callCount, 2);
  const report = await h.call("subagent", { action: "wait", run_ids: [runId] });
  assert.equal(report.details.runs[0].state, "completed");
  assert.deepEqual(h.errors, []);
});

test("automatic delivery references a large report and includes the next small report", { timeout: 5_000 }, async (t) => {
  const largeLine = "Oversized review findings";
  const largeReport = `${largeLine}\n`.repeat(1_000);
  const smallReport = "First finding: check the input.\nLast finding: check the output.";
  const h = await harness(t, {
    holdRun: true,
    reportResult: (run) => run.id === "offline-1" ? largeReport : smallReport,
  });
  h.provider.setResponses([
    fauxAssistantMessage(createReview("Review the large change", { delivery: "automatic" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(createReview("Review the small change", { delivery: "automatic" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("An answer without the required reports"),
    fauxAssistantMessage("Both reviews are available."),
  ]);
  const parent = h.session.prompt("Review both changes.");
  await h.joining;
  await h.started(2);
  h.settle(1);
  h.settle(2);
  await parent;

  const [largeRunId, smallRunId] = h.session.messages
    .filter((message) => message.role === "toolResult" && message.details?.action === "create")
    .map((message) => message.details.run_id);
  const completions = completionEntries(h.session);
  assert.equal(completions.length, 1);
  const [completion] = completions;
  assert.deepEqual(completion.details.runIds, [largeRunId, smallRunId]);
  assert.ok(completion.content.includes(largeRunId));
  assert.ok(!completion.content.includes(largeLine));
  assert.ok(completion.content.includes(smallReport));

  const saved = await h.call("subagent", { action: "report", id: largeRunId });
  assert.equal(saved.details.page.runId, largeRunId);
  assert.ok(saved.details.page.data.includes(largeLine));
  assert.equal(h.prompts(), 2);
});

test("a large blocked result is delivered as a saved-report notice without a rerun", { timeout: 5_000 }, async (t) => {
  const reportResult = `BLOCKED: Insufficient data\nNEEDS: More data\n${"large report body\n".repeat(1_000)}`;
  const h = await harness(t, { holdRun: true, reportResult, reportOutcome: "blocked" });
  h.provider.setResponses([
    fauxAssistantMessage(createReview("Review a blocked change", { lifetime: "one-shot" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("An answer without the required result"),
    (context) => {
      const modelInput = JSON.stringify(context.messages);
      assert.match(modelInput, /state=blocked/);
      assert.doesNotMatch(modelInput, /large report body/);
      return fauxAssistantMessage("The review was blocked.");
    },
  ]);
  const parent = h.session.prompt("Review the change.");
  await h.joining;
  await h.started(1);
  h.settle();
  await parent;
  assert.equal(h.provider.state.callCount, 3);
  assert.equal(h.prompts(), 1);
  const completion = completionEntries(h.session)[0];
  const report = await h.call("subagent", { action: "report", id: completion.details.runIds[0] });
  assert.equal(report.details.page.outcome, "blocked");
  assert.match(report.details.page.data, /large report body/);
});
