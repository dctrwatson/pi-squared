import test from "node:test";
import assert from "node:assert/strict";
import { stripVTControlCharacters as stripAnsi } from "node:util";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager } from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SubagentPanel, renderSubagentPanelControls, runSubagentDialog } from "../../extensions/subagents/ui.ts";
import { getSubagentPanelWidths } from "../../extensions/subagents/index.ts";
import subagents, {
  BUNDLED_PERSONA_DIRECTORY, MAX_SUBAGENT_INSPECTION_BYTES, PersistentSubagentRegistry, boundedSubagentResponse,
  buildSubagentProcessArgs, formatPersonaForModel, formatSubagentRequest,
  loadSubagentPersonas, loadSubagentPersonasFromDirectories,
  parseSubagentCommandArgs, parseSubagentsCommandArgs, resolveSelectedSubagentSkills,
  resolveSubagentCreationSettings, validateSelectedPersonaSkills,
} from "../../extensions/subagents/index.ts";

async function harness(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-subagent-interface-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const personaDirectory = join(root, "personas");
  await mkdir(personaDirectory);
  await writeFile(join(personaDirectory, "scout.md"), `---
name: scout
description: Inspect assigned evidence
context-requirements: Provide the objective and scope.
---
Inspect only the assigned scope.
`);
  const tools = new Map();
  const commands = new Map();
  const events = new Map();
  const entries = [];
  const notifications = [];
  let active = ["read", "subagent"];
  subagents({
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand(name, command) { commands.set(name, command); },
    registerShortcut() {},
    registerEntryRenderer() {},
    on(name, handler) { events.set(name, handler); },
    getThinkingLevel() { return "off"; },
    getActiveTools() { return active; },
    setActiveTools(next) { active = next; },
    appendEntry(customType, data) { entries.push({ type: "custom", customType, data }); },
  }, { personaDirectory, ...options });
  const ctx = {
    cwd: root, mode: "tui", hasUI: true, scopedModels: [], isIdle: () => true,
    sessionManager: {
      getSessionId: () => "interface-parent", getSessionFile: () => undefined, getBranch: () => entries,
    },
    ui: {
      notify(...args) { notifications.push(args); }, setEditorText() {},
      async confirm() { return true; }, async select() {},
    },
  };
  events.get("session_start")({}, ctx);
  t.after(() => events.get("session_shutdown")({}, ctx));
  const tool = tools.get("subagent");
  return { root, tool, tools, commands, events, entries, notifications, ctx, active: () => active,
    call: (params, signal, onUpdate) => tool.execute("test", params, signal, onUpdate, ctx) };
}

test("one Pi lifecycle tool exposes ordered actions without runtime or result alias", async (t) => {
  const h = await harness(t);
  assert.deepEqual([...h.tools.keys()], ["subagent"]);
  assert.deepEqual(h.tool.parameters.properties.action.enum, ["create", "list", "prompt", "wait", "send", "cancel", "status", "inspect", "stop", "report", "help"]);
  for (const field of ["runtime", "model", "thinking", "profile", "background", "wait_for_result"]) {
    assert.equal(Object.hasOwn(h.tool.parameters.properties, field), false);
  }
  assert.equal(h.tool.parameters.properties.target_contract.additionalProperties, false);
  assert.equal(h.tool.parameters.properties.context.maxLength, 8_000);
  assert.deepEqual(h.tool.parameters.properties.wait_for.enum, ["any", "all"]);
  assert.deepEqual(h.tool.parameters.properties.delivery.enum, ["automatic", "wait", "detached"]);
  assert.equal(h.tool.parameters.properties.after.maxLength, 256);
  assert.equal(h.tool.parameters.properties.tool_call_id.maxLength, 256);
  for (const name of Object.keys(await import("../../extensions/subagents/index.ts"))) assert.doesNotMatch(name, /Cursor|CURSOR|SubagentRuntime/);
});

