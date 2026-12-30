import test from "node:test";
import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const subagents = await import("../../extensions/subagents/index.ts");
const { PiRpcBackend } = await import("../../extensions/subagents/pi-backend.ts");
const { SubagentRpcClient } = await import("../../extensions/subagents/rpc.ts");

function registryContext(root, branch = []) {
  return {
    cwd: root,
    model: { provider: "test-provider", id: "parent-model" },
    scopedModels: [],
    sessionManager: {
      getSessionId: () => "launch-policy-parent",
      getSessionFile: () => join(root, "parent.jsonl"),
      getBranch: () => branch,
    },
  };
}

function testPiApi(entries = []) {
  return {
    getThinkingLevel: () => "off",
    appendEntry(customType, data) { entries.push({ type: "custom", customType, data }); },
  };
}

function testBackendFactory(calls) {
  return (options) => {
    calls.push(options);
    const run = { id: `launch-run-${calls.length}`, runtime: "pi" };
    return {
      runtime: "pi",
      displayName: "Launch test backend",
      capabilities: {
        extensionUi: false,
        steering: false,
        queuedFollowUp: false,
        settledFollowUp: false,
        modelControls: false,
        thinkingControls: false,
        sessionHistory: false,
        sessionFile: false,
        usage: false,
        toolOutput: false,
      },
      async start() {},
      async stop() {},
      getDiagnostics() { return ""; },
      async prompt(message) {
        options.onEvent({ type: "run_started", run });
        options.onEvent({
          type: "message_completed",
          run,
          message: { role: "assistant", text: `Started: ${message}`, thinking: "", stopReason: "stop" },
        });
        options.onEvent({ type: "run_settled", run });
        return { run };
      },
      async steer() {},
      async followUp() { return { run }; },
      async abort() {},
      async getState() {
        return {
          connection: { id: `launch-connection-${calls.length}`, runtime: "pi" },
          thinkingLevel: "off",
          isStreaming: false,
          isCompacting: false,
        };
      },
      async getHistory() { return []; },
      async getSessionStats() { return {}; },
      async getAvailableModels() { return []; },
      async setModel() { throw new Error("Unsupported"); },
      async cycleModel() { return null; },
      async setThinkingLevel() {},
      async cycleThinkingLevel() { return null; },
      respondToExtensionUI() {},
    };
  };
}

