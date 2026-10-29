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
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function waitForProcessExit(pid) {
  await new Promise((resolve, reject) => {
    let pollTimer;
    const deadline = setTimeout(() => {
      clearTimeout(pollTimer);
      reject(new Error(`Timed out waiting for child process ${pid} exit`));
    }, 2_000);
    const check = () => {
      try {
        process.kill(pid, 0);
      } catch (error) {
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
        if (existsSync(marker)) {
          finish(undefined, readFileSync(marker, "utf8"));
          return;
        }
      } catch (error) {
        finish(error);
        return;
      }
      pollTimer = setTimeout(check, POLL_INTERVAL_MS);
    };
    deadlineTimer = setTimeout(() => {
      finish(new Error(`Timed out waiting for child marker ${name}`));
    }, DEADLINE_MS);
    check();
  });
}

async function createHarness(t, { delayStartup = false, delayRunStart = false, delayAcceptance = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-subagent-rpc-lifecycle-"));
  const directory = join(root, "child-state");
  await mkdir(directory);
  const personaDirectory = join(root, "personas");
  await mkdir(personaDirectory);
  await writeFile(join(personaDirectory, "rpc-worker.md"), `---\nname: rpc-worker\ndescription: Run a bounded child task\n---\nComplete the assigned task.\n`);
  await writeFile(join(root, "parent.jsonl"), "{}\n");

  const tools = new Map();
  const events = new Map();
  const policyCalls = [];
  const context = {
    cwd: root,
    mode: "tui",
    hasUI: true,
    model: { provider: "test-provider", id: "test-model" },
    scopedModels: [],
    sessionManager: {
      getSessionId: () => "subagent-rpc-lifecycle-parent",
      getSessionFile: () => join(root, "parent.jsonl"),
      getBranch: () => [],
    },
    ui: {},
  };
  subagentsModule.default({
    getThinkingLevel: () => "off",
    appendEntry() {},
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand() {},
    registerShortcut() {},
    on(name, listener) { events.set(name, listener); },
  }, {
    personaDirectory,
    piLaunchPolicy(input) {
      policyCalls.push(input);
      return {
        args: [...input.args],
        cwd: input.cwd,
        env: {
          ...input.env,
          PI_SUBAGENT_TEST_DIRECTORY: directory,
          PI_SUBAGENT_TEST_DELAY_STARTUP: String(Number(delayStartup)),
          PI_SUBAGENT_TEST_DELAY_RUN_START: String(Number(delayRunStart)),
          PI_SUBAGENT_TEST_DELAY_ACCEPTANCE: String(Number(delayAcceptance)),
        },
        invocation: { command: process.execPath, args: [fixturePath] },
      };
    },
  });
  events.get("session_start")({}, context);

  t.after(async () => {
    try {
      await withDeadline(Promise.resolve(events.get("session_shutdown")?.({}, context)), "subagent shutdown", 2_000);
    } catch {
      // Kill the fixture below if shutdown cannot stop it.
    }
    const pidPath = join(directory, "child.pid");
    if (existsSync(pidPath) && !existsSync(join(directory, "child-stopped.marker"))) {
      const pid = Number(readFileSync(pidPath, "utf8"));
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, "SIGKILL");
          await waitForProcessExit(pid);
        } catch { /* The child has already exited or could not be killed. */ }
      }
    }
    await rm(root, { recursive: true, force: true });
  });

  return { context, directory, policyCalls, tool: tools.get("subagent") };
}

