import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCaptureReadTool } from "../../extensions/agent-tools/capture-read.ts";
import { createArtifactReadTool } from "../../extensions/agent-tools/artifact-read.ts";

const artifactId = "12345678-1234-1234-1234-123456789abc";
async function fixture(t, document) {
  const directory = await mkdtemp(join(tmpdir(), "capture-handoff-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "stdout");
  const text = JSON.stringify(document);
  await writeFile(path, text);
  const options = { resolveArtifact: () => ({ path, provenance: { artifact_id: artifactId, source_entry_id: "entry", observed_at: "2026-01-01T00:00:00Z" } }) };
  const saved = { details: { ok: true, exit_code: 0, signal: null, timed_out: false, stop_reason: null, cleanup: "complete", artifact: { id: artifactId, stdout_path: path }, stdout: { capture: "complete", captured_raw_bytes: Buffer.byteLength(text) }, stderr: { capture: "complete", captured_raw_bytes: 0 } } };
  return { saved, options, bytes: Buffer.byteLength(text) };
}
async function decode(f, input) {
  const result = await createCaptureReadTool(f.options).execute("read", { saved_capture: f.saved, ...input }, undefined, undefined, { cwd: process.cwd() });
  return result.structuredContent;
}

test("1596 saved vector rows reduce through every byte page", async (t) => {
  const rows = Array.from({ length: 1596 }, (_, i) => ({ measure: `m${i % 4}`, value: i, padding: "x".repeat(100) }));
  const f = await fixture(t, { rows });
  const result = await decode(f, { reduce: { group_pointer: "/measure", value_pointer: "/value" } });
  const reduction = result.document.rows.reduction;
  assert.equal(result.read_ok, true);
  assert.equal(result.capture.bytes_read, f.bytes);
  assert.equal(result.capture.saved_eof, true);
  assert.ok(result.capture.page_count > 1);
  assert.equal(reduction.rows_scanned, 1596);
  assert.equal(reduction.scan_complete, true);
  assert.equal(reduction.groups_complete, true);
  assert.equal(reduction.groups.reduce((n, g) => n + g.count, 0), 1596);
  assert.equal(reduction.groups.reduce((n, g) => n + g.sum, 0), 1596 * 1595 / 2);
});

test("122 stats rows return exact per-measure count min max sum below output cap", async (t) => {
  const rows = Array.from({ length: 122 }, (_, i) => ({ measure: `m${i % 2}`, value: i }));
  const f = await fixture(t, { rows });
  const result = await decode(f, { reduce: { group_pointer: "/measure", value_pointer: "/value" } });
  assert.equal(result.document.rows.reduction.groups_complete, true);
  assert.deepEqual(result.document.rows.reduction.groups, [
    { group: "m0", count: 61, min: 0, max: 120, sum: 3660, positive_count: 60 },
    { group: "m1", count: 61, min: 1, max: 121, sum: 3721, positive_count: 61 },
  ]);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 4096);
});

test("JSON artifact pages require fields and retain every selected row", async (t) => {
  const rows = Array.from({ length: 1596 }, (_, i) => ({ id: i, labels: { pod: `pod-${i}` } }));
  const f = await fixture(t, { data: { result: rows } });
  const tool = createArtifactReadTool(f.options);
  const args = { artifact_id: artifactId, mode: "json", array_pointer: "/data/result", limit: 100, max_bytes: 4096 };
  const missing = await tool.execute("missing", args, undefined, undefined, { cwd: process.cwd() });
  assert.equal(missing.structuredContent.error.code, "INVALID_INPUT");
  const retained = [];
  let offset = 0;
  do {
    const response = await tool.execute("page", { ...args, fields: { id: "/id", pod: "/labels/pod" }, offset }, undefined, undefined, { cwd: process.cwd() });
    const page = response.structuredContent;
    assert.equal(page.ok, true);
    retained.push(...page.data);
    if (!page.page.has_more) break;
    assert.ok(page.page.next_offset > offset);
    offset = page.page.next_offset;
  } while (true);
  assert.equal(retained.length, 1596);
  assert.deepEqual(retained.at(-1), { id: 1595, pod: "pod-1595" });
});

test("Kubernetes status is not default producer metadata; explicit pointers retain the bound", async (t) => {
  const conditions = Array.from({ length: 6 }, (_, i) => ({ type: `condition-${i}`, status: "True" }));
  const f = await fixture(t, { apiVersion: "v1", kind: "Node", status: { conditions, padding: "x".repeat(9000) } });
  const result = await decode(f, { selection: { rows_pointer: "/status/conditions" } });
  assert.equal(result.read_ok, true);
  assert.equal(result.document.rows.count, 6);
  assert.equal(result.status.producer, "unknown");
  assert.equal("status" in result.document.selection.metadata_pointers, false);
  const explicit = await decode(f, { selection: { rows_pointer: "/status/conditions", metadata_pointers: { status: "/status" } } });
  assert.equal(explicit.decode_error.code, "METADATA_TOO_LARGE");
  assert.equal(explicit.metadata_sizes[0].pointer, "/status");
  assert.ok(explicit.metadata_sizes[0].chars > 8192);
  const service = await fixture(t, { apiVersion: "v1", kind: "Service", status: { loadBalancer: {} } });
  assert.equal((await decode(service, {})).status.producer, "unknown");
});

test("majority oversized projection returns one diagnostic and no null rows", async (t) => {
  const f = await fixture(t, { rows: Array.from({ length: 20 }, () => ({ labels: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`label${i}`, i])) })) });
  const result = await decode(f, { project: { fields: { labels: "/labels" } } });
  const projection = result.document.rows.projection;
  assert.equal(projection.fields_complete, false);
  assert.deepEqual(projection.items, []);
  assert.equal(projection.diagnostic.code, "PROJECTION_VALUE_LIMIT");
  assert.deepEqual(projection.diagnostic.fields, [{ field: "labels", pointer: "/labels", rows_affected: 20,
    violations: [{ limit: "container_entries", relative_pointer: "", maximum: 16, actual: 17, rows_affected: 20 }] }]);
  assert.equal(projection.diagnostic.total_rows, 20);
  const leaves = await decode(f, { project: { fields: { label: "/labels/label0" } } });
  assert.equal(leaves.document.rows.projection.fields_complete, true);
  assert.equal(leaves.document.rows.projection.items.length, 20);
});