async function tempRoot(t, prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("Pi launch policy is wired through the extension and runs for fresh and restored children", async (t) => {
  const root = await tempRoot(t, "pi-subagent-launch-policy-");
  await writeFile(join(root, "parent.jsonl"), "{}\n");
  const entries = [];
  const backendOptions = [];
  let rpcOptions;
  const policyCalls = [];
  const onProcess = () => {};
  const context = registryContext(root);
  const policy = (input, parentContext, stored) => {
    policyCalls.push({ input, parentContext, stored });
    return {
      args: [...input.args, "--no-context-files"],
      cwd: join(root, "child-worktree"),
      env: { ...input.env, PI_CHILD_POLICY_MARKER: "not-persistent" },
      invocation: { command: "/pinned/pi", args: ["--host-cli", ...input.args, "--no-context-files"] },
      onProcess,
    };
  };
  const tools = new Map();
  const events = new Map();
  const personaDirectory = join(root, "personas");
  await mkdir(personaDirectory);
  await writeFile(join(personaDirectory, "launch-probe.md"), `---\nname: launch-probe\ndescription: Check child launch setup\n---\nUse the supplied scope.\n`);

  assert.equal(subagents.SUBAGENT_EXTENSION_CAPABILITIES.piLaunchPolicy, true);
  subagents.default({
    getThinkingLevel: () => "off",
    appendEntry(customType, data) { entries.push({ type: "custom", customType, data }); },
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand() {},
    registerShortcut() {},
    registerEntryRenderer() {},
    on(name, listener) { events.set(name, listener); },
  }, {
    personaDirectory,
    backendFactory: (options) => {
      new PiRpcBackend(options, (captured) => {
        rpcOptions = captured;
        return {};
      });
      return testBackendFactory(backendOptions)(options);
    },
    piLaunchPolicy: policy,
  });
  events.get("session_start")({}, context);

  const result = await tools.get("subagent").execute("launch-policy", {
    action: "create",
    mode: "fresh",
    name: "policy-probe",
    persona: "launch-probe",
    purpose: "Verify the child launch hook",
    lifetime: "task",
    prompt: "Start with the launch policy",
    context: " \r\n{\"launchToken\":\"synthetic-exact-context\"}\t ",
    delivery: "wait",
    target_contract: { targets: ["src/change.ts"] },
  }, undefined, undefined, context);

  assert.equal(result.details.ok, true, result.content[0]?.text);
  assert.equal(policyCalls.length, 1);
  assert.equal(policyCalls[0].parentContext, context);
  assert.deepEqual(policyCalls[0].input.requestContext, {
    action: "create", context: " \r\n{\"launchToken\":\"synthetic-exact-context\"}\t ", toolCallId: "launch-policy",
  });
  assert.equal(policyCalls[0].stored.lastRunId, result.details.runs[0].id);
  assert.equal(Object.isFrozen(policyCalls[0].input), true);
  assert.equal(Object.isFrozen(policyCalls[0].input.requestContext), true);
  assert.throws(() => { policyCalls[0].input.requestContext.context = "changed"; }, TypeError);
  assert.equal(backendOptions[0].requestContext, undefined);
  assert.equal(rpcOptions.requestContext, undefined);
  assert.equal(backendOptions[0].onProcess, onProcess);
  assert.equal(rpcOptions.onProcess, onProcess);
  assert.equal(Object.hasOwn(policyCalls[0].input, "onProcess"), false);
  assert.equal(Object.hasOwn(policyCalls[0].stored, "onProcess"), false);
  assert.doesNotMatch(JSON.stringify(tools.get("subagent").parameters), /onProcess/);
  assertNoProcessObserver(entries);
  assert.doesNotMatch(JSON.stringify(entries), /"requestContext"/);
  assert.equal(Object.isFrozen(policyCalls[0].input.args), true);
  assert.equal(Object.isFrozen(policyCalls[0].input.env), true);
  assert.equal(Object.isFrozen(policyCalls[0].stored), true);
  assert.equal(Object.isFrozen(policyCalls[0].stored.selectedSkillPaths), true);
  assert.deepEqual(policyCalls[0].stored.targetContract, { targets: ["src/change.ts"] });
  assert.equal(Object.isFrozen(policyCalls[0].stored.targetContract), true);
  assert.equal(Object.isFrozen(policyCalls[0].stored.targetContract.targets), true);
  assert.ok(policyCalls[0].input.args.includes("--mode"));
  assert.equal(backendOptions[0].cwd, join(root, "child-worktree"));
  assert.ok(backendOptions[0].args.includes("--no-context-files"));
  assert.equal(backendOptions[0].env.PI_CHILD_POLICY_MARKER, "not-persistent");
  assert.equal(rpcOptions.env.PI_CHILD_POLICY_MARKER, "not-persistent");
  assert.deepEqual(rpcOptions.invocation, backendOptions[0].invocation);
  assert.deepEqual(backendOptions[0].invocation, policyCalls[0].stored.runtime === "pi"
    ? { command: "/pinned/pi", args: ["--host-cli", ...policyCalls[0].input.args, "--no-context-files"] }
    : undefined);
  assert.doesNotMatch(JSON.stringify(entries), /PI_CHILD_POLICY_MARKER|not-persistent|pinned\/pi/);

  const branch = entries;
  const restoredContext = registryContext(root, branch);
  const restoredCalls = [];
  const restoredRegistry = new subagents.PersistentSubagentRegistry(
    testPiApi(),
    testBackendFactory(restoredCalls),
    undefined,
    policy,
  );
  restoredRegistry.restore(restoredContext);
  const restoredId = result.details.subagent.id;
  const restoredResult = await restoredRegistry.prompt(restoredContext, restoredId, "Resume with the launch policy");
  assert.equal(restoredResult.text, "Started: Resume with the launch policy");
  assert.equal(policyCalls.length, 2);
  assert.equal(policyCalls[1].input.requestContext, undefined);
  assert.equal(Object.hasOwn(policyCalls[1].input, "requestContext"), false);
  assert.deepEqual(policyCalls[1].stored.targetContract, { targets: ["src/change.ts"] });
  assert.equal(Object.isFrozen(policyCalls[1].stored.targetContract.targets), true);
  assert.equal(restoredCalls.length, 1);
  assert.equal(restoredCalls[0].env.PI_CHILD_POLICY_MARKER, "not-persistent");
  assert.equal(restoredCalls[0].invocation.command, "/pinned/pi");
  assert.equal(restoredCalls[0].onProcess, onProcess);
  assertNoProcessObserver(restoredRegistry.listRuns());
  assertNoProcessObserver(restoredRegistry.runtimeMetadataFor(restoredId));
  assert.doesNotMatch(await savedFiles(root), /onProcess/);
  assert.doesNotMatch(JSON.stringify(branch), /PI_CHILD_POLICY_MARKER|not-persistent|pinned\/pi/);
  await restoredRegistry.shutdown();
});

test("Pi launch policy applies to fork launches and preserves normal launch defaults without a hook", async (t) => {
  const root = await tempRoot(t, "pi-subagent-launch-fork-");
  const parentFile = join(root, "parent.jsonl");
  await writeFile(parentFile, '{"type":"session","version":3,"id":"parent","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n');
  const context = registryContext(root);
  const backendOptions = [];
  const policyInputs = [];
  const policy = (input, _context, _stored) => {
    policyInputs.push(input);
    return { args: [...input.args, "--no-approve"], cwd: input.cwd, env: input.env };
  };
  const registry = new subagents.PersistentSubagentRegistry(
    testPiApi(),
    testBackendFactory(backendOptions),
    undefined,
    policy,
  );
  registry.restore(context);
  const fork = registry.create(context, {
    mode: "fork",
    parentSessionFile: parentFile,
    name: "fork-policy",
    purpose: "Check a fork launch",
  });
  await registry.prompt(context, fork.id, "Start the fork");
  assert.ok(policyInputs[0].args.includes("--fork"));
  assert.equal(policyInputs[0].requestContext, undefined);
  assert.ok(backendOptions[0].args.includes("--no-approve"));
  assert.equal(backendOptions[0].env.PATH, process.env.PATH);
  assert.equal(backendOptions[0].invocation, undefined);
  await registry.shutdown();

  const noHookCalls = [];
  const noHookRegistry = new subagents.PersistentSubagentRegistry(testPiApi(), testBackendFactory(noHookCalls));
  noHookRegistry.restore(context);
  const fresh = noHookRegistry.create(context, { mode: "fresh", name: "default-policy", purpose: "Check defaults" });
  await noHookRegistry.prompt(context, fresh.id, "Use default Pi launch settings");
  assert.equal(Object.hasOwn(noHookCalls[0], "env"), false);
  assert.equal(Object.hasOwn(noHookCalls[0], "invocation"), false);
  assert.equal(Object.hasOwn(noHookCalls[0], "onProcess"), false);
  await noHookRegistry.shutdown();
});

test("Pi launch policy rejection prevents backend creation and retains a durable failed run", async (t) => {
  const root = await tempRoot(t, "pi-subagent-launch-failure-");
  const context = registryContext(root);
  const entries = [];
  const backendCalls = [];
  const registry = new subagents.PersistentSubagentRegistry(
    testPiApi(entries),
    testBackendFactory(backendCalls),
    undefined,
    () => { throw new Error("policy rejected launch"); },
  );
  registry.restore(context);
  const stored = registry.create(context, { mode: "fresh", name: "rejected-policy", purpose: "Check rejection" });
  const before = structuredClone(entries);
  await assert.rejects(registry.prompt(context, stored.id, "Do not start"), /policy rejected launch/);
  assert.equal(backendCalls.length, 0);
  assert.deepEqual(entries.slice(0, before.length), before);
  const failed = registry.runsFor(stored.id).at(-1);
  assert.equal(failed.state, "failed");
  assert.match(failed.error, /policy rejected launch/);
  assert.ok(entries.slice(before.length).some(({ data }) => data.runs?.some(({ id }) => id === failed.id)));
  assert.equal(registry.resolve(stored.id).controller, undefined);
  await registry.shutdown();

  const invalidCalls = [];
  const invalidRegistry = new subagents.PersistentSubagentRegistry(
    testPiApi(),
    testBackendFactory(invalidCalls),
    undefined,
    (input) => ({ args: ["bad\0argument"], cwd: input.cwd, env: input.env }),
  );
  invalidRegistry.restore(context);
  const invalidStored = invalidRegistry.create(context, { mode: "fresh", name: "invalid-policy", purpose: "Check result validation" });
  await assert.rejects(invalidRegistry.prompt(context, invalidStored.id, "Do not start"), /without null characters/);
  assert.equal(invalidCalls.length, 0);
  await invalidRegistry.shutdown();
});

test("controlled Pi environment and invocation pass through PiRpcBackend to RPC spawn without persistence", async (t) => {
  const root = await tempRoot(t, "pi-subagent-launch-rpc-");
  const env = { PI_POLICY_SECRET: "transient-child-value" };
  const invocation = { command: process.execPath, args: ["-e", `
    const readline = require("node:readline");
    const input = readline.createInterface({ input: process.stdin });
    input.on("line", (line) => {
      const request = JSON.parse(line);
      process.stdout.write(JSON.stringify({
        type: "response", id: request.id, success: true,
        data: { marker: process.env.PI_POLICY_SECRET, inherited: process.env.PI_POLICY_PARENT_ONLY || null },
      }) + "\\n");
    });
  `] };
  let rpcOptions;
  const fakeRpc = {
    async start() {}, async stop() {}, getStderr() { return ""; },
    async prompt() {}, async steer() {}, async followUp() {}, async abort() {},
    async getState() { return {}; }, async getMessages() { return []; }, async getSessionStats() { return {}; },
    async getAvailableModels() { return []; }, async setModel() { return {}; }, async cycleModel() { return null; },
    async setThinkingLevel() {}, async cycleThinkingLevel() { return null; }, respondToExtensionUI() {},
  };
  new PiRpcBackend({ cwd: root, args: ["--mode", "rpc"], env, invocation, onEvent() {}, onExit() {} }, (options) => {
    rpcOptions = options;
    return fakeRpc;
  });
  assert.deepEqual(rpcOptions.env, env);
  assert.deepEqual(rpcOptions.invocation, invocation);

  const child = new SubagentRpcClient({
    cwd: root,
    args: rpcOptions.args,
    env: rpcOptions.env,
    invocation: rpcOptions.invocation,
    onOutput() {},
    onExit() {},
  });
  await child.start();
  const state = await child.getState();
  assert.deepEqual(state, { marker: "transient-child-value", inherited: null });
  await child.stop();
  // A normal caller without an observer can still restart after native close.
  await child.start();
  assert.deepEqual(await child.getState(), state);
  await child.stop();
});

async function savedFiles(root) {
  const texts = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const target = join(root, entry.name);
    if (entry.isDirectory()) texts.push(...await savedFiles(target));
    else if (entry.isFile()) texts.push(await readFile(target, "utf8"));
  }
  return texts.join("\n");
}

