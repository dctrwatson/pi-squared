import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import subagents from "../../extensions/subagents/index.ts";
import { PersistentSubagentRegistry } from "../../extensions/subagents/registry.ts";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "pi-report-index-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entries = [];
  const directory = join(root, "persistent-subagents", "report-parent", "runs");
  await mkdir(directory, { recursive: true });
  const ctx = { cwd: root, scopedModels: [], sessionManager: {
    getSessionId: () => "report-parent", getSessionFile: () => join(root, "parent.jsonl"), getBranch: () => entries,
  } };
  const api = { getThinkingLevel: () => "off", appendEntry(customType, data) {
    entries.push({ type: "custom", customType, data: structuredClone(data) });
  } };
  const noBackend = () => { throw new Error("Retrieval must not start a child"); };
  const registry = new PersistentSubagentRegistry(api, noBackend);
  const install = async (index, outcome = "completed", body = "Exact source [entry-1], UTC 2026-10-30T22:35:00Z") => {
    const report = { outcome, summary: `Report ${index}`, result: body, risks: ["Claims not verified"], artifacts: ["ungranted-child-artifact"] };
    const id = `sar_${index}`;
    const path = join(directory, `${id}.json`);
    const run = { id, childId: "sa_child", state: outcome, createdAt: index, updatedAt: index,
      result: { text: "", report, usage: { input: 6 }, responseProduced: true, handledWithoutAgent: false } };
    const bytes = JSON.stringify({ version: 1, run });
    await writeFile(path, bytes);
    entries.push({ type: "custom", customType: "persistent-subagents", data: { version: 3, ownerSessionId: "report-parent",
      revision: entries.length + 1, upserts: [], removedIds: [], runs: [{ version: 1, id, childId: run.childId, path,
        sha256: createHash("sha256").update(bytes).digest("hex") }] } });
    return { run, report, path };
  };
  const tool = () => {
    const events = new Map();
    let definition;
    subagents({ ...api, registerTool(value) { definition = value; }, registerCommand() {}, registerShortcut() {},
      on(name, handler) { events.set(name, handler); } }, { backendFactory: noBackend });
    events.get("session_start")({}, ctx);
    return (params) => definition.execute("read-report", params, undefined, undefined, ctx);
  };
  return { root, entries, registry, ctx, install, tool };
}

test("current-branch index pages beyond status history and selects completed A before blocked B after reload", async (t) => {
  const env = await fixture(t);
  const a = await env.install(0);
  for (let index = 1; index < 8; index++) await env.install(index);
  const b = await env.install(8, "blocked");
  env.registry.restore(env.ctx);
  const call = env.tool();
  const before = structuredClone(env.entries);
  const first = await call({ action: "list", kind: "runs", limit: 3 });
  assert.deepEqual(first.details.runs.map(({ id }) => id), ["sar_0", "sar_1", "sar_2"]);
  assert.equal(first.details.nextOffset, 3);
  assert.equal(first.details.total, 9);
  const next = await call({ action: "list", kind: "runs", offset: 3, limit: 3 });
  assert.deepEqual(next.details.runs.map(({ id }) => id), ["sar_3", "sar_4", "sar_5"]);
  const blocked = await call({ action: "list", kind: "runs", outcome: "blocked" });
  assert.deepEqual(blocked.details.runs.map(({ id }) => id), [b.run.id]);
  for (const saved of [a, b]) {
    const response = await call({ action: "report", id: saved.run.id });
    const page = response.details.page;
    assert.equal(page.verification, "structure checked, claims unverified");
    assert.deepEqual(JSON.parse(Buffer.from(page.data, "base64").toString()), saved.report);
    assert.deepEqual(await call({ action: "report", id: saved.run.id }), response);
    assert.deepEqual(env.registry.runFor(saved.run.id).result.usage, { input: 6 });
  }
  assert.deepEqual(env.entries, before);
  env.ctx.sessionManager.getBranch = () => env.entries.slice(0, 1);
  env.registry.restore(env.ctx);
  assert.equal(env.registry.listRuns().length, 1);
  assert.throws(() => env.registry.readReport(b.run.id), /Unknown subagent/);
});

test("large Unicode reports have bounded exact-byte pages, digest checks, and explicit unavailable results", async (t) => {
  const env = await fixture(t);
  const saved = await env.install(1, "failed", "😀\\\"\n".repeat(20_000));
  env.registry.restore(env.ctx);
  const call = env.tool();
  const chunks = [];
  let offset = 0;
  let digest;
  do {
    const response = await call({ action: "report", id: saved.run.id, byte_offset: offset, max_bytes: 8191, ...(digest ? { sha256: digest } : {}) });
    assert.equal(response.details.ok, true);
    assert.ok(Buffer.byteLength(response.content[0].text) < 16 * 1024);
    const page = response.details.page;
    digest = page.sha256;
    chunks.push(Buffer.from(page.data, "base64"));
    offset = page.nextOffset;
  } while (offset !== null);
  const bytes = Buffer.concat(chunks);
  assert.equal(bytes.toString(), JSON.stringify(saved.report));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), digest);
  assert.match((await call({ action: "report", id: saved.run.id, sha256: "0".repeat(64) })).content[0].text, /digest mismatch/);
  const original = await readFile(saved.path);
  await writeFile(saved.path, original.toString().replace("Report 1", "Report X"));
  assert.throws(() => env.registry.readReport(saved.run.id), /snapshot digest mismatch/);
  await rm(saved.path);
  assert.throws(() => env.registry.readReport(saved.run.id), /ENOENT/);
  await writeFile(saved.path, original);
  assert.equal(env.registry.readReport(saved.run.id).sha256, digest);
});

