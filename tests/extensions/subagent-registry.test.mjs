import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const {
  MAX_CONCURRENT_SUBAGENTS, MAX_RETAINED_STOPPED_SUBAGENTS, PersistentSubagentRegistry, SUBAGENT_REGISTRY_VERSION,
} = await import("../../extensions/subagents/registry.ts");
const { SUBAGENT_EXTENSION_PATHS } = await import("../../extensions/subagents/personas.ts");

function registryContext(root, branch = []) {
  return {
    cwd: root, scopedModels: [], sessionManager: {
      getSessionId: () => "registry-parent", getSessionFile: () => join(root, "parent.jsonl"), getBranch: () => branch,
    },
  };
}

async function tempRoot(t) {
  const root = await mkdtemp(join(tmpdir(), "pi-subagent-registry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function storedPi(root, id, overrides = {}) {
  return {
    id, name: id, runtime: "pi", purpose: `Inspect ${id}`, lifetime: "persistent", mode: "fresh", cwd: root,
    createdAt: 1, lastActiveAt: 1, localLifecycle: "available", selectedSkillPaths: ["/skills/inspect/SKILL.md"],
    sessionDir: join(root, "subagents"), thinking: "low", scopedModels: [{ provider: "test", id: "test-model" }], ...overrides,
  };
}

function registryBranch(subagents, version = SUBAGENT_REGISTRY_VERSION) {
  return [{ type: "custom", customType: "persistent-subagents", data: {
    version, ownerSessionId: "registry-parent", upserts: subagents, removedIds: [],
  } }];
}

function fakeFactory(calls = [], pending = []) {
  let sequence = 0;
  return (options) => {
    calls.push(options);
    return {
      runtime: "pi", displayName: "Controlled Pi",
      capabilities: {
        extensionUi: false, steering: true, queuedFollowUp: true, settledFollowUp: false, modelControls: false,
        thinkingControls: false, sessionHistory: false, sessionFile: false, usage: false, toolOutput: false,
      },
      async start() {}, async stop() {}, getDiagnostics() { return ""; },
      async prompt() {
        const run = { id: `backend-${++sequence}`, runtime: "pi" };
        options.onEvent({ type: "run_started", run });
        pending.push({ run, settle(text = "Result") {
          options.onEvent({ type: "message_completed", run, message: { role: "assistant", text, thinking: "", stopReason: "stop" } });
          options.onEvent({ type: "run_settled", run });
        } });
        return { run };
      },
      async steer() {}, async followUp() { throw new Error("Unsupported"); }, async abort() {},
      async getState() { return {
        connection: { id: "test-connection", runtime: "pi" }, thinkingLevel: "off", isStreaming: false, isCompacting: false,
      }; },
      async getHistory() { return []; }, async getSessionStats() { return {}; }, async getAvailableModels() { return []; },
      async setModel() { throw new Error("Unsupported"); }, async cycleModel() { return null; },
      async setThinkingLevel() {}, async cycleThinkingLevel() { return null; }, respondToExtensionUI() {},
    };
  };
}

async function waitForRuns(pending, count) {
  for (let attempt = 0; attempt < 100 && pending.length < count; attempt++) await new Promise((resolve) => setTimeout(resolve, 1));
  assert.equal(pending.length, count);
}

function api(entries = []) {
  return { getThinkingLevel: () => "low", appendEntry(customType, data) { entries.push({ type: "custom", customType, data }); } };
}

test("the registry uses its injected Pi backend and preserves host result metadata", async (t) => {
  const root = await tempRoot(t);
  const calls = [];
  const pending = [];
  const policy = Object.assign((input) => input, {
    getResultMetadata: () => ({ liveUsage: { source: "recorded-call-ids" }, report: "Recorded host usage." }),
  });
  const registry = new PersistentSubagentRegistry(api(), fakeFactory(calls, pending), undefined, policy);
  const context = registryContext(root);
  registry.restore(context);
  const child = registry.create(context, { mode: "fresh", name: "injected", purpose: "Check backend injection" });
  const result = registry.prompt(context, child.id, "Inspect the scope");
  await waitForRuns(pending, 1);
  pending[0].settle("Factory result");
  assert.equal((await result).text, "Factory result");
  assert.equal(calls[0].cwd, root);
  assert.ok(calls[0].args.includes("--mode"));
  assert.deepEqual(registry.runtimeMetadataFor(child.id).liveUsage, { source: "recorded-call-ids" });
  assert.equal(registry.runtimeMetadataFor(child.id).report, "Recorded host usage.");
  await registry.shutdown();
});

test("target declarations are bounded, immutable, and retained through fork restore", async (t) => {
  const root = await tempRoot(t);
  const parentSessionFile = join(root, "parent.jsonl");
  await writeFile(parentSessionFile, `${JSON.stringify({ type: "session", version: 3, id: "parent", timestamp: "2025-01-01T00:00:00Z", cwd: root })}\n`);
  const entries = [];
  const registry = new PersistentSubagentRegistry(api(entries));
  const context = registryContext(root);
  registry.restore(context);
  const targets = ["src/worker.ts", "tests/worker.test.mjs"];
  const child = registry.create(context, {
    name: "contract-worker", purpose: "Change only the assigned files", mode: "fork", parentSessionFile, targetContract: { targets },
  });
  targets.push("outside.ts");
  const stored = registry.resolve(child.id).stored;
  assert.equal(stored.mode, "fork");
  assert.ok(Object.isFrozen(stored.targetContract));
  assert.ok(Object.isFrozen(stored.targetContract.targets));
  assert.deepEqual(stored.targetContract.targets, ["src/worker.ts", "tests/worker.test.mjs"]);
  assert.throws(() => stored.targetContract.targets.push("outside.ts"), TypeError);
  const saved = entries.flatMap(({ data }) => data.upserts ?? []).find(({ id }) => id === child.id);
  const restored = new PersistentSubagentRegistry(api());
  restored.restore(registryContext(root, registryBranch([saved])));
  assert.deepEqual(restored.resolve(child.id).stored.targetContract, stored.targetContract);
  assert.ok(Object.isFrozen(restored.resolve(child.id).stored.targetContract.targets));
  const count = entries.length;
  for (const [index, targetContract] of [
    { targets: Array.from({ length: 21 }, (_, i) => `target-${i}`) }, { targets: ["x".repeat(129)] }, { targets: ["valid"], extra: true },
  ].entries()) {
    assert.throws(() => registry.create(context, { mode: "fresh", name: `invalid-${index}`, purpose: "Reject invalid targets", targetContract }), /target_contract/);
  }
  assert.equal(entries.length, count);
  const malformed = { ...saved, id: "malformed", name: "malformed", targetContract: { targets: ["x".repeat(129)] } };
  const rejectsMalformed = new PersistentSubagentRegistry(api());
  rejectsMalformed.restore(registryContext(root, registryBranch([saved, malformed])));
  assert.deepEqual(rejectsMalformed.list().map(({ name }) => name), ["contract-worker"]);
  await Promise.all([registry.shutdown(), restored.shutdown(), rejectsMalformed.shutdown()]);
});

test("concurrent work is limited without limiting dormant or idle continuity", async (t) => {
  const root = await tempRoot(t);
  const pending = [];
  const registry = new PersistentSubagentRegistry(api(), fakeFactory([], pending));
  const context = registryContext(root);
  registry.restore(context);
  const children = Array.from({ length: MAX_CONCURRENT_SUBAGENTS + 1 }, (_, index) => registry.create(context, {
    name: `worker-${index + 1}`, purpose: `Retain context ${index + 1}`, lifetime: "task", mode: "fresh",
  }));
  assert.ok(children.every(({ status }) => status === "dormant"));
  const active = children.slice(0, MAX_CONCURRENT_SUBAGENTS).map(({ id }) => registry.prompt(context, id, "Wait for evidence"));
  await waitForRuns(pending, MAX_CONCURRENT_SUBAGENTS);
  await assert.rejects(registry.prompt(context, children.at(-1).id, "Do not exceed the limit"), /Concurrent subagent limit reached \(4\)/i);
  pending[0].settle("First result");
  await active[0];
  const resumed = registry.prompt(context, children.at(-1).id, "Use the released slot");
  await waitForRuns(pending, MAX_CONCURRENT_SUBAGENTS + 1);
  for (const run of pending.slice(1)) run.settle();
  await Promise.all([...active.slice(1), resumed]);
  assert.equal(registry.list().filter(({ status }) => status !== "stopped").length, children.length);
  await registry.shutdown();
});

test("existing Pi registry versions retain stopped sessions and persist migration tombstones", async (t) => {
  const root = await tempRoot(t);
  const legacy = (id, timestamp, explicitRuntime) => {
    const stored = storedPi(root, id, { lastActiveAt: timestamp });
    if (!explicitRuntime) delete stored.runtime;
    delete stored.localLifecycle;
    stored.stopped = true;
    return stored;
  };
  const versionOne = Array.from({ length: 11 }, (_, i) => legacy(`v1-${i + 1}`, i + 1, false));
  const versionTwo = Array.from({ length: 11 }, (_, i) => legacy(`v2-${i + 12}`, i + 12, true));
  const branch = [{ type: "custom", customType: "persistent-subagents", data: {
    version: 1, ownerSessionId: "registry-parent", subagents: versionOne,
  } }, ...registryBranch(versionTwo, 2)];
  const entries = [];
  const registry = new PersistentSubagentRegistry(api(entries));
  registry.restore(registryContext(root, branch));
  assert.equal(registry.list().length, MAX_RETAINED_STOPPED_SUBAGENTS);
  assert.ok(registry.list().every(({ status }) => status === "stopped"));
  const removedIds = entries.flatMap(({ data }) => data.removedIds ?? []);
  assert.deepEqual(removedIds.sort(), ["v1-1", "v1-2"]);
  assert.ok(entries.every(({ data }) => data.version === SUBAGENT_REGISTRY_VERSION));
  const replay = new PersistentSubagentRegistry(api());
  replay.restore(registryContext(root, [...branch, ...entries]));
  assert.equal(replay.list().length, MAX_RETAINED_STOPPED_SUBAGENTS);
  assert.equal(replay.list().some(({ id }) => removedIds.includes(id)), false);
  for (let i = 1; i <= 5; i++) assert.equal(registry.create(registryContext(root), {
    name: `retained-${i}`, purpose: `Retain dormant context ${i}`, mode: "fresh",
  }).status, "dormant");
  await Promise.all([registry.shutdown(), replay.shutdown()]);
});

test("deferred tool-result mutations cannot overwrite newer records or tombstones", async (t) => {
  const root = await tempRoot(t);
  const stopped = Array.from({ length: MAX_RETAINED_STOPPED_SUBAGENTS }, (_, i) => storedPi(root, `old-${i + 1}`, {
    localLifecycle: "stopped", lastActiveAt: i + 1,
  }));
  const branch = registryBranch([...stopped, storedPi(root, "deferred"), storedPi(root, "unrelated"), storedPi(root, "deferred-stop")]);
  const entries = [];
  const registry = new PersistentSubagentRegistry(api(entries));
  registry.restore(registryContext(root, branch));
  const finish = registry.deferPersistence();
  registry.resolve("deferred").stored.sessionFile = "/tmp/stale-session.jsonl";
  registry.resolve("unrelated").stored.sessionFile = "/tmp/unrelated-session.jsonl";
  registry.resolve(stopped[1].id).stored.lastActiveAt = 100;
  await registry.stop("deferred-stop");
  const stale = finish();
  assert.deepEqual(stale.removedIds, [stopped[0].id]);
  registry.resolve(stopped[1].id).stored.lastActiveAt = 0;
  registry.resolve("deferred").stored.sessionFile = "/tmp/new-session.jsonl";
  await registry.stop("deferred");
  const newer = entries.at(-1).data;
  assert.ok(newer.revision > stale.revision);
  assert.deepEqual(newer.removedIds, [stopped[1].id]);
  const afterRestore = [];
  const restored = new PersistentSubagentRegistry(api(afterRestore));
  restored.restore(registryContext(root, [...branch, ...entries, { type: "message", message: {
    role: "toolResult", toolName: "subagent", details: { persistentSubagentRegistry: stale },
  } }]));
  assert.equal(restored.summaryFor("deferred").status, "stopped");
  assert.equal(restored.resolve("deferred").stored.sessionFile, "/tmp/new-session.jsonl");
  assert.equal(restored.resolve("unrelated").stored.sessionFile, "/tmp/unrelated-session.jsonl");
  assert.equal(restored.summaryFor("deferred-stop").status, "stopped");
  assert.equal(restored.list().some(({ id }) => id === stopped[0].id || id === stopped[1].id), false);
  await restored.setLifetime("unrelated", "task");
  assert.ok(afterRestore.at(-1).data.revision > newer.revision);
  await Promise.all([registry.shutdown(), restored.shutdown()]);
});

test("restored personas retain explicit built-in extensions without filesystem resolution", async (t) => {
  const root = await tempRoot(t);
  const stored = storedPi(root, "builtin-persona", { persona: {
    name: "scout", description: "Inspect code", systemPrompt: "Inspect the scope.", extensions: ["builtin:codemode", "builtin:mcp", "/removed/extension.ts"],
    skills: [], filePath: "/personas/scout.md",
  } });
  const calls = [];
  const pending = [];
  const registry = new PersistentSubagentRegistry(api(), fakeFactory(calls, pending));
  const context = registryContext(root, registryBranch([stored]));
  registry.restore(context);
  const result = registry.prompt(context, stored.id, "Inspect the scope");
  await waitForRuns(pending, 1);
  const args = calls[0].args;
  assert.equal(args.includes("--no-extensions"), true);
  assert.equal(args.includes("--tools"), false);
  assert.deepEqual(args.flatMap((arg, i) => arg === "--extension" ? [args[i + 1]] : []), [...SUBAGENT_EXTENSION_PATHS, ...stored.persona.extensions]);
  pending[0].settle("Restored persona started");
  assert.equal((await result).text, "Restored persona started");
  await registry.shutdown();
});

test("malformed stored persona context is skipped without aborting versioned Pi restore", async (t) => {
  const root = await tempRoot(t);
  for (const version of [1, 2, 3]) {
    const valid = storedPi(root, `valid-${version}`);
    const malformed = storedPi(root, `invalid-${version}`, { persona: {
      name: "invalid", description: "Inspect code", systemPrompt: "Inspect the scope.", runtime: "pi", extensions: [], skills: [],
      filePath: "/personas/invalid.md", contextRequirements: "x".repeat(241),
    } });
    const branch = version === 1 ? [{ type: "custom", customType: "persistent-subagents", data: {
      version, ownerSessionId: "registry-parent", subagents: [valid, malformed],
    } }] : registryBranch([valid, malformed], version);
    const registry = new PersistentSubagentRegistry(api());
    assert.doesNotThrow(() => registry.restore(registryContext(root, branch)));
    assert.deepEqual(registry.list().map(({ id }) => id), [valid.id]);
    await registry.shutdown();
  }
});

test("saved model choices take precedence over existing legacy persona defaults", async (t) => {
  const root = await tempRoot(t);
  const stored = storedPi(root, "legacy-persona", { lifetime: "task", model: "saved-provider/saved-model", persona: {
    name: "reviewer", description: "Review code", systemPrompt: "Review the scope.", runtime: "pi", preferredLifetime: "one-shot",
    preferredProfile: "fast", extensions: [], skills: [], filePath: "/personas/reviewer.md",
  } });
  const registry = new PersistentSubagentRegistry(api());
  registry.restore(registryContext(root, registryBranch([stored])));
  const restored = registry.resolve(stored.id).stored;
  assert.equal(restored.lifetime, "task");
  assert.equal(Object.hasOwn(restored.persona, "preferredLifetime"), false);
  assert.equal(Object.hasOwn(restored.persona, "preferredProfile"), false);
  assert.equal(restored.persona.model, "openai-codex/gpt-6-luna");
  assert.equal(restored.persona.thinking, "high");
  assert.equal(restored.model, "saved-provider/saved-model");
  assert.equal(restored.thinking, "low");
  await registry.shutdown();
});