test("control and recovery help is available on demand outside the bundled tool definition", async (t) => {
  const h = await harness(t, { personaDirectory: BUNDLED_PERSONA_DIRECTORY });
  const { parameters, description, promptGuidelines } = h.tool;
  const definition = JSON.stringify({ parameters, description, promptGuidelines });
  assert.ok(Buffer.byteLength(definition) <= 4_000);
  const help = await h.call({ action: "help" });
  assert.equal(help.details.ok, true);
  const text = help.content[0].text;
  assert.ok(text.trim().length > 0 && Buffer.byteLength(text) <= 2_000);
  assert.equal(definition.includes(JSON.stringify(text).slice(1, -1)), false);
  assert.equal(h.entries.length, 0);
});

test("opt-in live-call allocation reaches the host for initial and retained prompts only", async (t) => {
  const prepared = [];
  const h = await harness(t, {
    backendFactory: () => { throw new Error("Offline fixture stops before process launch"); },
    liveCallAllocation: { maximum: 8, preparePrompt(input) { prepared.push(input); return input.text; } },
  });
  const declared = h.tool.parameters.properties.live_call_allocation;
  assert.equal(declared.type, "integer");
  assert.equal(declared.minimum, 0);
  assert.equal(declared.maximum, 8);
  for (const input of [
    { action: "create", persona: "scout", live_call_allocation: 0 },
    { action: "send", id: "scout", prompt: "Steer", live_call_allocation: 1 },
    { action: "create", persona: "scout", prompt: "Look", live_call_allocation: 9 },
    { action: "create", persona: "scout", prompt: "Look", live_call_allocation: 1.5 },
  ]) {
    const result = await h.call(input);
    assert.equal(result.details.error.code, "INVALID_INPUT", JSON.stringify(result));
  }
  assert.deepEqual(prepared, []);
  const initial = await h.call({ action: "create", persona: "scout", context: "Exact scope", prompt: "Inspect", live_call_allocation: 0 });
  const id = initial.details.child_id;
  assert.ok(id);
  await h.call({ action: "wait", run_ids: [initial.details.run_id] });
  const followUp = await h.call({ action: "prompt", id, context: "Exact scope", prompt: "Recheck", live_call_allocation: 2 });
  assert.ok(followUp.details.run_id, JSON.stringify(followUp));
  await h.call({ action: "wait", run_ids: [followUp.details.run_id] });
  const omitted = await h.call({ action: "prompt", id, context: "Exact scope", prompt: "Use saved evidence" });
  assert.ok(omitted.details.run_id, JSON.stringify(omitted));
  await h.call({ action: "wait", run_ids: [omitted.details.run_id] });
  assert.deepEqual(prepared, [
    { childId: id, text: formatSubagentRequest("Inspect", "Exact scope"), allocation: 0 },
    { childId: id, text: formatSubagentRequest("Recheck", "Exact scope"), allocation: 2 },
  ]);
  const unconfigured = await harness(t);
  assert.equal(Object.hasOwn(unconfigured.tool.parameters.properties, "live_call_allocation"), false);
  assert.equal((await unconfigured.call({ action: "create", persona: "scout", prompt: "Look", live_call_allocation: 1 })).details.error.code, "INVALID_INPUT");
});

test("tool descriptions show loaded persona context requirements before dispatch", async (t) => {
  const h = await harness(t);
  const persona = loadSubagentPersonas(join(h.root, "personas")).personas[0];
  // Each metadata record must keep the persona name with its exact context requirements.
  assert.ok(h.tool.description.split("\n").some((line) =>
    line.includes(persona.name) && line.includes(persona.contextRequirements)));
  // Metadata must not include the persona body.
  assert.equal(h.tool.description.includes(persona.systemPrompt), false);

  const bundled = await harness(t, { personaDirectory: BUNDLED_PERSONA_DIRECTORY });
  for (const persona of loadSubagentPersonas(BUNDLED_PERSONA_DIRECTORY).personas) {
    assert.ok(bundled.tool.description.split("\n").some((line) =>
      line.includes(persona.name) && line.includes(persona.contextRequirements)));
    assert.equal(bundled.tool.description.includes(persona.systemPrompt), false);
  }

  const directory = join(h.root, "optional-context");
  await mkdir(directory);
  await writeFile(join(directory, "explorer.md"), "---\nname: explorer\ndescription: Inspect evidence\n---\nInspect only.\n");
  const optional = await harness(t, { personaDirectory: directory });
  const optionalPersona = loadSubagentPersonas(directory).personas[0];
  assert.equal(optionalPersona.contextRequirements, undefined);
  assert.equal(optional.tool.description.includes(optionalPersona.systemPrompt), false);

  const emptyDirectory = join(h.root, "empty-personas");
  await mkdir(emptyDirectory);
  assert.deepEqual(loadSubagentPersonas(emptyDirectory).personas, []);
  const empty = await harness(t, { personaDirectory: emptyDirectory });
  // A persona without context requirements must add no metadata record.
  assert.equal(optional.tool.description, empty.tool.description);
});

