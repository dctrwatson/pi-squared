import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { InMemoryCredentialStore, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, createAgentSession } from "@earendil-works/pi-coding-agent";
import { createCodemodeExtension } from "../../node_modules/@earendil-works/pi-coding-agent/dist/extensions/codemode/index.js";

const subagentsModule = await import("../../extensions/subagents/index.ts");
const fixturePath = fileURLToPath(new URL("./fixtures/subagent-rpc-child.mjs", import.meta.url));
const DEADLINE_MS = 8_000;
const POLL_INTERVAL_MS = 20;

function withDeadline(promise, label, timeoutMs = DEADLINE_MS) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeoutMs);
  })]).finally(() => clearTimeout(timer));
}

async function waitForProcessExit(pid) {
  await new Promise((resolve, reject) => {
    let pollTimer;
    const deadline = setTimeout(() => { clearTimeout(pollTimer); reject(new Error(`Timed out waiting for child process ${pid} exit`)); }, 2_000);
    const check = () => {
      try { process.kill(pid, 0); }
      catch (error) {
        clearTimeout(deadline);
        if (error?.code === "ESRCH") resolve();
        else reject(error);
        return;
      }
      pollTimer = setTimeout(check, 20);
    };
    check();
  });
}

function waitForMarker(directory, name) {
  const marker = join(directory, `${name}.marker`);
  return new Promise((resolve, reject) => {
    let pollTimer;
    let deadlineTimer;
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(pollTimer);
      clearTimeout(deadlineTimer);
      if (error) reject(error);
      else resolve(value);
    };
    const check = () => {
      try {
        if (existsSync(marker)) { finish(undefined, readFileSync(marker, "utf8")); return; }
      } catch (error) { finish(error); return; }
      pollTimer = setTimeout(check, POLL_INTERVAL_MS);
    };
    deadlineTimer = setTimeout(() => finish(new Error(`Timed out waiting for child marker ${name}`)), DEADLINE_MS);
    check();
  });
}

async function createHarness(t, { delayStartup = false, delayRunStart = false, delayAcceptance = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-subagent-rpc-lifecycle-"));
  const directory = join(root, "child-state");
  await mkdir(directory);
  const personaDirectory = join(root, "personas");
  await mkdir(personaDirectory);
  await writeFile(join(personaDirectory, "rpc-worker.md"), "---\nname: rpc-worker\ndescription: Run a bounded child task\n---\nComplete the assigned task.\n");
  await writeFile(join(root, "parent.jsonl"), "{}\n");
  const tools = new Map();
  const events = new Map();
  const policyCalls = [];
  const context = {
    cwd: root, mode: "tui", hasUI: true, model: { provider: "test-provider", id: "test-model" }, scopedModels: [],
    sessionManager: { getSessionId: () => "subagent-rpc-lifecycle-parent", getSessionFile: () => join(root, "parent.jsonl"), getBranch: () => [] }, ui: {},
  };
  subagentsModule.default({ getThinkingLevel: () => "off", appendEntry() {},
    registerTool(tool) { tools.set(tool.name, tool); }, registerCommand() {}, registerShortcut() {}, registerEntryRenderer() {},
    on(name, listener) { events.set(name, listener); },
  }, {
    personaDirectory,
    piLaunchPolicy(input) {
      policyCalls.push(input);
      return { args: [...input.args], cwd: input.cwd, env: { ...input.env,
        PI_SUBAGENT_TEST_DIRECTORY: directory, PI_SUBAGENT_TEST_DELAY_STARTUP: String(Number(delayStartup)),
        PI_SUBAGENT_TEST_DELAY_RUN_START: String(Number(delayRunStart)), PI_SUBAGENT_TEST_DELAY_ACCEPTANCE: String(Number(delayAcceptance)),
      }, invocation: { command: process.execPath, args: [fixturePath] } };
    },
  });
  events.get("session_start")({}, context);
  t.after(async () => {
    try { await withDeadline(Promise.resolve(events.get("session_shutdown")?.({}, context)), "subagent shutdown", 2_000); }
    catch { /* Kill the fixture below if shutdown cannot stop it. */ }
    const pidPath = join(directory, "child.pid");
    if (existsSync(pidPath)) {
      const pid = Number(readFileSync(pidPath, "utf8"));
      if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(pid, "SIGKILL"); await waitForProcessExit(pid); }
        catch { /* The child has already exited. */ }
      }
    }
    await rm(root, { recursive: true, force: true });
  });
  const tool = tools.get("subagent");
  const call = (params, signal) => tool.execute("rpc-lifecycle-call", params, signal, undefined, context);
  return { context, directory, policyCalls, call };
}