async function extensionHarness(t, policy) {
  const root = await tempRoot(t, "pi-subagent-request-context-");
  const entries = [];
  const tools = new Map();
  const events = new Map();
  const calls = [];
  const personaDirectory = join(root, "personas");
  await mkdir(personaDirectory);
  await writeFile(join(personaDirectory, "probe.md"), "---\nname: probe\ndescription: Test request binding\n---\nSynthetic only.\n");
  subagents.default({
    ...testPiApi(entries), registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand() {}, registerShortcut() {}, registerEntryRenderer() {}, on(name, listener) { events.set(name, listener); },
  }, { personaDirectory, backendFactory: testBackendFactory(calls), piLaunchPolicy: policy });
  const context = registryContext(root, entries);
  events.get("session_start")({}, context);
  t.after(() => events.get("session_shutdown")());
  return { root, entries, calls, context, tool: tools.get("subagent") };
}

test("tool request metadata is captured before create yields and also accompanies a dormant child's first prompt", async (t) => {
  const policies = [];
  const h = await extensionHarness(t, (input, parent, stored) => {
    policies.push({ input, parent, stored });
    return { ...input };
  });
  const raw = " \r\n{\"hostToken\":\"exact-untrimmed\"} \t";
  const params = { action: "create", persona: "probe", prompt: "Original task", context: raw, delivery: "automatic" };
  const pending = h.tool.execute("create-native-call", params, undefined, undefined, h.context);
  params.context = "Caller changed the input after dispatch";
  const created = await pending;
  await h.tool.execute("wait-create", { action: "wait", run_ids: [created.details.run_id] }, undefined, undefined, h.context);
  assert.deepEqual(policies[0].input.requestContext, { action: "create", context: raw, toolCallId: "create-native-call" });
  assert.equal(policies[0].stored.lastRunId, created.details.run_id);
  assert.equal(policies[0].parent, h.context);
  assert.equal(Object.isFrozen(policies[0].input.requestContext), true);
  assert.equal(h.calls[0].requestContext, undefined, "returning the input does not forward request metadata to the backend");
  assert.ok(!JSON.stringify(h.calls[0].env).includes("exact-untrimmed"));
  assert.ok(!JSON.stringify(h.calls[0].args).includes("exact-untrimmed"));

  const dormant = await h.tool.execute("dormant-create", { action: "create", persona: "probe", purpose: "Dormant request" },
    undefined, undefined, h.context);
  const prompted = await h.tool.execute("prompt-native-call", { action: "prompt", id: dormant.details.subagent.id,
    prompt: "First retained prompt", context: "\t exact follow-up context \r\n", delivery: "automatic" }, undefined, undefined, h.context);
  await h.tool.execute("wait-prompt", { action: "wait", run_ids: [prompted.details.run_id] }, undefined, undefined, h.context);
  assert.deepEqual(policies[1].input.requestContext, { action: "prompt", context: "\t exact follow-up context \r\n", toolCallId: "prompt-native-call" });
  assert.equal(policies[1].stored.lastRunId, prompted.details.run_id);
  assert.notEqual(policies[1].stored.lastRunId, created.details.run_id);
  assert.doesNotMatch(await savedFiles(h.root), /"requestContext"|"toolCallId"/);
});