test("validation is action-specific and rejects removed or misplaced fields", async (t) => {
  const h = await harness(t);
  for (const [input, expected] of [
    [{ action: "result", id: "old" }, /action must be/],
    [{ action: "create", persona: "scout", runtime: "pi" }, /runtime is not valid for create/],
    [{ action: "list", context: "background" }, /context is not valid for list/],
    [{ action: "send", id: "child", prompt: "message", context: "extra" }, /context is not valid for send/],
    [{ action: "prompt", id: "child", prompt: "request", timeout_ms: 1 }, /timeout_ms is not valid for prompt/],
    [{ action: "wait", id: "child" }, /id is not valid for wait/],
    [{ action: "wait" }, /wait requires.*run_ids/],
    [{ action: "wait", run_ids: ["run"], wait_for: "first" }, /wait_for must be/],
    [{ action: "wait", run_ids: ["run"], timeout_ms: -1 }, /timeout_ms is not valid/],
    [{ action: "list", limit: 0 }, /limit is not valid/],
    [{ action: "status", id: "child", after: "cursor" }, /after is not valid for status/],
    [{ action: "inspect", id: "child", after: 1 }, /after must be a string/],
    [{ action: "inspect", id: "child", tool_call_id: " " }, /tool_call_id must not be empty/],
    [{ action: "inspect", id: "child", after: "a", tool_call_id: "t" }, /cannot be used together/],
    [{ action: "inspect", id: "child", after: "x".repeat(257) }, /after exceeds/],
    [{ action: "inspect", id: "child", limit: 51 }, /limit is not valid/],
    ...[0, 8193, 1.5, "3500"].map((max_bytes) => [
      { action: "inspect", id: "child", max_bytes }, /max_bytes is not valid/,
    ]),
    [{ action: "create" }, /persona is required/],
    [{ action: "create", persona: "missing" }, /Unknown subagent persona.*scout/],
    [{ action: "create", persona: "scout", context: "only context" }, /context requires an accompanying prompt/],
    [{ action: "create", persona: "scout", lifetime: "one-shot" }, /one-shot.*initial prompt/],
    [{ action: "create", persona: "scout", prompt: "start" }, /requires context.*objective and scope/],
  ]) {
    const result = await h.call(input);
    assert.equal(result.details.ok, false, JSON.stringify(input));
    assert.equal(result.details.error.code, "INVALID_INPUT", result.content[0].text);
    assert.match(result.content[0].text, expected);
  }
  assert.equal(h.entries.length, 0);
});

test("delivery is exclusive to new runs and rejects the former flags before creation", async (t) => {
  const h = await harness(t);
  const request = { action: "create", persona: "scout", prompt: "Inspect", context: "Local files" };
  for (const input of [
    { ...request, background: true },
    { ...request, wait_for_result: false },
    { ...request, delivery: "wait", background: false },
    { ...request, delivery: true },
    { ...request, delivery: "background" },
    { action: "prompt", id: "child", prompt: "Continue", delivery: "unknown" },
    { action: "wait", run_ids: ["run"], delivery: "wait" },
    { action: "help", id: "child" },
    ...["automatic", "wait", "detached"].map((delivery) => ({ action: "create", persona: "scout", delivery })),
  ]) {
    const result = await h.call(input);
    assert.equal(result.details.error?.code, "INVALID_INPUT", JSON.stringify(input));
  }
  assert.equal(h.entries.length, 0);
});