async function shortLocalScript(t, cwd) {
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, defaultTools: ["+codemode"] });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: join(cwd, "agent"), settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    systemPrompt: "", appendSystemPrompt: [], additionalExtensionPaths: ["builtin:codemode"],
    extensionFactories: [{ name: "codemode", builtin: true, factory: createCodemodeExtension({ models: false }) }] });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const provider = fauxProvider({ provider: "delegation-wait-guide" });
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(provider.provider);
  const { session } = await createAgentSession({ cwd, agentDir: join(cwd, "agent"), resourceLoader, settingsManager,
    modelRuntime, sessionManager: SessionManager.inMemory(cwd), model: provider.getModel() });
  t.after(() => session.dispose());
  const errors = [];
  await session.bindExtensions({ mode: "print", onError: (error) => errors.push(error) });
  provider.setResponses([
    fauxAssistantMessage(fauxToolCall("codemode", { code: '// @options: {"timeout_ms":1000}\nreturn await Promise.all([Promise.resolve(2 + 3), Promise.resolve("saved evidence")]);' }), { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  await session.prompt("Complete independent local work while the child runs.");
  assert.deepEqual(errors, []);
  const result = session.messages.findLast((message) => message.role === "toolResult" && message.toolName === "codemode");
  assert.ok(result);
  assert.equal(result.isError, false, JSON.stringify(result.content));
  assert.deepEqual(result.details.calls, []);
  return JSON.parse(result.content.filter((item) => item.type === "text").at(-1).text);
}

function createInput() {
  return { action: "create", persona: "rpc-worker", lifetime: "task", name: "rpc-child", purpose: "Test child RPC lifecycle",
    prompt: "Complete the task through the child RPC process.", delivery: "automatic" };
}

function waitInput(runId) {
  return { action: "wait", run_ids: [runId] };
}

test("run IDs return before startup and cancelled waits do not cancel child startup", { timeout: 25_000 }, async (t) => {
  const harness = await createHarness(t, { delayStartup: true, delayRunStart: true });
  const created = await withDeadline(harness.call(createInput()), "durable run identity");
  assert.equal(created.details.ok, true, created.content[0]?.text);
  const runId = created.details.run_id;
  assert.ok(runId);
  await waitForMarker(harness.directory, "startup-waiting");
  const parent = new AbortController();
  const waiting = harness.call(waitInput(runId), parent.signal);
  parent.abort(new Error("Cancel only the startup wait"));
  const cancelled = await withDeadline(waiting, "cancelled startup wait");
  assert.equal(cancelled.details.error.code, "CANCELLED");
  assert.equal(existsSync(join(harness.directory, "abort.marker")), false);
  await writeFile(join(harness.directory, "release-startup"), "ready");
  await waitForMarker(harness.directory, "prompt-received");
  const stopped = await harness.call({ action: "cancel", id: runId });
  assert.equal(stopped.details.run.state, "cancelled");
  await waitForMarker(harness.directory, "clear-queue");
  await waitForMarker(harness.directory, "abort");
  await waitForMarker(harness.directory, "child-stopped");
  assert.equal(existsSync(join(harness.directory, "agent-started.marker")), false);
  assert.equal(harness.policyCalls.length, 1);
});

test("delayed RPC acceptance, cancelled wait, repeatable report, and child cleanup", { timeout: 25_000 }, async (t) => {
  const harness = await createHarness(t, { delayStartup: true, delayAcceptance: true });
  const parent = new AbortController();
  const created = await withDeadline(harness.call(createInput(), parent.signal), "run start");
  const id = created.details.child_id;
  const runId = created.details.run_id;
  await waitForMarker(harness.directory, "startup-waiting");
  await writeFile(join(harness.directory, "release-startup"), "ready");
  await waitForMarker(harness.directory, "agent-started");
  assert.equal(existsSync(join(harness.directory, "prompt-accepted.marker")), false);
  parent.abort(new Error("The parent create call already returned"));
  const waitAbort = new AbortController();
  const waiting = harness.call(waitInput(runId), waitAbort.signal);
  waitAbort.abort(new Error("Cancel only this result wait"));
  const cancelled = await withDeadline(waiting, "cancelled result wait");
  assert.equal(cancelled.details.error.code, "CANCELLED");
  await writeFile(join(harness.directory, "release-acceptance"), "ready");
  await waitForMarker(harness.directory, "prompt-accepted");
  await writeFile(join(harness.directory, "release-completion"), "ready");
  await waitForMarker(harness.directory, "completion-emitted");
  const returned = await withDeadline(harness.call(waitInput(runId)), "actual child report");
  assert.equal(returned.details.ok, true, returned.content[0]?.text);
  assert.equal(returned.details.runs[0].state, "completed");
  assert.equal(returned.details.runs[0].outcome, "completed");
  assert.match(returned.content[0].text, /RPC child completed the assigned task\./);
  const repeated = await harness.call(waitInput(runId));
  assert.deepEqual(repeated.details.runs, returned.details.runs, "durable run results are not consumed");
  assert.equal(existsSync(join(harness.directory, "abort.marker")), false);
  assert.equal(existsSync(join(harness.directory, "clear-queue.marker")), false);
  const pid = Number(readFileSync(join(harness.directory, "child.pid"), "utf8"));
  const stopped = await harness.call({ action: "stop", id });
  assert.equal(stopped.details.subagent.status, "stopped");
  await waitForMarker(harness.directory, "child-stopped");
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("local work and status checks leave the child running for a direct wait", { timeout: 25_000 }, async (t) => {
  const harness = await createHarness(t);
  const created = await harness.call(createInput());
  const id = created.details.child_id;
  const runId = created.details.run_id;
  await waitForMarker(harness.directory, "agent-started");
  assert.deepEqual(await shortLocalScript(t, harness.context.cwd), [5, "saved evidence"]);
  const status = await harness.call({ action: "status", id });
  assert.equal(status.details.subagent.status, "running");
  let delivered = false;
  const waiting = harness.call(waitInput(runId)).then((result) => { delivered = true; return result; });
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  assert.equal(delivered, false, "the direct wait outlives the local script deadline");
  await writeFile(join(harness.directory, "release-completion"), "ready");
  const result = await withDeadline(waiting, "direct result");
  assert.equal(result.details.runs[0].state, "completed");
  assert.equal(harness.policyCalls.length, 1);
  assert.equal(readFileSync(join(harness.directory, "prompt-received.marker"), "utf8").split("\n", 1)[0], "1");
  assert.equal(existsSync(join(harness.directory, "abort.marker")), false);
});

test("queued send receipts require actual child user-message delivery", { timeout: 25_000 }, async (t) => {
  const harness = await createHarness(t, { delayStartup: true });
  const created = await harness.call(createInput());
  const id = created.details.child_id;
  const runId = created.details.run_id;
  await waitForMarker(harness.directory, "startup-waiting");
  const queued = await harness.call({ action: "send", id, prompt: "Focus on actual delivery" });
  assert.equal(queued.details.message.status, "queued");
  await writeFile(join(harness.directory, "release-startup"), "ready");
  await waitForMarker(harness.directory, "steer-received");
  const accepted = await harness.call({ action: "status", id });
  assert.equal(accepted.details.runs[0].messages[0].status, "queued", "RPC acceptance is not delivery");
  await writeFile(join(harness.directory, "release-steering"), "ready");
  await waitForMarker(harness.directory, "steer-delivered");
  let delivered;
  for (let attempt = 0; attempt < 100; attempt++) {
    delivered = await harness.call({ action: "status", id });
    if (delivered.details.runs[0].messages[0].status === "delivered") break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(delivered.details.runs[0].messages[0].status, "delivered");
  await writeFile(join(harness.directory, "release-completion"), "ready");
  const result = await withDeadline(harness.call(waitInput(runId)), "report after steering");
  assert.equal(result.details.runs[0].messages[0].status, "delivered");
});

test("report settlement records queued leftovers as undelivered", { timeout: 25_000 }, async (t) => {
  const harness = await createHarness(t, { delayStartup: true });
  const created = await harness.call(createInput());
  const id = created.details.child_id;
  const runId = created.details.run_id;
  await waitForMarker(harness.directory, "startup-waiting");
  await harness.call({ action: "send", id, prompt: "This message stays queued" });
  await writeFile(join(harness.directory, "release-startup"), "ready");
  await waitForMarker(harness.directory, "steer-received");
  await writeFile(join(harness.directory, "release-completion"), "ready");
  const result = await withDeadline(harness.call(waitInput(runId)), "report with queued leftover");
  assert.equal(result.details.runs[0].state, "completed");
  assert.equal(result.details.runs[0].messages[0].status, "undelivered");
  assert.equal(existsSync(join(harness.directory, "steer-delivered.marker")), false);
  await waitForMarker(harness.directory, "child-stopped");
});

test("explicit startup cancellation fences old dispatch and permits a new run", { timeout: 25_000 }, async (t) => {
  const harness = await createHarness(t, { delayStartup: true });
  const created = await harness.call(createInput());
  const id = created.details.child_id;
  const cancelledRunId = created.details.run_id;
  await waitForMarker(harness.directory, "startup-waiting");
  const cancelled = await harness.call({ action: "cancel", id: cancelledRunId });
  assert.equal(cancelled.details.run.state, "cancelled");
  assert.equal(existsSync(join(harness.directory, "prompt-received.marker")), false);
  await rm(join(harness.directory, "startup-waiting.marker"));
  const retry = await harness.call({ action: "prompt", id, prompt: "Retry after cancellation", delivery: "automatic" });
  assert.equal(retry.details.ok, true, retry.content[0]?.text);
  assert.notEqual(retry.details.run_id, cancelledRunId);
  await waitForMarker(harness.directory, "startup-waiting");
  await writeFile(join(harness.directory, "release-startup"), "ready");
  await waitForMarker(harness.directory, "prompt-received");
  await writeFile(join(harness.directory, "release-completion"), "ready");
  const returned = await withDeadline(harness.call(waitInput(retry.details.run_id)), "retried report");
  assert.equal(returned.details.runs[0].state, "completed");
  assert.equal(harness.policyCalls.length, 2);
  const old = await harness.call(waitInput(cancelledRunId));
  assert.equal(old.details.runs[0].state, "cancelled");
  assert.equal(readFileSync(join(harness.directory, "prompt-received.marker"), "utf8").split("\n", 1)[0], "1");
});
