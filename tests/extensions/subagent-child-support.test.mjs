import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { InMemoryCredentialStore, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import childSupport from "../../extensions/subagents/child-support.ts";
import { isSubagentReport, MAX_SUBAGENT_REPORT_BYTES, SUBAGENT_REPORT_TOOL_NAME, validateSubagentReport } from "../../extensions/subagents/report.ts";

const validReport = () => ({ outcome: "completed", summary: "Task complete", result: "{\"exact\":true}",
  changed_files: ["src/example.ts"], validation: ["Focused tests passed"], risks: [], artifacts: [] });

test("report validation accepts optional evidence fields and bounds UTF-8 payloads", () => {
  assert.equal(isSubagentReport({ outcome: "completed", summary: "Task complete" }), true);
  const value = validReport();
  assert.equal(validateSubagentReport(value), value);
  for (const outcome of ["completed", "failed", "blocked"]) assert.equal(isSubagentReport({ ...value, outcome }), true);
  for (const invalid of [null, {}, { ...value, outcome: "success" }, { ...value, changed_files: "file" },
    { ...value, summary: " " }, { ...value, summary: "" }, { ...value, result: 1 },
    { ...value, validation: [false] }, { ...value, extra: "not allowed" },
    { ...value, result: "x".repeat(MAX_SUBAGENT_REPORT_BYTES + 1) },
    { ...value, result: "😀".repeat(MAX_SUBAGENT_REPORT_BYTES / 3) },
    { ...value, artifacts: Array(201).fill("artifact") }]) {
    assert.equal(isSubagentReport(invalid), false);
    assert.throws(() => validateSubagentReport(invalid), /Invalid or oversized/);
  }
  const noResult = validReport();
  delete noResult.result;
  assert.equal(isSubagentReport(noResult), true);
});

test("child support activates only its own tool and returns validated details before termination", async () => {
  const handlers = new Map();
  let tool;
  let active = ["host_safe"];
  childSupport({
    registerTool(value) { tool = value; },
    on(name, handler) { handlers.set(name, handler); },
    getActiveTools() { return [...active]; },
    setActiveTools(value) { active = value; },
  });
  handlers.get("session_start")();
  assert.deepEqual(active, ["host_safe", SUBAGENT_REPORT_TOOL_NAME]);
  active = ["host_safe"];
  handlers.get("before_agent_start")();
  assert.deepEqual(active, ["host_safe", SUBAGENT_REPORT_TOOL_NAME]);
  assert.equal(tool.exposure, "model-only");
  const result = await tool.execute("report-1", validReport());
  assert.deepEqual(result.details, validReport());
  assert.equal(result.terminate, true);
  assert.match(result.content[0].text, /^Final report recorded\. sha256=[a-f0-9]{64}; outcome=completed; structure checked, claims unverified\.$/);
  assert.doesNotMatch(result.content[0].text, /exact|example.ts/);
  await assert.rejects(tool.execute("bad", { ...validReport(), outcome: "invalid" }), /Invalid/);
  const abort = new AbortController();
  abort.abort(new Error("cancelled"));
  await assert.rejects(tool.execute("cancel", validReport(), abort.signal), /cancelled/);
});

async function createOfflineChild(t, defaultTools) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-child-support-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, defaultTools });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: join(cwd, "agent"), settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    systemPrompt: "", appendSystemPrompt: [],
    additionalExtensionPaths: [fileURLToPath(new URL("../../extensions/subagents/child-support.ts", import.meta.url))],
    extensionFactories: [(pi) => pi.registerTool({ name: "host_safe", label: "Host safe", description: "Read host data",
      parameters: Type.Object({}), defaultActive: false, async execute() { return { content: [{ type: "text", text: "safe" }], details: {} }; } })],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const provider = fauxProvider({ provider: "child-support-offline" });
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null,
    allowModelNetwork: false, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(provider.provider);
  const { session } = await createAgentSession({ cwd, agentDir: join(cwd, "agent"), resourceLoader, settingsManager,
    modelRuntime, sessionManager: SessionManager.inMemory(cwd), model: provider.getModel() });
  t.after(() => session.dispose());
  const errors = [];
  await session.bindExtensions({ mode: "print", onError: (error) => errors.push(error) });
  return { session, provider, errors };
}

test("explicit offline SDK loading retains host custom allowlists and terminates after the result", async (t) => {
  const { session, provider, errors } = await createOfflineChild(t, ["host_safe"]);
  assert.deepEqual(session.getActiveToolNames().sort(), ["host_safe", SUBAGENT_REPORT_TOOL_NAME].sort());
  const events = [];
  session.subscribe((event) => events.push(event));
  provider.setResponses([fauxAssistantMessage(fauxToolCall(SUBAGENT_REPORT_TOOL_NAME, validReport()), { stopReason: "toolUse" })]);
  await session.prompt("Return the exact JSON result.");
  assert.deepEqual(errors, []);
  const result = session.messages.findLast((message) => message.role === "toolResult");
  assert.equal(result.toolName, SUBAGENT_REPORT_TOOL_NAME);
  assert.equal(result.isError, false);
  assert.deepEqual(result.details, validReport());
  assert.equal(session.messages.filter((message) => message.role === "assistant").length, 1, "no final assistant text is required");
  assert.ok(events.findIndex((event) => event.type === "tool_execution_end") < events.findIndex((event) => event.type === "agent_settled"));
  assert.equal(events.find((event) => event.type === "agent_settled").aborted, false);
  assert.equal(session.getActiveToolNames().includes("bash"), false);
  assert.equal(session.getActiveToolNames().includes("write"), false);
});

test("offline SDK reports malformed input as a failed tool without accepting details", async (t) => {
  const { session, provider, errors } = await createOfflineChild(t, ["read"]);
  assert.deepEqual(session.getActiveToolNames().sort(), ["read", SUBAGENT_REPORT_TOOL_NAME].sort());
  provider.setResponses([
    fauxAssistantMessage(fauxToolCall(SUBAGENT_REPORT_TOOL_NAME, { ...validReport(), outcome: "invalid" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("The report input failed validation."),
  ]);
  await session.prompt("Try an invalid report.");
  assert.deepEqual(errors, []);
  const result = session.messages.findLast((message) => message.role === "toolResult");
  assert.equal(result.isError, true);
  assert.equal(isSubagentReport(result.details), false);
});