test("dormant create needs no context and returns visible child identity", async (t) => {
  const h = await harness(t, { backendFactory() { throw new Error("Dormant creation must not start"); } });
  const created = await h.call({ action: "create", persona: "scout", name: "evidence" });
  assert.equal(created.details.ok, true);
  assert.equal(created.details.subagent.status, "dormant");
  assert.equal(created.details.subagent.lifetime, "task");
  assert.ok(created.content[0].text.includes(`child_id=${created.details.subagent.id}`));
  const first = await h.call({ action: "prompt", id: "evidence", prompt: "Inspect" });
  assert.equal(first.details.error.code, "INVALID_INPUT");
  assert.match(first.content[0].text, /requires context/);
  const duplicate = await h.call({ action: "create", persona: "scout", purpose: "Inspect assigned evidence" });
  assert.equal(duplicate.details.error.code, "INVALID_INPUT");
  assert.ok(duplicate.details.error.message.includes(`child_id=${created.details.subagent.id}`));
  const listed = await h.call({ action: "list" });
  assert.deepEqual(listed.details.subagents.map(({ id }) => id), [created.details.subagent.id]);
  assert.ok(listed.content[0].text.includes(created.details.subagent.id));
  // The list exposes the stored persona, but no run ID until dispatch.
  assert.ok(listed.content[0].text.includes("persona=scout"));
  assert.equal(listed.content[0].text.includes("run_id="), false);
  const status = await h.call({ action: "status", id: "evidence" });
  assert.equal(status.details.subagent.status, "dormant");
  const inspection = await h.call({ action: "inspect", id: "evidence" });
  assert.equal(inspection.details.ok, true);
  assert.match(inspection.content[0].text, /not retained/);
  assert.equal(inspection.details.inspection.activity, undefined);
  const bounded = await h.call({ action: "inspect", id: "evidence", max_bytes: 3500 });
  assert.equal(bounded.details.ok, true);
  assert.ok(Buffer.byteLength(bounded.content[0].text) <= 3500);
  const tooSmall = await h.call({ action: "inspect", id: "evidence", max_bytes: 1 });
  assert.equal(tooSmall.details.ok, false);
  const stopped = await h.call({ action: "stop", id: "evidence" });
  assert.match(stopped.content[0].text, /Stopped evidence; child_id=/);
});

test("new children use the selected session directory", async (t) => {
  const h = await harness(t);
  const worktree = join(h.root, "worktree");
  await mkdir(worktree);
  const create = PersistentSubagentRegistry.prototype.create;
  const directories = [];
  t.mock.method(PersistentSubagentRegistry.prototype, "create", async function (ctx, options) {
    directories.push(ctx.cwd);
    return create.call(this, ctx, options);
  });
  const first = await h.call({ action: "create", persona: "scout", purpose: "Original tree" });
  assert.equal(first.details.ok, true);
  h.entries.push({ type: "custom", customType: "session-working-directory", data: { cwd: worktree } });
  const second = await h.call({ action: "create", persona: "scout", purpose: "Selected tree" });
  assert.equal(second.details.ok, true);
  assert.deepEqual(directories, [h.root, worktree]);
  assert.equal(h.ctx.cwd, h.root);
});