async function shortLocalScript(t, cwd) {
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false },
    defaultTools: ["+codemode"] });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: join(cwd, "agent"), settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    systemPrompt: "", appendSystemPrompt: [], additionalExtensionPaths: ["builtin:codemode"],
    extensionFactories: [{ name: "codemode", builtin: true, factory: createCodemodeExtension({ models: false }) }] });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const provider = fauxProvider({ provider: "delegation-wait-guide" });
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null,
    allowModelNetwork: false, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(provider.provider);
  const { session } = await createAgentSession({ cwd, agentDir: join(cwd, "agent"), resourceLoader, settingsManager,
    modelRuntime, sessionManager: SessionManager.inMemory(cwd), model: provider.getModel() });
  t.after(() => session.dispose());
  const errors = [];
  await session.bindExtensions({ mode: "print", onError: (error) => errors.push(error) });
  provider.setResponses([
    fauxAssistantMessage(fauxToolCall("codemode", { code: '// @options: {"timeout_ms":1000}\nreturn await Promise.all([Promise.resolve(2 + 3), Promise.resolve("saved evidence")]);' }),
      { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  await session.prompt("Complete independent local work while the child runs.");
  assert.deepEqual(errors, []);
  const result = session.messages.findLast((message) => message.role === "toolResult" && message.toolName === "codemode");
  assert.ok(result);
  assert.equal(result.isError, false, JSON.stringify(result.content));
  assert.deepEqual(result.details.calls, [], "the short script does not start or wait for child work");
  return JSON.parse(result.content.filter((item) => item.type === "text").at(-1).text);
}

function createInput() {
  return {
    action: "create",
    runtime: "pi",
    persona: "rpc-worker",
    lifetime: "task",
    name: "rpc-child",
    purpose: "Test child RPC lifecycle",
    prompt: "Complete the task through the child RPC process.",
    wait_for_result: false,
  };
}

test("parent cancellation reaches a delayed asynchronous start before run acceptance", { timeout: 25_000 }, async (t) => {
  const harness = await createHarness(t, { delayStartup: true, delayRunStart: true });
  const parent = new AbortController();
  const starting = harness.tool.execute("create-rpc-child", createInput(), parent.signal, undefined, harness.context);

  await waitForMarker(harness.directory, "startup-waiting");
  assert.equal(existsSync(join(harness.directory, "prompt-received.marker")), false);
  await writeFile(join(harness.directory, "release-startup"), "ready");
  await waitForMarker(harness.directory, "prompt-received");
  assert.equal(existsSync(join(harness.directory, "agent-started.marker")), false);

  parent.abort(new Error("Parent stopped the delayed start"));
  const result = await withDeadline(starting, "cancelled asynchronous start");
  assert.equal(result.details.ok, false);
  assert.equal(result.details.error.code, "CANCELLED");
  await waitForMarker(harness.directory, "clear-queue");
  await waitForMarker(harness.directory, "abort");
  assert.equal(existsSync(join(harness.directory, "agent-started.marker")), false);
  assert.equal(harness.policyCalls.length, 1);
  assert.ok(readFileSync(join(harness.directory, "child.pid"), "utf8").trim());
});

test("delayed RPC acceptance, result-wait cancellation, result delivery, and child cleanup", { timeout: 25_000 }, async (t) => {
  const harness = await createHarness(t, { delayStartup: true, delayAcceptance: true });
  const parent = new AbortController();
  const starting = harness.tool.execute("create-rpc-child", createInput(), parent.signal, undefined, harness.context);

  await waitForMarker(harness.directory, "startup-waiting");
  await writeFile(join(harness.directory, "release-startup"), "ready");
  await waitForMarker(harness.directory, "prompt-received");
  await waitForMarker(harness.directory, "agent-started");

  const started = await withDeadline(starting, "async start after agent_start");
  assert.equal(started.details.ok, true, started.content[0]?.text);
  const id = started.details.subagent.id;
  assert.equal(started.details.subagent.status, "running");
  assert.equal(harness.policyCalls.length, 1);
  assert.equal(existsSync(join(harness.directory, "prompt-accepted.marker")), false);
  parent.abort(new Error("Parent turn ended after the child run started"));

  await writeFile(join(harness.directory, "release-acceptance"), "ready");
  await waitForMarker(harness.directory, "prompt-accepted");

  const resultWait = new AbortController();
  const waitingForResult = harness.tool.execute("cancel-result-wait", {
    action: "result",
    id,
  }, resultWait.signal, undefined, harness.context);
  resultWait.abort(new Error("Cancel only this result wait"));
  const cancelledWait = await withDeadline(waitingForResult, "cancelled result wait");
  assert.equal(cancelledWait.details.ok, false);
  assert.equal(cancelledWait.details.error.code, "CANCELLED");
  assert.match(cancelledWait.content[0].text, /background run and result delivery remain pending/);

  await writeFile(join(harness.directory, "release-completion"), "ready");
  await waitForMarker(harness.directory, "completion-emitted");
  const returned = await withDeadline(harness.tool.execute("return-child-result", {
    action: "result",
    id,
  }, undefined, undefined, harness.context), "actual child result");
  assert.equal(returned.details.ok, true, returned.content[0]?.text);
  assert.match(returned.content[0].text, /RPC child completed the assigned task\./);
  assert.equal(existsSync(join(harness.directory, "abort.marker")), false);
  assert.equal(existsSync(join(harness.directory, "clear-queue.marker")), false);

  const pid = Number(readFileSync(join(harness.directory, "child.pid"), "utf8"));
  const stopped = await withDeadline(harness.tool.execute("stop-rpc-child", {
    action: "stop",
    id,
  }, undefined, undefined, harness.context), "child stop");
  assert.equal(stopped.details.subagent.status, "stopped");
  await waitForMarker(harness.directory, "child-stopped");
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("local work and status checks leave a running child for one direct result wait", { timeout: 25_000 }, async (t) => {
  const harness = await createHarness(t);
  const started = await withDeadline(harness.tool.execute("start-child-once", createInput(),
    undefined, undefined, harness.context), "child start");
  assert.equal(started.details.ok, true, started.content[0]?.text);
  const id = started.details.subagent.id;
  await waitForMarker(harness.directory, "agent-started");

  const localFacts = await shortLocalScript(t, harness.context.cwd);
  assert.deepEqual(localFacts, [5, "saved evidence"]);
  const status = await harness.tool.execute("child-status", { action: "status", id },
    undefined, undefined, harness.context);
  assert.equal(status.details.subagent.status, "running");
  assert.equal(existsSync(join(harness.directory, "completion-emitted.marker")), false);

  // This parent call has no codemode script deadline and does not dispatch another prompt.
  let delivered = false;
  const waiting = harness.tool.execute("direct-result-wait", { action: "result", id },
    undefined, undefined, harness.context).then((result) => { delivered = true; return result; });
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal(delivered, false, "the direct wait outlives the completed local script's 1000-ms deadline");
  await writeFile(join(harness.directory, "release-completion"), "ready");
  const result = await withDeadline(waiting, "direct result");
  assert.equal(result.details.ok, true, result.content[0]?.text);
  assert.match(result.content[0].text, /RPC child completed the assigned task\./);
  assert.equal(harness.policyCalls.length, 1, "status and result do not restart the child");
  assert.equal(readFileSync(join(harness.directory, "prompt-received.marker"), "utf8").split("\n", 1)[0], "1",
    "the original task is dispatched once; its reads are not replayed");
  assert.equal(existsSync(join(harness.directory, "abort.marker")), false);
  const duplicate = await harness.tool.execute("no-second-delivery", { action: "result", id },
    undefined, undefined, harness.context);
  assert.equal(duplicate.details.ok, false);
  assert.match(duplicate.details.error.message, /No pending asynchronous result/);
});

test("startup cancellation returns before readiness and retry shares startup and delivers once", { timeout: 25_000 }, async (t) => {
  const harness = await createHarness(t, { delayStartup: true });
  const parent = new AbortController();
  const cancelledStart = harness.tool.execute("cancel-during-startup", createInput(), parent.signal, undefined, harness.context);
  await waitForMarker(harness.directory, "startup-waiting");

  parent.abort(new Error("Cancel before child readiness"));
  const cancelled = await withDeadline(cancelledStart, "startup cancellation");
  assert.equal(cancelled.details.error.code, "CANCELLED");
  const id = cancelled.details.subagent.id;
  assert.equal(existsSync(join(harness.directory, "prompt-received.marker")), false);

  const retry = harness.tool.execute("retry-after-startup", {
    action: "prompt",
    id,
    prompt: "Retry the task after child readiness.",
    wait_for_result: false,
  }, undefined, undefined, harness.context);
  await writeFile(join(harness.directory, "release-startup"), "ready");
  await waitForMarker(harness.directory, "prompt-received");
  const started = await withDeadline(retry, "retry after startup");
  assert.equal(started.details.ok, true, started.content[0]?.text);
  assert.equal(readFileSync(join(harness.directory, "prompt-received.marker"), "utf8").split("\n", 1)[0], "1");

  await writeFile(join(harness.directory, "release-completion"), "ready");
  await waitForMarker(harness.directory, "completion-emitted");
  const returned = await withDeadline(harness.tool.execute("deliver-retried-result", {
    action: "result",
    id,
  }, undefined, undefined, harness.context), "retried result");
  assert.equal(returned.details.ok, true, returned.content[0]?.text);
  assert.match(returned.content[0].text, /RPC child completed the assigned task\./);
  const duplicate = await harness.tool.execute("duplicate-retried-result", { action: "result", id }, undefined, undefined, harness.context);
  assert.equal(duplicate.details.ok, false);
  assert.match(duplicate.details.error.message, /No pending asynchronous result/);
  assert.equal(readFileSync(join(harness.directory, "prompt-received.marker"), "utf8").split("\n", 1)[0], "1");
});