test("request snapshots survive caller mutation and controller recreation without persisting raw data", async (t) => {
  const root = await tempRoot(t, "pi-subagent-transient-request-");
  const entries = [];
  const backendCalls = [];
  const observed = [];
  const registry = new subagents.PersistentSubagentRegistry(testPiApi(entries), testBackendFactory(backendCalls), undefined,
    (input, _parent, stored) => { observed.push({ input, stored }); return { ...input }; });
  const ctx = registryContext(root, entries);
  registry.restore(ctx);
  const child = registry.create(ctx, { mode: "fresh", name: "request-snapshot", purpose: "Test ephemeral launch data", lifetime: "task" });
  const first = { action: "create", context: " RAW_CAPTURE_ONLY_NOT_PROMPT_913 \r\n", toolCallId: "original-call" };
  const options = { requestContext: first };
  const run = registry.startPrompt(ctx, child.id, "Task text without the raw launch data", options);
  first.context = "modified";
  first.toolCallId = "modified-call";
  options.requestContext = { action: "prompt", context: "replacement", toolCallId: "replacement-call" };
  await registry.wait([run.id]);
  assert.deepEqual(observed[0].input.requestContext, { action: "create", context: " RAW_CAPTURE_ONLY_NOT_PROMPT_913 \r\n", toolCallId: "original-call" });
  assert.equal(observed[0].stored.lastRunId, run.id);
  assert.equal(Object.isFrozen(observed[0].input.requestContext), true);
  assert.throws(() => { observed[0].input.requestContext.action = "prompt"; }, TypeError);
  assert.throws(() => { observed[0].stored.scopedModels.push({}); }, TypeError);

  await registry.setLifetime(child.id, "persistent");
  const next = registry.startPrompt(ctx, child.id, "A new prompt after controller replacement", {
    requestContext: { action: "prompt", toolCallId: "new-parent-call" },
  });
  await registry.wait([next.id]);
  assert.equal(backendCalls.length, 2);
  assert.equal(observed.length, 2);
  assert.deepEqual(observed[1].input.requestContext, { action: "prompt", context: undefined, toolCallId: "new-parent-call" });
  assert.equal(observed[1].stored.lastRunId, next.id);
  for (const call of backendCalls) assert.equal(call.requestContext, undefined);
  assert.doesNotMatch(JSON.stringify({ entries, runs: registry.listRuns(), metadata: registry.runtimeMetadataFor(child.id) }),
    /RAW_CAPTURE_ONLY_NOT_PROMPT_913|original-call|new-parent-call|requestContext/);
  assert.doesNotMatch(await savedFiles(root), /RAW_CAPTURE_ONLY_NOT_PROMPT_913|original-call|new-parent-call|requestContext/);
  await registry.shutdown();
});