test("parent inspection is bounded, supports run-specific steering, and does not deliver final reports", async (t) => {
  let backend;
  let ready;
  const prompted = new Promise((resolve) => { ready = resolve; });
  const h = await harness(t, { backendFactory(options) {
    const run = { id: "backend-run", runtime: "pi" };
    backend = { options, run, steered: [] };
    return {
      runtime: "pi", displayName: "Test Pi",
      capabilities: { extensionUi: false, steering: true, queuedFollowUp: false, settledFollowUp: false,
        modelControls: false, thinkingControls: false, sessionHistory: false, sessionFile: false,
        usage: false, toolOutput: true },
      async start() {}, async stop() {}, getDiagnostics() { return ""; },
      async prompt() { options.onEvent({ type: "run_started", run }); ready(); return { run }; },
      async steer(text) { backend.steered.push(text); }, async abort() {},
      async getState() { return { connection: { id: "test", runtime: "pi" }, thinkingLevel: "off", isStreaming: false, isCompacting: false }; },
      async getRunCompletion() { return { text: "Done", responseProduced: true, stopReason: "stop", report: { outcome: "completed", summary: "Done" } }; },
    };
  } });
  const created = await h.call({ action: "create", persona: "scout", context: "Assigned evidence only", prompt: "Inspect" });
  const runId = created.details.run_id;
  await prompted;
  await new Promise(setImmediate);
  const emit = (event) => backend.options.onEvent({ ...event, run: backend.run });
  emit({ type: "tool_started", toolCallId: "tool-1", name: "bash", args: JSON.stringify({ command: "npm test", extra: "界".repeat(20_000) }) });
  emit({ type: "tool_updated", toolCallId: "tool-1", output: "界".repeat(20_000) });
  const inspected = await h.call({ action: "inspect", id: runId });
  assert.equal(inspected.details.ok, true);
  const visible = JSON.parse(inspected.content[0].text);
  assert.equal(visible.runId, runId);
  assert.equal(visible.activity.activeTools.length, 1);
  assert.ok(visible.activity.nextCursor);
  const page = await h.call({ action: "inspect", id: runId, after: visible.activity.nextCursor, limit: 1 });
  assert.equal(page.details.ok, true);
  const detail = await h.call({ action: "inspect", id: runId, tool_call_id: "tool-1" });
  assert.equal(detail.details.ok, true);
  assert.ok(JSON.parse(detail.content[0].text).activity.tool);
  for (const result of [inspected, page, detail]) assert.ok(Buffer.byteLength(result.content[0].text) <= MAX_SUBAGENT_INSPECTION_BYTES);
  assert.ok(Buffer.byteLength(detail.content[0].text) > 3500);
  for (const query of [{}, { tool_call_id: "tool-1" }, { after: visible.activity.nextCursor }]) {
    const bounded = await h.call({ action: "inspect", id: runId, ...query, max_bytes: 3500 });
    assert.equal(bounded.details.ok, true, bounded.content[0].text);
    assert.ok(Buffer.byteLength(bounded.content[0].text) <= 3500);
    assert.deepEqual(JSON.parse(bounded.content[0].text), bounded.details.inspection);
    assert.doesNotMatch(bounded.content[0].text, /\ufffd/);
    if (query.tool_call_id) assert.equal(bounded.details.inspection.activity.tool.truncated, true);
  }
  const explicitDefault = await h.call({ action: "inspect", id: runId, max_bytes: 8192 });
  assert.equal(explicitDefault.details.ok, true);
  const tooSmall = await h.call({ action: "inspect", id: runId, max_bytes: 1 });
  assert.equal(tooSmall.details.ok, false);
  const sent = await h.call({ action: "send", id: runId, prompt: "Use the focused check" });
  assert.equal(sent.details.ok, true, sent.content[0].text);
  assert.match(sent.content[0].text, /child_id=sa_/);
  assert.deepEqual(backend.steered, ["Use the focused check"]);
  emit({ type: "message_started", message: { role: "user", text: "Use the focused check" } });
  assert.equal((await h.call({ action: "inspect", id: runId })).details.inspection.messages[0].status, "delivered");
  emit({ type: "run_settled" });
  await new Promise(setImmediate);
  const final = await h.call({ action: "inspect", id: runId });
  assert.equal(final.details.inspection.state, "completed");
  const followup = await h.call({ action: "prompt", id: created.details.child_id, prompt: "Continue" });
  assert.equal(followup.details.error.code, "INVALID_INPUT");
  assert.equal(followup.details.child_id, created.details.child_id);
  assert.ok(followup.details.error.message.includes(runId));
  const status = await h.call({ action: "status", id: created.details.child_id });
  assert.deepEqual(status.details.runs.map(({ id }) => id), [runId]);
});