test("report read refuses symlinks and forged paths without granting child artifact access", async (t) => {
  const env = await fixture(t);
  const saved = await env.install(1);
  env.registry.restore(env.ctx);
  assert.throws(() => env.registry.readReport(saved.path), /Unknown subagent/);
  assert.throws(() => env.registry.readReport("ungranted-child-artifact"), /Unknown subagent/);
  const outside = join(env.root, "external.json");
  await writeFile(outside, await readFile(saved.path));
  await rm(saved.path);
  await symlink(outside, saved.path);
  assert.throws(() => env.registry.readReport(saved.run.id), /ELOOP/);
});

test("blank stop keeps six captures and usage; explicit retained-state reporting does not repeat reads", async (t) => {
  const env = await fixture(t);
  const sessionFile = join(env.root, "child.jsonl");
  await writeFile(sessionFile, "{}\n");
  const captures = Array.from({ length: 6 }, (_, index) => ({ id: `capture-${index}`, name: `read-${index}`, path: `ungranted-${index}` }));
  let reads = 0;
  let prompts = 0;
  let current;
  const completions = new Map();
  const api = { getThinkingLevel: () => "off", appendEntry(customType, data) {
    env.entries.push({ type: "custom", customType, data: structuredClone(data) });
  } };
  const policy = Object.assign((launch) => launch, { getResultMetadata: () => ({ liveUsage: { attempted: reads, allocation: prompts === 1 ? 6 : 0 }, report: "Retained host grants remain required" }) });
  const registry = new PersistentSubagentRegistry(api, (callbacks) => ({
    runtime: "pi", displayName: "Offline retained child",
    capabilities: { extensionUi: false, steering: false, queuedFollowUp: false, settledFollowUp: false, modelControls: false,
      thinkingControls: false, sessionHistory: false, sessionFile: true, usage: true, toolOutput: true },
    async start() {}, async stop() {}, getDiagnostics: () => "",
    async getState() { return { connection: { runtime: "pi", id: "offline" }, thinkingLevel: "off", isStreaming: false, isCompacting: false, sessionFile }; },
    async prompt(text) {
      prompts++;
      current = { runtime: "pi", id: `backend-${prompts}` };
      const run = current;
      callbacks.onEvent({ type: "run_started", run });
      const recovery = prompts > 1;
      if (recovery) assert.match(text, /saved evidence only; zero live reads/);
      else for (const capture of captures) {
        reads++;
        callbacks.onEvent({ type: "tool_started", run, toolCallId: capture.id, name: "read", args: "{}" });
        callbacks.onEvent({ type: "tool_completed", run, toolCallId: capture.id, output: capture.path, isError: false });
      }
      callbacks.onEvent({ type: "usage_update", run, usage: { input: recovery ? 0 : 60, output: recovery ? 10 : 0 } });
      completions.set(run.id, { text: "", responseProduced: recovery, stopReason: recovery ? "toolUse" : "stop",
        usage: { input: recovery ? 0 : 60, output: recovery ? 10 : 0 }, artifacts: captures,
        ...(recovery ? { report: { outcome: "completed", summary: "Recovered from retained captures", result: captures.map(({ id }) => id).join(",") } } : {}) });
      setImmediate(() => callbacks.onEvent({ type: "run_settled", run }));
      return { run };
    },
    async getRunCompletion(run) { return completions.get(run.id); },
    async getHistory() { return []; }, async getSessionStats() { return {}; },
    async abort() { callbacks.onEvent({ type: "run_settled", run: current, aborted: true }); },
  }), undefined, policy);
  registry.restore(env.ctx);
  const child = registry.create(env.ctx, { name: "retained", purpose: "Retain captured evidence", mode: "fresh", lifetime: "task" });
  const first = registry.startPrompt(env.ctx, child.id, "Read the assigned evidence");
  const blank = (await registry.wait([first.id])).runs[0];
  assert.equal(blank.state, "failed");
  assert.equal(blank.completionIssue, "missing-report");
  assert.match(blank.error, /zero new live allocation enforced by the host/);
  assert.deepEqual(blank.result.artifacts, captures);
  assert.equal(blank.result.usage.input, 60);
  assert.equal(blank.result.usage.output, 0);
  assert.equal(blank.metadata.liveUsage.attempted, 6);
  registry.restore(env.ctx);
  assert.deepEqual(registry.runFor(first.id).result.artifacts, captures);
  assert.throws(() => registry.readReport(first.id), /stopped without a valid completion report/);
  const recovery = registry.startPrompt(env.ctx, child.id, "Report from saved evidence only; zero live reads");
  const final = (await registry.wait([recovery.id])).runs[0];
  assert.equal(final.state, "completed", "a valid report needs no assistant prose");
  assert.equal(reads, 6);
  assert.equal(final.metadata.liveUsage.allocation, 0);
  assert.equal(registry.runFor(first.id).state, "failed");
  assert.match(Buffer.from(registry.readReport(recovery.id).data, "base64").toString(), /capture-5/);
  await registry.shutdown();
});