test("request-aware policy rejection fails the exact durable run without constructing a backend", async (t) => {
  const root = await tempRoot(t, "pi-subagent-request-rejection-");
  const calls = [];
  const entries = [];
  let rejectedRun;
  const registry = new subagents.PersistentSubagentRegistry(testPiApi(entries), testBackendFactory(calls), undefined,
    (input, _ctx, stored) => {
      assert.deepEqual(input.requestContext, { action: "create", context: "reject-this-request", toolCallId: "rejected-native-call" });
      rejectedRun = stored.lastRunId;
      throw new Error("Host request policy rejected launch");
    });
  const ctx = registryContext(root, entries);
  registry.restore(ctx);
  const child = registry.create(ctx, { mode: "fresh", name: "request-rejected", purpose: "Test request rejection" });
  const run = registry.startPrompt(ctx, child.id, "No backend task", {
    requestContext: { action: "create", context: "reject-this-request", toolCallId: "rejected-native-call" },
  });
  const waited = await registry.wait([run.id]);
  assert.equal(rejectedRun, run.id);
  assert.equal(calls.length, 0);
  assert.equal(waited.runs[0].id, run.id);
  assert.equal(waited.runs[0].state, "failed");
  assert.match(waited.runs[0].error, /Host request policy rejected launch/);
  const restored = new subagents.PersistentSubagentRegistry(testPiApi(), testBackendFactory(calls));
  restored.restore(ctx);
  assert.equal(restored.runFor(run.id).state, "failed");
  assert.doesNotMatch(await savedFiles(root), /reject-this-request|rejected-native-call|requestContext/);
  await restored.shutdown();
  await registry.shutdown();
});

function assertNoProcessObserver(value) {
  if (!value || typeof value !== "object") return;
  assert.equal(Object.hasOwn(value, "onProcess"), false);
  for (const child of Object.values(value)) assertNoProcessObserver(child);
}