test("list pages return complete compact entries and bounded host persona metadata", async (t) => {
  const policy = Object.assign((launch) => launch, { getPersonaMetadata(persona) {
    assert.ok(Object.isFrozen(persona)); assert.ok(Object.isFrozen(persona.skills));
    return { skills: ["display-only"], tools: ["inspect"] };
  } });
  const h = await harness(t, { piLaunchPolicy: policy });
  const personas = await h.call({ action: "list", kind: "personas" });
  assert.match(personas.content[0].text, /context required.*skills: display-only.*tools: inspect/);
  assert.doesNotMatch(personas.content[0].text, /Inspect only the assigned scope/);
  const skill = await h.call({ action: "create", persona: "scout", skills: ["display-only"] });
  assert.equal(skill.details.error.code, "INVALID_INPUT");
  const created = [];
  for (let index = 0; index < 3; index++) {
    const child = await h.call({
      action: "create", persona: "scout", name: `area-${index}`, purpose: `Inspect area ${index}`,
    });
    assert.equal(child.details.ok, true);
    created.push(child.details.subagent.id);
  }
  const seen = [];
  for (let offset = 0; offset < created.length; offset++) {
    const page = await h.call({ action: "list", offset, limit: 1 });
    assert.equal(page.details.ok, true);
    assert.equal(page.details.subagents.length, 1);
    assert.equal(page.details.omitted, created.length - offset - 1);
    seen.push(page.details.subagents[0].id);
  }
  assert.deepEqual(seen.sort(), created.sort());
});

test("commands retain help, toggles, first-option parsing, and human lifetime", async (t) => {
  const h = await harness(t);
  const created = [];
  t.mock.method(PersistentSubagentRegistry.prototype, "open", async function (_ctx, target) {
    created.push(this.summaryFor(target)); return { action: "cancel" };
  });
  const helpCtx = { get mode() { throw new Error("Help must run before mode checks"); }, ui: h.ctx.ui };
  await h.commands.get("subagent").handler("--help", helpCtx);
  assert.equal(h.entries.length, 0);
  await h.commands.get("subagent").handler("Inspect general evidence", h.ctx);
  await h.commands.get("subagent:scout").handler("Inspect specific evidence", h.ctx);
  assert.deepEqual(created.map((child) => child.lifetime), ["persistent", "persistent"]);
  await h.commands.get("subagents").handler("--disable", h.ctx);
  assert.deepEqual(h.active(), ["read"]);
  await h.commands.get("subagents").handler("--enable", h.ctx);
  assert.deepEqual(h.active(), ["read", "subagent"]);
  assert.deepEqual(parseSubagentCommandArgs("--fork Inspect"), { mode: "fork", prompt: "Inspect" });
  assert.match(parseSubagentCommandArgs("--forked Inspect").error, /Unknown/);
  assert.deepEqual(parseSubagentsCommandArgs("--stop child"), { action: "stop", target: "child" });
  assert.match(parseSubagentsCommandArgs("--disable child").error, /does not accept/);
  assert.ok((await h.commands.get("subagents").getArgumentCompletions("--stop ")).length > 0);
});

