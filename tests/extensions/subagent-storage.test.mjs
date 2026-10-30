import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PersistentSubagentRegistry } from "../../extensions/subagents/registry.ts";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "pi-subagent-storage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entries = [];
  const owner = "storage-parent";
  const api = { getThinkingLevel: () => "off", appendEntry: (customType, data) => {
    entries.push({ type: "custom", customType, data: structuredClone(data) });
  } };
  const ctx = { cwd: root, scopedModels: [], sessionManager: {
    getSessionId: () => owner, getSessionFile: () => join(root, "parent.jsonl"), getBranch: () => entries,
  } };
  const registry = new PersistentSubagentRegistry(api, () => { throw new Error("No backend may start during restore"); });
  registry.restore(ctx);
  const directory = join(root, "persistent-subagents", owner);
  const runs = join(directory, "runs");
  await mkdir(runs, { recursive: true });
  const install = (path, state = "running") => {
    const run = { id: "sar_test", childId: "sa_pruned", state, createdAt: 1, updatedAt: 1,
      messages: [{ id: "sam_test", runId: "sar_test", text: "Retained input", status: "queued" }] };
    entries.push({ type: "custom", customType: "persistent-subagents", data: {
      version: 3, ownerSessionId: owner, revision: entries.length + 1, upserts: [], removedIds: [],
      runs: [{ version: 1, id: run.id, childId: run.childId, path }],
    } });
    return { version: 1, run };
  };
  return { root, directory, runs, registry, ctx, entries, install };
}

test("restore confines forged external and other-parent run references without child records", async (t) => {
  for (const location of ["outside", "other-parent"]) await t.test(location, async (t) => {
    const env = await fixture(t);
    const outside = location === "outside" ? join(env.root, "outside")
      : join(env.root, "persistent-subagents", "other-parent", "runs");
    await mkdir(outside, { recursive: true });
    const target = join(outside, "sar_test-snapshot.json");
    const text = JSON.stringify(env.install(target));
    await writeFile(target, text);
    env.registry.restore(env.ctx);
    const restored = env.registry.runFor("sar_test");
    assert.equal(restored.state, "failed");
    assert.match(restored.error, /outside the owning parent storage/);
    assert.equal(restored.resultRef, undefined, "an untrusted path is not exposed as a saved report");
    assert.deepEqual(await readdir(outside), ["sar_test-snapshot.json"]);
    assert.equal(await readFile(target, "utf8"), text);
    assert.deepEqual(await readdir(env.runs), []);
    assert.equal(env.entries.length, 1, "a failed read does not replace a recoverable snapshot");
  });
});

test("valid active snapshots for pruned children restore as interrupted in their own storage", async (t) => {
  const env = await fixture(t);
  const target = join(env.runs, "sar_test-snapshot.json");
  await writeFile(target, JSON.stringify(env.install(target)));
  env.registry.restore(env.ctx);
  const run = env.registry.runFor("sar_test");
  assert.equal(run.state, "interrupted");
  assert.equal(run.messages[0].status, "undelivered");
  assert.equal(dirname(run.resultRef.path), env.runs);
  assert.notEqual(run.resultRef.path, target);
  assert.equal(JSON.parse(await readFile(target, "utf8")).run.state, "running", "historical snapshots stay immutable");
});

test("a symlinked run file is not read as a valid report", async (t) => {
  const env = await fixture(t);
  const target = join(env.runs, "sar_test-snapshot.json");
  const external = join(env.root, "external.json");
  const snapshot = env.install(target, "completed");
  snapshot.run.result = { text: "UNTRUSTED_EXTERNAL_REPORT", report: { outcome: "completed", summary: "UNTRUSTED_EXTERNAL_REPORT" } };
  await writeFile(external, JSON.stringify(snapshot));
  await symlink(external, target);
  env.registry.restore(env.ctx);
  const run = env.registry.runFor("sar_test");
  assert.equal(run.state, "failed");
  assert.equal(run.result, undefined);
  assert.doesNotMatch(JSON.stringify(run), /UNTRUSTED_EXTERNAL_REPORT/);
  assert.equal(run.resultRef, undefined);
});

test("restore refuses a symlinked run directory without writing through it", async (t) => {
  const env = await fixture(t);
  const external = join(env.root, "external-runs");
  await mkdir(external);
  const target = join(env.runs, "sar_test-snapshot.json");
  await writeFile(join(external, "sar_test-snapshot.json"), JSON.stringify(env.install(target)));
  await rm(env.runs, { recursive: true });
  await symlink(external, env.runs, "dir");
  env.registry.restore(env.ctx);
  assert.equal(env.registry.runFor("sar_test").state, "failed");
  assert.match(env.registry.runFor("sar_test").error, /Unsafe subagent storage directory/);
  assert.deepEqual(await readdir(external), ["sar_test-snapshot.json"]);
});

test("a failed snapshot read is retried on the next restore without replacing its reference", async (t) => {
  const env = await fixture(t);
  const target = join(env.runs, "sar_test-snapshot.json");
  const snapshot = env.install(target, "completed");
  snapshot.run.result = { text: "Recovered result", report: { outcome: "completed", summary: "Recovered result" } };
  env.registry.restore(env.ctx);
  assert.equal(env.registry.runFor("sar_test").state, "failed");
  assert.equal(env.entries.length, 1);
  await writeFile(target, JSON.stringify(snapshot));
  env.registry.restore(env.ctx);
  assert.equal(env.registry.runFor("sar_test").state, "completed");
  assert.equal(env.registry.runFor("sar_test").result.text, "Recovered result");
  assert.equal(env.entries.length, 1);
});

test("safe parent-directory aliases can read snapshots in the same owning storage", async (t) => {
  const env = await fixture(t);
  const alias = join(env.root, "alias");
  await symlink(env.root, alias, "dir");
  const target = join(alias, "persistent-subagents", "storage-parent", "runs", "sar_test-snapshot.json");
  const snapshot = env.install(target, "completed");
  snapshot.run.result = { text: "Alias result", report: { outcome: "completed", summary: "Alias result" } };
  await writeFile(target, JSON.stringify(snapshot));
  env.registry.restore(env.ctx);
  assert.equal(env.registry.runFor("sar_test").state, "completed");
  assert.equal(env.registry.runFor("sar_test").result.text, "Alias result");
  assert.equal(env.registry.runFor("sar_test").resultRef.path, join(env.runs, "sar_test-snapshot.json"));
});
