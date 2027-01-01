import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import subagents from "../../extensions/subagents/index.ts";
import { PersistentSubagentRegistry } from "../../extensions/subagents/registry.ts";
import { boundSubagentReportPage, MAX_SUBAGENT_RESPONSE_BYTES } from "../../extensions/subagents/report-page.ts";

async function fixture(t, policy) {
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
  const registry = new PersistentSubagentRegistry(api, noBackend, undefined, policy);
  const install = async (index, outcome = "completed", body = "Exact source [entry-1], UTC 2026-10-30T22:35:00Z", handoff) => {
    const report = { outcome, summary: `Report ${index}`, result: body, risks: ["Claims not verified"], artifacts: ["ungranted-child-artifact"] };
    const id = `sar_${index}`;
    const path = join(directory, `${id}.json`);
    const run = { id, childId: "sa_child", state: outcome, createdAt: index, updatedAt: index,
      ...(handoff && { metadata: { kind: "pi", runId: id, handoff, report: "private status only" } }),
      result: { text: "", report, usage: { input: 6 }, responseProduced: true, handledWithoutAgent: false } };
    const bytes = JSON.stringify({ version: 1, run });
    await writeFile(path, bytes);
    entries.push({ type: "custom", customType: "persistent-subagents", data: { version: 3, ownerSessionId: "report-parent",
      revision: entries.length + 1, upserts: [], removedIds: [], runs: [{ version: 1, id, childId: run.childId, path,
        sha256: createHash("sha256").update(bytes).digest("hex") }] } });
    return { run, report, path };
  };
  const tool = (options = {}) => {
    const events = new Map();
    let definition;
    subagents({ ...api, registerTool(value) { definition = value; }, registerCommand() {}, registerShortcut() {}, registerEntryRenderer() {},
      on(name, handler) { events.set(name, handler); } }, { backendFactory: noBackend, ...options });
    events.get("session_start")({}, ctx);
    const call = (params) => definition.execute("read-report", params, undefined, undefined, ctx);
    return Object.assign(call, { events });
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
    assert.equal(page.encoding, "utf8");
    assert.deepEqual(JSON.parse(page.data), saved.report);
    assert.deepEqual(JSON.parse(response.content[0].text), page);
    assert.deepEqual(await call({ action: "report", id: saved.run.id }), response);
    assert.deepEqual(env.registry.runFor(saved.run.id).result.usage, { input: 6 });
  }
  assert.deepEqual(env.entries, before);
  env.ctx.sessionManager.getBranch = () => env.entries.slice(0, 1);
  env.registry.restore(env.ctx);
  assert.equal(env.registry.listRuns().length, 1);
  assert.throws(() => env.registry.readReport(b.run.id), /Unknown subagent/);
});

test("allocation preparation and automatic, blocking and cancelled results bind the same durable request IDs", async (t) => {
  const env = await fixture(t);
  const bound = [];
  const personaDirectory = join(env.root, "roles");
  await mkdir(personaDirectory);
  await writeFile(join(personaDirectory, "checker.md"), "---\nname: checker\ndescription: Check fixtures\n---\nOffline only.\n");
  const call = env.tool({
    personaDirectory,
    liveCallAllocation: { maximum: 8, preparePrompt(input, runId) { bound.push(runId); return input.text; } },
    piLaunchPolicy: Object.assign(() => { throw new Error("No offline process"); }, {
      getResultMetadata: stored => ({ handoff: { request: stored.lastRunId } }),
    }),
  });
  const persona = (await call({ action: "list", kind: "personas" })).details.personas[0].name;
  call.events.get("before_agent_start")({ systemPromptOptions: {} });
  const first = await call({ action: "create", context: "Synthetic scope", persona, prompt: "Synthetic check", live_call_allocation: 3 });
  const { child_id: id, run_id: firstId } = first.details;
  assert.ok(firstId);
  const joined = await call.events.get("turn_end")({ outcome: "completed", message: { role: "assistant", content: [], stopReason: "stop" }, entries: [] },
    { ...env.ctx, hasPendingMessages: () => false, ui: { setStatus() {} } });
  const text = joined.entries.find(row => row.customType === "subagent-completion").content;
  assert.ok(text.includes(`handoff=${JSON.stringify({ request: firstId })}`));
  const second = await call({ action: "prompt", id, context: "Synthetic scope", prompt: "Follow up", delivery: "wait", live_call_allocation: 0 });
  const secondId = second.details.runs[0].id;
  assert.ok(second.content[0].text.includes(`handoff=${JSON.stringify({ request: secondId })}`));
  const third = await call({ action: "prompt", id, context: "Synthetic scope", prompt: "Cancel", delivery: "detached", live_call_allocation: 1 });
  const thirdId = third.details.run_id;
  const cancelled = await call({ action: "cancel", id: thirdId });
  assert.equal(cancelled.details.run.state, "cancelled");
  assert.ok(cancelled.content[0].text.includes(`handoff=${JSON.stringify({ request: thirdId })}`));
  assert.deepEqual(bound, [firstId, secondId, thirdId]);
  assert.equal(new Set(bound).size, 3);
  const historical = await env.tool()({ action: "wait", run_ids: [firstId] });
  assert.ok(historical.content[0].text.includes(`handoff=${JSON.stringify({ request: firstId })}`));
});