test("persona discovery rejects runtime fields and keeps model defaults and role limits", async (t) => {
  const bundled = loadSubagentPersonas(BUNDLED_PERSONA_DIRECTORY);
  assert.deepEqual(bundled.diagnostics, []);
  assert.deepEqual(bundled.personas.map(({ name, model, thinking }) => ({ name, model, thinking })), [
    { name: "analyst", model: "anthropic/claude-opus-5-6", thinking: "high" },
    { name: "doc-auditor", model: "anthropic/claude-sonnet-5-6", thinking: "medium" },
    { name: "explorer", model: "openai-codex/gpt-6.2-sol", thinking: "medium" },
    { name: "reviewer", model: "anthropic/claude-opus-5-6", thinking: "high" },
    { name: "test-analyst", model: "anthropic/claude-opus-5-6", thinking: "high" },
    { name: "worker", model: "openai-codex/gpt-6.2-sol", thinking: "medium" },
  ]);
  for (const persona of bundled.personas) {
    assert.equal(Object.hasOwn(persona, "runtime"), false);
    assert.ok(formatPersonaForModel(persona).includes(persona.description));
  }
  assert.deepEqual(resolveSubagentCreationSettings(), { model: "openai-codex/gpt-6.2-sol", thinking: "xhigh" });
  const h = await harness(t);
  const directory = join(h.root, "invalid"); await mkdir(directory);
  for (const [index, field] of ["runtime: pi", "runtime: cursor-cloud", "cursor-mcps: [evidence]", "cursor-repos: []"].entries()) {
    await writeFile(join(directory, `invalid-${index}.md`), `---\nname: invalid-${index}\n${field}\n---\nInspect.\n`);
  }
  const rejected = loadSubagentPersonas(directory);
  assert.equal(rejected.personas.length, 0);
  assert.equal(rejected.diagnostics.length, 4);
  assert.ok(rejected.diagnostics.every((text) => /is not valid in a Pi persona/.test(text)));
  await writeFile(join(directory, "explorer.md"), "---\nname: explorer\ndescription: Local explorer\n---\nInspect only.\n");
  const merged = loadSubagentPersonasFromDirectories([BUNDLED_PERSONA_DIRECTORY, directory]);
  assert.equal(merged.personas.find((persona) => persona.name === "explorer").description, "Local explorer");
});

test("the bundled analyst is available to humans and requires context for fresh model work", async (t) => {
  const h = await harness(t, { personaDirectory: BUNDLED_PERSONA_DIRECTORY });
  assert.ok(h.commands.has("subagent:analyst"));
  const missing = await h.call({ action: "create", persona: "analyst", prompt: "Compare delivery modes" });
  assert.equal(missing.details.error?.code, "INVALID_INPUT");
  const created = await h.call({ action: "create", persona: "analyst" });
  const child = created.details.subagent;
  assert.equal(child.persona, "analyst");
  assert.equal(child.model, "anthropic/claude-opus-5-6");
  assert.equal(child.thinking, "high");
});

test("skills use exact discovered names and reject same-name persona conflicts", async (t) => {
  const h = await harness(t);
  const personaSkill = join(h.root, "persona-skill.md");
  await writeFile(personaSkill, "---\nname: inspect\ndescription: Inspect evidence\n---\nInspect.\n");
  const discovered = [{ name: "inspect", filePath: "/parent/inspect.md" }];
  assert.deepEqual(resolveSelectedSubagentSkills(["inspect", "inspect"], discovered), ["/parent/inspect.md"]);
  assert.throws(() => resolveSelectedSubagentSkills(["Inspect"], discovered), /Unknown subagent skill/);
  assert.throws(() => resolveSelectedSubagentSkills(["inspect"], [...discovered, ...discovered]), /Ambiguous/);
  assert.throws(() => validateSelectedPersonaSkills({ name: "scout", skills: [personaSkill] }, ["inspect"], discovered), /conflicts with persona/);
  h.events.get("before_agent_start")({ systemPromptOptions: { skills: [{ ...discovered[0], disableModelInvocation: false }] } });
  const created = await h.call({ action: "create", persona: "scout", skills: ["inspect"] });
  assert.equal(created.details.ok, true);
  assert.doesNotMatch(created.content[0].text, /inspect.md/);
});

test("Pi panel sizing, active controls, and detach keep their safeguards", () => {
  assert.equal(getSubagentPanelWidths(2), undefined);
  assert.deepEqual(getSubagentPanelWidths(40), { dialogWidth: 40, innerWidth: 38 });
  const controls = renderSubagentPanelControls({ busy: true }, { steering: true, queuedFollowUp: true }, (action, label) => `${action}:${label}`);
  assert.equal(controls, "tui.input.submit:steer · app.message.followUp:follow-up · app.interrupt:abort · app.exit:detach · app.message.copy:return");
  let detached = 0; let interrupted = 0;
  const panel = new SubagentPanel({ requestRender() {} }, {}, {
    matches(data, action) { return data === "ctrl+d" && action === "app.exit"; },
  }, { state: { busy: true }, async interrupt() { interrupted++; } }, "Busy child", () => {}, () => { detached++; });
  panel.handleInput("ctrl+d");
  assert.equal(detached, 1); assert.equal(interrupted, 0);
});