test("request occurs once in decoded results while source identity remains", async (t) => {
  const f = await fixture(t, { rows: [] });
  const request = { expression: "unique-request-marker", target: "fixture" };
  f.saved.details.request = request;
  const resolver = f.options.resolveArtifact;
  f.options.resolveArtifact = () => {
    const resolution = resolver();
    return { ...resolution, provenance: { ...resolution.provenance, request } };
  };
  const result = await decode(f, {});
  assert.equal(JSON.stringify(result).split("unique-request-marker").length - 1, 1);
  assert.equal(result.capture_ref.artifact_id, artifactId);
  assert.equal(result.provenance.source_entry_id, "entry");
  assert.equal(result.provenance.observed_at, "2026-01-01T00:00:00Z");
});

test("raw saved matrix supports bounded top-N and later questions without a source rerun", async (t) => {
  const series = Array.from({ length: 122 }, (_, i) => ({ metric: { pod: `pod-${i}` }, values: [[0, "0"], [30, String(i)], [60, String(i)]] }));
  const f = await fixture(t, { data: { result: series } });
  assert.ok(f.bytes < 1024 * 1024);
  const tool = createArtifactReadTool(f.options);
  const retained = [];
  let offset = 0;
  while (true) {
    const result = (await tool.execute("matrix", {
      artifact_id: artifactId, mode: "json", array_pointer: "/data/result",
      fields: { pod: "/metric/pod", samples: "/values" }, offset, limit: 50,
    }, undefined, undefined, { cwd: process.cwd() })).structuredContent;
    assert.equal(result.ok, true);
    retained.push(...result.data);
    if (!result.page.has_more) break;
    offset = result.page.next_offset;
  }
  const stats = retained.map(({ pod, samples }) => ({ pod, sum: samples.reduce((sum, [, value]) => sum + Number(value), 0) }));
  const top = [...stats].sort((a, b) => b.sum - a.sum).slice(0, 5);
  assert.equal(top[0].pod, "pod-121");
  assert.ok(Buffer.byteLength(JSON.stringify(top)) < 1024);
  assert.equal(stats.find(({ pod }) => pod === "pod-10").sum, 20);
  assert.equal(retained.length, 122);
});