test("restore saves interrupted handoffs only for a matching child and request", async (t) => {
  const lookups = [];
  const policy = Object.assign(() => { throw new Error("No launch"); }, { getResultMetadata(stored, state) {
    lookups.push(stored.lastRunId);
    return { handoff: { admitted: 2, request: stored.lastRunId, state } };
  } });
  const env = await fixture(t, policy);
  env.registry.restore(env.ctx);
  const child = env.registry.create(env.ctx, { name: "retained", purpose: "Check retained evidence", mode: "fresh", lifetime: "task" });
  const run = env.registry.startPrompt(env.ctx, child.id, "Use assigned reads");
  const active = structuredClone(env.entries);
  env.registry.restore(env.ctx);
  assert.deepEqual(lookups, [run.id]);
  assert.equal(env.registry.runFor(run.id).state, "interrupted");
  const wait = await env.tool()({ action: "wait", run_ids: [run.id] });
  const partial = { admitted: 2, request: run.id, state: "interrupted" };
  assert.ok(wait.content[0].text.includes(`handoff=${JSON.stringify(partial)}`));
  assert.equal(env.registry.runtimeMetadataFor(child.id).handoff.state, "interrupted");
  lookups.length = 0;
  // A later child snapshot on another branch cannot supply metadata for the earlier request.
  const upsert = active.flatMap(entry => entry.data.upserts).at(-1);
  upsert.lastRunId = "sar_other";
  env.entries.splice(0, env.entries.length, ...active);
  env.registry.restore(env.ctx);
  assert.deepEqual(lookups, []);
  assert.equal(env.registry.runFor(run.id).metadata.handoff.unavailable, "run_unbound");
});

test("parallel handoffs do not displace complete reports that fit together", async (t) => {
  const env = await fixture(t);
  const runs = [];
  for (let i = 0; i < 4; i++) runs.push(await env.install(i, "completed", `${i}`.repeat(3000), { selected: "x".repeat(1800) }));
  const batch = await env.tool()({ action: "wait", run_ids: runs.map(item => item.run.id) });
  const text = batch.content[0].text;
  assert.ok(Buffer.byteLength(text) <= MAX_SUBAGENT_RESPONSE_BYTES);
  for (const item of runs) assert.ok(text.includes(item.report.result));
  assert.ok(text.includes("handoff=wait-alone"));
});