test("request formatting and progressive disclosure preserve complete report bodies", () => {
  assert.equal(formatSubagentRequest(" Inspect ", " Scope "), "## Parent-provided context\n\nScope\n\n## Request\n\nInspect");
  assert.equal(boundedSubagentResponse("Small report", "child"), "Small report");
  const notice = boundedSubagentResponse(`PRIVATE_HEAD${"界".repeat(20_000)}PRIVATE_TAIL`, "child");
  assert.match(notice, /progressive discovery.*action "prompt"/);
  assert.doesNotMatch(notice, /PRIVATE_HEAD|PRIVATE_TAIL|界/);
});

test("Pi process arguments preserve persona resources and restored model history", async (t) => {
  const h = await harness(t);
  const persona = loadSubagentPersonas(join(h.root, "personas")).personas[0];
  persona.extensions = ["builtin:codemode"];
  persona.skills = ["/skills/inspect.md"];
  const args = buildSubagentProcessArgs({ mode: "fresh", persona, skills: ["/skills/inspect.md", "/skills/check.md"], model: "provider/model", thinking: "high" });
  assert.ok(args.includes("--no-extensions")); assert.ok(args.includes("builtin:codemode"));
  assert.equal(args.includes("--tools"), false);
  assert.equal(args.filter((value) => value === "/skills/inspect.md").length, 1);
  assert.equal(args[args.indexOf("--system-prompt") + 1], `${persona.systemPrompt}\n`);
  const restored = buildSubagentProcessArgs({ mode: "fresh", persona, sessionFile: "/session.jsonl", model: "ignored", thinking: "high" });
  assert.equal(restored.includes("--model"), false); assert.equal(restored.includes("--thinking"), false);
  assert.throws(() => buildSubagentProcessArgs({ mode: "fork" }), /persisted parent/);
  assert.match(await readFile(join(h.root, "personas", "scout.md"), "utf8"), /objective and scope/);
});

test("Pi panel hints use injected keys and mark only provider totals as billed", async () => {
  initTheme("dark", false);
  const keybindings = new KeybindingsManager({
    "app.interrupt": "ctrl+x", "app.message.copy": "ctrl+r",
    "app.model.select": "ctrl+m", "app.thinking.cycle": [],
    "app.tools.expand": "ctrl+o",
  });
  const state = {
    connected: true, busy: false, readOnly: true, controls: { model: true, thinking: true },
    usage: { cost: { total: 0.1234 } }, items: [], omittedItems: 0, revision: 0,
  };
  const panel = new SubagentPanel({ requestRender() {} }, {
    fg: (_color, text) => text, bold: (text) => text,
  }, keybindings, { state, capabilities: {} }, "Child", () => {}, () => {});
  for (const flag of [undefined, false, true]) {
    state.usage.cost.totalFromProvider = flag;
    const text = stripAnsi(panel.render(500).join("\n"));
    assert.match(text, /ctrl\+x close/);
    assert.match(text, /ctrl\+r return/);
    assert.match(text, /ctrl\+m model/);
    assert.match(text, /unbound thinking/);
    assert.match(text, /ctrl\+o details/);
    assert.ok(text.includes(`$0.1234 ${flag === true ? "billed" : "est."}`));
    if (flag !== true) assert.doesNotMatch(text, /billed/);
  }
});

test("Pi subagent overlay does not report an answer-waiting dialog", async () => {
  let options;
  await runSubagentDialog({ ui: { custom(_factory, value) {
    options = value;
    return Promise.resolve({ action: "cancel" });
  } } }, {}, "Child");
  assert.equal(options.overlay, true);
  assert.equal(options.blocked, undefined);
});