function deadline(promise, timeoutMs = 8_000) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("Native process test deadline exceeded")), timeoutMs);
  })]).finally(() => clearTimeout(timer));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function scriptedClient(t, observer, { ignoreTerm = false, missingCommand = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-process-observer-"));
  const ready = join(root, "ready");
  const log = join(root, "commands.jsonl");
  let child;
  let kill;
  let closed = false;
  let observations = 0;
  const nativeClose = deferred();
  const exits = [];
  const script = `
    const fs = require("node:fs");
    const readline = require("node:readline");
    // Keep an unresponsive child alive after stdin EOF and SIGTERM.
    if (${ignoreTerm}) setInterval(() => {}, 1_000);
    process.on("SIGTERM", () => { if (!${ignoreTerm}) process.exit(0); });
    readline.createInterface({input:process.stdin}).on("line", (line) => {
      const request = JSON.parse(line);
      fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(request) + "\\n");
      process.stdout.write(JSON.stringify({type:"response", id:request.id, success:true, data:{}}) + "\\n");
    });
    fs.writeFileSync(${JSON.stringify(ready)}, "ready");
  `;
  const client = new SubagentRpcClient({
    cwd: root, args: [], env: {},
    invocation: { command: missingCommand ? join(root, "missing-executable") : process.execPath, args: ["-e", script] },
    onProcess: async (actual) => {
      observations++;
      child = actual;
      kill = actual.kill.bind(actual);
      assert(actual instanceof ChildProcess);
      assert(actual.listenerCount("error") >= 1);
      assert(actual.listenerCount("close") >= 1);
      actual.once("close", () => { closed = true; nativeClose.resolve(); });
      await observer?.(actual);
    },
    onOutput() {}, onExit(details) { exits.push(details); },
  });
  t.after(async () => {
    t.mock.timers.reset();
    try {
      if (child && !closed) { kill("SIGKILL"); await deadline(nativeClose.promise); }
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  return { client, root, ready, log, exits, nativeClose,
    child: () => child, closed: () => closed, observations: () => observations,
    commands: () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [],
  };
}

async function waitForReady(path) {
  await deadline((async () => { while (!existsSync(path)) await new Promise((resolve) => setTimeout(resolve, 10)); })());
}

test("host observer receives the exact child once and gates all RPC dispatch", { timeout: 12_000 }, async (t) => {
  const entered = deferred();
  const approval = deferred();
  const h = await scriptedClient(t, async (child) => { entered.resolve(child); await approval.promise; });
  const starting = h.client.start();
  const child = await deadline(entered.promise);
  assert.equal(child, h.child());
  await waitForReady(h.ready);
  assert.deepEqual(h.commands(), []);
  await assert.rejects(h.client.getState(), /binding is not complete/);
  await assert.rejects(h.client.prompt("must not dispatch"), /binding is not complete/);
  assert.deepEqual(h.commands(), []);
  approval.resolve();
  await deadline(starting);
  assert.equal(h.observations(), 1);
  assert.deepEqual(h.commands().map((command) => command.type), ["get_state"]);
  await h.client.prompt("approved scripted request");
  assert.deepEqual(h.commands().map((command) => command.type), ["get_state", "prompt"]);
  await h.client.stop();
  assert.equal(h.closed(), true);
});

test("observer rejection preserves its reason and waits for native child close before startup fails", { timeout: 12_000 }, async (t) => {
  const reason = new Error("Host observer refused exact process binding");
  const h = await scriptedClient(t, () => { throw reason; });
  await assert.rejects(deadline(h.client.start()), (error) => error === reason);
  assert.equal(h.observations(), 1);
  assert.equal(h.closed(), true);
  assert.deepEqual(h.commands(), []);
  assert.equal(h.exits.length, 1);
  assert.throws(() => process.kill(h.child().pid, 0), { code: "ESRCH" });
});

test("failed native spawn has handlers and closes without readiness or prompt dispatch", { timeout: 12_000 }, async (t) => {
  const h = await scriptedClient(t, undefined, { missingCommand: true });
  await assert.rejects(deadline(h.client.start()), /Could not start subagent Pi/);
  assert.equal(h.observations(), 1);
  assert.equal(h.child().pid, undefined);
  assert.equal(h.closed(), true);
  assert.equal(h.exits.length, 1);
  assert.deepEqual(h.commands(), []);
});

test("stop waits for actual close after SIGKILL when a native child ignores SIGTERM", { timeout: 12_000 }, async (t) => {
  const h = await scriptedClient(t, undefined, { ignoreTerm: true });
  await h.client.start();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = h.client.stop();
  const concurrent = h.client.stop();
  t.mock.timers.tick(29_999);
  assert.equal(h.closed(), false);
  assert.doesNotThrow(() => process.kill(h.child().pid, 0));
  t.mock.timers.tick(1);
  await Promise.all([first, concurrent]);
  assert.equal(h.closed(), true, "sending SIGKILL is not the close receipt");
  assert.equal(h.exits.length, 1);
  assert.equal(h.exits[0].signal, "SIGKILL");
  assert.throws(() => process.kill(h.child().pid, 0), { code: "ESRCH" });
});

test("unknown native closure fails closed and preserves the original observer rejection", { timeout: 12_000 }, async (t) => {
  const cleanupStarted = deferred();
  const h = await scriptedClient(t, async (child) => {
    // Use native I/O turns while host timeout timers are under test control.
    while (!existsSync(h.ready)) await new Promise((resolve) => setImmediate(resolve));
    // Host-only seam: signal delivery cannot prove closure. Cleanup uses the captured native kill.
    child.kill = (signal) => {
      if (signal === "SIGTERM") cleanupStarted.resolve();
      return true;
    };
    throw new Error("Exact observer rejection must remain visible");
  }, { ignoreTerm: true });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const starting = assert.rejects(h.client.start(), (error) => {
    assert.match(error.message, /Exact observer rejection must remain visible/);
    assert.match(error.message, /cleanup failed:.*closure is unknown after SIGKILL/);
    assert.equal(error.cause.message, "Exact observer rejection must remain visible");
    return true;
  });
  await cleanupStarted.promise;
  t.mock.timers.tick(34_999);
  assert.equal(h.closed(), false);
  assert.doesNotThrow(() => process.kill(h.child().pid, 0));
  t.mock.timers.tick(1);
  await starting;
  assert.equal(h.closed(), false);
  assert.deepEqual(h.commands(), []);
});

test("a nonfunction process observer is rejected before backend creation", async (t) => {
  const root = await tempRoot(t, "pi-invalid-process-observer-");
  const calls = [];
  const registry = new subagents.PersistentSubagentRegistry(testPiApi(), testBackendFactory(calls), undefined,
    (input) => ({ ...input, onProcess: "not-a-host-callback" }));
  const context = registryContext(root);
  registry.restore(context);
  const child = registry.create(context, { mode: "fresh", purpose: "Validate host-only callback" });
  await assert.rejects(registry.prompt(context, child.id, "No dispatch"), /onProcess must be a function/);
  assert.equal(calls.length, 0);
  await registry.shutdown();
});

test("async launch approval gates backend construction and preserves the exact native request/run", async (t) => {
  const root = await tempRoot(t, "pi-async-launch-");
  const entries = [];
  const calls = [];
  const entered = deferred();
  const approval = deferred();
  let published = false;
  let observed;
  const registry = new subagents.PersistentSubagentRegistry(testPiApi(entries), (options) => {
    assert.equal(published, true);
    assert.equal(options.signal, undefined);
    return testBackendFactory(calls)(options);
  }, undefined, async (input, context, stored) => {
    observed = { input, context, stored };
    entered.resolve();
    await approval.promise;
    published = true;
    return { ...input };
  });
  const ctx = registryContext(root, entries);
  registry.restore(ctx);
  t.after(() => registry.shutdown());
  const child = registry.create(ctx, { mode: "fresh", purpose: "Await host approval" });
  const requestContext = { action: "create", context: " \r\nexact native request\t ", toolCallId: "native-create" };
  const run = registry.startPrompt(ctx, child.id, "Synthetic task", { requestContext });
  await entered.promise;
  assert.equal(calls.length, 0);
  assert.equal(registry.runFor(run.id).state, "starting");
  assert.deepEqual(observed.input.requestContext, requestContext);
  assert.equal(observed.stored.lastRunId, run.id);
  assert.equal(observed.input.signal.aborted, false);
  assert.equal(Object.isFrozen(observed.input), true);
  approval.resolve();
  await registry.wait([run.id]);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(await savedFiles(root), /requestContext|native-create|exact native request|"signal"/);
});

for (const kind of ["rejected", "thrown", "invalid"]) {
  test(`async launch ${kind} fails the durable run before any backend exists`, async (t) => {
    const root = await tempRoot(t, "pi-async-rejected-");
    const entries = [];
    const calls = [];
    const registry = new subagents.PersistentSubagentRegistry(testPiApi(entries), testBackendFactory(calls), undefined,
      async () => {
        if (kind === "thrown") throw new Error("Async policy threw");
        await Promise.resolve();
        if (kind === "rejected") throw new Error("Async policy rejected");
        return {};
      });
    const ctx = registryContext(root, entries);
    registry.restore(ctx);
    t.after(() => registry.shutdown());
    const child = registry.create(ctx, { mode: "fresh", purpose: "Reject before launch" });
    const run = registry.startPrompt(ctx, child.id, "No backend work");
    const failed = (await registry.wait([run.id])).runs[0];
    assert.equal(failed.state, "failed");
    assert.match(failed.error, kind === "invalid" ? /missing args/ : /Async policy/);
    assert.equal(calls.length, 0);
    const restored = new subagents.PersistentSubagentRegistry(testPiApi(), testBackendFactory(calls));
    restored.restore(ctx);
    assert.equal(restored.runFor(run.id).state, "failed");
    await restored.shutdown();
  });
}

test("stalled approval is bounded by the native startup budget and aborts its host signal", async (t) => {
  const root = await tempRoot(t, "pi-async-stalled-");
  const calls = [];
  const entered = deferred();
  let signal;
  const registry = new subagents.PersistentSubagentRegistry(testPiApi(), testBackendFactory(calls), undefined,
    async (input) => { signal = input.signal; entered.resolve(); await new Promise(() => {}); });
  const ctx = registryContext(root);
  registry.restore(ctx);
  t.after(() => registry.shutdown());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = registry.create(ctx, { mode: "fresh", purpose: "Bound stalled approval" });
  const run = registry.startPrompt(ctx, child.id, "Never dispatch");
  await entered.promise;
  t.mock.timers.tick(30_000);
  const failed = (await registry.wait([run.id])).runs[0];
  assert.equal(failed.state, "failed");
  assert.match(failed.error, /Timed out waiting for Pi launch approval/);
  assert.equal(signal.aborted, true);
  assert.equal(calls.length, 0);
});

for (const invalidation of ["cancel", "restore", "shutdown"]) {
  test(`late async approval cannot construct a backend after ${invalidation}`, async (t) => {
    const root = await tempRoot(t, "pi-async-cancel-");
    const entries = [];
    const calls = [];
    const entered = deferred();
    const approval = deferred();
    let signal;
    let policyCalls = 0;
    const registry = new subagents.PersistentSubagentRegistry(testPiApi(entries), testBackendFactory(calls), undefined,
      async (input) => {
        policyCalls++;
        if (policyCalls === 1) { signal = input.signal; entered.resolve(); await approval.promise; }
        return { ...input };
      });
    const ctx = registryContext(root, entries);
    registry.restore(ctx);
    t.after(() => registry.shutdown());
    const child = registry.create(ctx, { mode: "fresh", purpose: "Fence cancelled approval" });
    const run = registry.startPrompt(ctx, child.id, "Do not launch late");
    await entered.promise;
    if (invalidation === "cancel") await registry.cancel(run.id);
    else if (invalidation === "restore") registry.restore(ctx);
    else await registry.shutdown();
    assert.equal(signal.aborted, true);
    approval.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 0);
    assert.equal(registry.runFor(run.id).state, invalidation === "restore" ? "interrupted" : "cancelled");
    if (invalidation === "cancel") {
      const next = registry.startPrompt(ctx, child.id, "New independently approved run");
      await registry.wait([next.id]);
      assert.equal(calls.length, 1);
      assert.notEqual(next.id, run.id);
      assert.equal(registry.runFor(run.id).state, "cancelled");
    }
  });
}

test("registry attribution binds repeated accepted text to exact durable runs across restore", async (t) => {
  const root = await tempRoot(t, "pi-owned-attribution-");
  const entries = [];
  const ctx = registryContext(root, entries);
  const backendCalls = [];
  const first = new subagents.PersistentSubagentRegistry(testPiApi(entries), testBackendFactory(backendCalls));
  first.restore(ctx);
  const child = first.create(ctx, { mode: "fresh", purpose: "Bind repeated dispatches" });
  const one = first.startPrompt(ctx, child.id, "Identical dispatched text");
  await first.wait([one.id]);
  const two = first.startPrompt(ctx, child.id, "Identical dispatched text");
  await first.wait([two.id]);
  await first.shutdown();
  const restored = new subagents.PersistentSubagentRegistry(testPiApi(entries), testBackendFactory(backendCalls));
  restored.restore(ctx);
  t.after(() => restored.shutdown());
  const three = restored.startPrompt(ctx, child.id, "Identical dispatched text");
  await restored.wait([three.id]);
  const stored = entries.flatMap((entry) => entry.data.upserts ?? []).findLast((record) => record.id === child.id);
  const attributions = JSON.parse(await readFile(stored.promptAttributionsRef, "utf8"));
  assert.equal(attributions.version, 1);
  assert.deepEqual(attributions.entries.map((entry) => entry.ownerRunId), [one.id, two.id, three.id]);
  assert.equal(new Set(attributions.entries.map((entry) => entry.fingerprint)).size, 1);
  assert(attributions.entries.every((entry) => entry.source === "parent"));
  assert.doesNotMatch(JSON.stringify(attributions), /Identical dispatched text|requestContext/);
});

for (const active of [false, true]) {
  test(`concurrent public open cannot duplicate pending controller creation (${active ? "active run" : "idle"})`, async (t) => {
    const root = await tempRoot(t, "pi-concurrent-approval-");
    const calls = [];
    const approvals = [];
    const entered = deferred();
    const promptEntered = deferred();
    const finishPrompt = deferred();
    const ctx = { ...registryContext(root), ui: { async custom() { return undefined; } } };
    const registry = new subagents.PersistentSubagentRegistry(testPiApi(), (options) => {
      const backend = testBackendFactory(calls)(options);
      if (active) {
        const prompt = backend.prompt;
        backend.prompt = async (text) => { promptEntered.resolve(); await finishPrompt.promise; return prompt(text); };
      }
      return backend;
    }, undefined, async (input) => {
      const approval = deferred(); approvals.push(approval); entered.resolve();
      await approval.promise;
      return { ...input };
    });
    registry.restore(ctx);
    t.after(async () => { finishPrompt.resolve(); for (const approval of approvals) approval.resolve(); await registry.shutdown(); });
    const child = registry.create(ctx, { mode: "fresh", purpose: "Fence concurrent approval" });
    const run = active ? registry.startPrompt(ctx, child.id, "Keep the original operation active") : undefined;
    const first = active ? undefined : registry.open(ctx, child.id);
    await entered.promise;
    const second = registry.open(ctx, child.id).then(() => ({ accepted: true }), (error) => ({ error }));
    await new Promise((resolve) => setImmediate(resolve));
    approvals[0].resolve();
    if (active) await promptEntered.promise; else await first;
    // Release a duplicate approval in the defective implementation so the probe is bounded.
    approvals[1]?.resolve();
    const result = await second;
    if (run) assert(["starting", "running"].includes(registry.runFor(run.id).state));
    assert.equal(calls.length, 1, "Only the first approval may construct a backend");
    assert.equal(approvals.length, 1, "The second open must not invoke another policy");
    assert.match(result.error?.message ?? "", /controller creation is already pending/);
  });
}