test("one saved 122-series range supports exact top-N firing duration and tool-free follow-up", async (t) => {
  const { firingDurations } = await import("../fixtures/codemode/firing-duration.mjs");
  const series = Array.from({ length: 122 }, (_, i) => ({
    metric: { pod: `pod-${i}`, ...Object.fromEntries(Array.from({ length: 18 }, (_, n) => [`unused${n}`, "not printed"])) },
    values: Array.from({ length: 11 }, (_, point) => [point * 30, point < i % 11 ? "1" : "0"]),
  }));
  let sourceCalls = 0;
  const readRange = () => { sourceCalls++; return { data: { result: series } }; };
  const f = await fixture(t, readRange());
  assert.ok(f.bytes < 1024 * 1024);
  const tool = createArtifactReadTool(f.options);
  const retained = [];
  let offset = 0;
  for (let pages = 0; pages < 10; pages++) {
    const result = (await tool.execute("firing-page", {
      artifact_id: artifactId, mode: "json", array_pointer: "/data/result", fields: { pod: "/metric/pod", samples: "/values" }, offset, limit: 20, max_bytes: 4096,
    }, undefined, undefined, { cwd: process.cwd() })).structuredContent;
    assert.equal(result.ok, true);
    retained.push(...result.data);
    if (!result.page.has_more) { assert.equal(result.page.next_offset, null); break; }
    assert.ok(result.page.next_offset > offset);
    offset = result.page.next_offset;
  }
  assert.equal(retained.length, 122);
  const stats = firingDurations(retained, { from: 0, to: 300, step: 30 });
  assert.equal(stats.every((row) => row.complete), true);
  const top = [...stats].sort((a, b) => b.firing_seconds - a.firing_seconds || a.pod.localeCompare(b.pod)).slice(0, 5);
  assert.equal(top[0].firing_seconds, 300);
  assert.ok(Buffer.byteLength(JSON.stringify(top)) < 2048);
  assert.equal(stats.find((row) => row.pod === "pod-5").firing_seconds, 150);
  assert.equal(sourceCalls, 1, "follow-up uses retained rows, not another range query");
  const invalid = firingDurations([{ pod: "partial", samples: [[0, "1"], [30, "NaN"], [90, "1"]] }], { from: 0, to: 90, step: 30 })[0];
  assert.equal(invalid.complete, false);
  assert.equal(invalid.invalid_values, 1);
  assert.equal(invalid.firing_seconds, 30, "neither a missing interval nor a final sample creates duration");
});

test("decoded inline and artifact captures preserve only provided bounded source identities", async (t) => {
  const f = await fixture(t, { rows: [] });
  const identity = { source_entry_id: "host-entry-1", observed_at: "2026-11-18T00:00:00Z" };
  Object.assign(f.saved.details, identity);
  const artifact = await decode(f, {});
  assert.equal(artifact.capture_ref.artifact_id, artifactId);
  assert.equal(artifact.capture_ref.source_entry_id, identity.source_entry_id);
  assert.equal(artifact.capture_ref.observed_at, identity.observed_at);
  delete f.saved.details.artifact;
  f.saved.stdout_text = '{"rows":[]}';
  f.saved.details.stdout.preview = "complete";
  f.saved.details.stderr.preview = "complete";
  const inline = await decode(f, {});
  assert.equal(inline.read_ok, true);
  assert.deepEqual(inline.capture_ref, { source: "stdout_text", ...identity });
  delete f.saved.details.source_entry_id;
  delete f.saved.details.observed_at;
  const unknown = await decode(f, {});
  assert.deepEqual(unknown.capture_ref, { source: "stdout_text" });
  assert.equal(unknown.provenance, null);
  f.saved.details.source_entry_id = "x".repeat(3000);
  f.saved.details.observed_at = "y".repeat(3000);
  const bounded = await decode(f, {});
  for (const key of ["source_entry_id", "observed_at"]) {
    assert.equal(bounded.capture_ref[key].omitted, true);
    assert.equal(bounded.capture_ref[key].reference, `saved_capture.details.${key}`);
  }
  assert.ok(Buffer.byteLength(JSON.stringify(bounded)) < 4096);
});