test("run handoffs survive reload, crowded waits and exact report paging without changing the report", async (t) => {
  const env = await fixture(t);
  const handoff = { quota: 2, gap: "unverified 😀", selected: "x".repeat(4800) };
  const first = await env.install(1, "blocked", ("\\".repeat(3000) + "😀").repeat(3), handoff);
  const ids = [first.run.id];
  for (let i = 2; i <= 20; i++) ids.push((await env.install(i, "completed", "ok", { ...handoff, quota: i })).run.id);
  const call = env.tool();
  const batch = await call({ action: "wait", run_ids: ids });
  assert.equal(batch.details.ok, true);
  assert.ok(Buffer.byteLength(batch.content[0].text) <= MAX_SUBAGENT_RESPONSE_BYTES);
  for (const id of ids) assert.ok(batch.content[0].text.includes(`run_id=${id};`));
  assert.ok(batch.content[0].text.includes("handoff=wait-alone"));
  const single = await call({ action: "wait", run_ids: [first.run.id] });
  assert.ok(single.content[0].text.includes(`handoff=${JSON.stringify(handoff)}`));
  assert.ok(!single.content[0].text.includes("private status only"));
  const json = JSON.stringify(first.report);
  const sha256 = createHash("sha256").update(json).digest("hex");
  let offset = 0;
  let decoded = "";
  do {
    const response = await call({ action: "report", id: first.run.id, max_bytes: 8192, byte_offset: offset, sha256 });
    assert.ok(Buffer.byteLength(response.content[0].text) <= MAX_SUBAGENT_RESPONSE_BYTES);
    const page = JSON.parse(response.content[0].text);
    assert.deepEqual(page.handoff, offset === 0 ? handoff : undefined);
    assert.equal(page.sha256, sha256);
    decoded += page.data;
    offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(decoded, json);
  assert.equal((await call({ action: "report", id: ids.at(-1) })).details.page.handoff.quota, 20);
  const large = await env.install(21, "completed", "small", { text: "😀".repeat(2000) });
  const page = (await env.tool()({ action: "report", id: large.run.id })).details.page;
  assert.deepEqual(page.handoff, { unavailable: "invalid_or_oversized" });
  assert.deepEqual(JSON.parse(page.data), large.report);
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
    assert.equal(page.encoding, "utf8");
    chunks.push(Buffer.from(page.data, "utf8"));
    assert.ok(Buffer.byteLength(page.data, "utf8") <= 8191);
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
  const policy = Object.assign((launch) => launch, { getResultMetadata: (stored) => ({
    liveUsage: { attempted: reads, allocation: prompts === 1 ? 6 : 0 }, report: "Retained host grants remain required",
    handoff: { request: stored.lastRunId, allocation: prompts === 1 ? 6 : 0 },
  }) });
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
  assert.equal(blank.id, first.id);
  assert.equal(prompts, 1);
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
  assert.equal(prompts, 2);
  assert.equal(final.childId, child.id);
  assert.equal(final.metadata.liveUsage.allocation, 0);
  assert.equal(registry.runFor(first.id).state, "failed");
  assert.deepEqual(registry.readReport(recovery.id).handoff, { request: recovery.id, allocation: 0 });
  const waited = await env.tool()({ action: "wait", run_ids: [first.id] });
  assert.ok(waited.content[0].text.includes(`handoff=${JSON.stringify({ request: first.id, allocation: 6 })}`));
  assert.ok(waited.content[0].text.includes("completion_issue=missing-report"));
  assert.match(Buffer.from(registry.readReport(recovery.id).data, "base64").toString(), /capture-5/);
  await registry.shutdown();
});

test("a 9976-byte Unicode report fits one wait and keeps its exact saved digest", async (t) => {
  const env = await fixture(t);
  const empty = await env.install(1, "completed", "");
  const prefix = "Exact Unicode: café 😀 ";
  const body = prefix + "x".repeat(9976 - Buffer.byteLength(JSON.stringify(empty.report)) - Buffer.byteLength(prefix));
  const saved = await env.install(1, "completed", body);
  const json = JSON.stringify(saved.report);
  assert.equal(Buffer.byteLength(json), 9976);
  const call = env.tool();
  const waited = await call({ action: "wait", run_ids: [saved.run.id] });
  assert.ok(waited.content[0].text.includes(body), "one complete wait delivers the exact report body");
  assert.equal(waited.details.runs[0].reportRef.sha256, createHash("sha256").update(json).digest("hex"));
  assert.equal(waited.details.runs[0].reportRef.bytes, 9976);
  // report keeps its separate 8192-byte read cap; decoded pages need no base64 decoder.
  const first = JSON.parse((await call({ action: "report", id: saved.run.id, max_bytes: 8192 })).content[0].text);
  assert.ok(Buffer.byteLength(first.data) <= 8192);
  const last = JSON.parse((await call({ action: "report", id: saved.run.id, byte_offset: first.nextOffset, max_bytes: 8192, sha256: first.sha256 })).content[0].text);
  const decoded = first.data + last.data;
  assert.deepEqual(JSON.parse(decoded), saved.report);
  assert.equal(createHash("sha256").update(decoded).digest("hex"), first.sha256);
  assert.equal(last.nextOffset, null);
});

test("decoded report pages reject split UTF-8 starts and undersized character budgets", async (t) => {
  const env = await fixture(t);
  const saved = await env.install(1, "completed", "😀 done");
  const offset = Buffer.byteLength(JSON.stringify(saved.report).split("😀")[0]);
  const call = env.tool();
  const small = await call({ action: "report", id: saved.run.id, byte_offset: offset, max_bytes: 3 });
  assert.equal(small.details.ok, false);
  const split = await call({ action: "report", id: saved.run.id, byte_offset: offset + 1 });
  assert.equal(split.details.ok, false);
  const valid = await call({ action: "report", id: saved.run.id, byte_offset: offset, max_bytes: 4 });
  assert.equal(valid.details.page.data, "😀");
  assert.equal(valid.details.page.nextOffset, offset + 4);
});

test("decoded pages retain BOM characters and bound the JSON-escaped response", async (t) => {
  const env = await fixture(t);
  const saved = await env.install(1, "completed", `\uFEFF${"\\".repeat(20_000)}`);
  const call = env.tool();
  const offset = Buffer.byteLength(JSON.stringify(saved.report).split("\uFEFF")[0]);
  const bom = await call({ action: "report", id: saved.run.id, byte_offset: offset, max_bytes: 3 });
  assert.equal(bom.details.page.data, "\uFEFF");
  const response = await call({ action: "report", id: saved.run.id, byte_offset: offset + 3, max_bytes: 8192 });
  assert.ok(Buffer.byteLength(response.content[0].text) <= 16 * 1024);
  assert.equal(response.details.page.nextOffset, offset + 3 + Buffer.byteLength(response.details.page.data));
  assert.ok(response.details.page.data.length > 0);
});

test("host-qualified escaped Unicode report pages stay bounded and retain complete exact bytes", async (t) => {
  const env = await fixture(t);
  const saved = await env.install(1, "completed", (`${"\\".repeat(4000)}😀é\n\"`).repeat(8));
  const original = JSON.stringify(saved.report);
  const digest = createHash("sha256").update(original).digest("hex");
  const call = env.tool();
  const chunks = [];
  let offset = 0;
  let qualificationRequiresFitting = false;
  do {
    const reply = await call({ action: "report", id: saved.run.id, byte_offset: offset, max_bytes: 8192, sha256: digest });
    assert.equal(reply.details.ok, true);
    const sourcePage = reply.details.page;
    assert.ok(Buffer.byteLength(sourcePage.data) <= 8192);
    assert.ok(Buffer.byteLength(reply.content[0].text) <= MAX_SUBAGENT_RESPONSE_BYTES);
    const withMetadata = { ...sourcePage, host_status: "Unknown host state; retained metadata is incomplete and cannot establish current authority." };
    qualificationRequiresFitting ||= Buffer.byteLength(JSON.stringify(withMetadata)) > MAX_SUBAGENT_RESPONSE_BYTES;
    const page = boundSubagentReportPage(withMetadata);
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= MAX_SUBAGENT_RESPONSE_BYTES);
    assert.equal(page.sha256, digest);
    assert.equal(page.bytes, Buffer.byteLength(original));
    chunks.push(page.data);
    if (page.nextOffset !== null) {
      assert.equal(page.nextOffset, offset + Buffer.byteLength(page.data));
      assert.ok(page.nextOffset > offset);
    }
    offset = page.nextOffset;
  } while (offset !== null);
  assert.ok(qualificationRequiresFitting, "the regression crosses the final response cap after adding host metadata");
  assert.equal(chunks.join(""), original);
  assert.deepEqual(JSON.parse(chunks.join("")), saved.report);
  assert.equal(createHash("sha256").update(chunks.join("")).digest("hex"), digest);
});

test("report page fitting refuses metadata that leaves no complete character instead of a zero-progress cursor", () => {
  assert.throws(() => boundSubagentReportPage({ encoding: "utf8", data: "😀", offset: 0, nextOffset: null,
    host_status: "x".repeat(MAX_SUBAGENT_RESPONSE_BYTES) }), /no room/);
});
