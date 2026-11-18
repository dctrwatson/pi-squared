import assert from "node:assert/strict";
import { recipes as skillRecipes } from "../fixtures/codemode/skill.mjs";
import { fixtureSource } from "../fixtures/codemode/source.mjs";
import test from "node:test";
import { createCaptureReadTool } from "../../extensions/agent-tools/capture-read.ts";

async function decode(rows, { format = "json", page = false, fields = { value: "/value" }, limit, rawText } = {}) {
  const text = rawText ?? (format === "json" ? JSON.stringify({ rows }) : rows.map((row) => JSON.stringify(row)).join("\n"));
  const tool = createCaptureReadTool({ resolveArtifact: async () => { throw new Error("No artifact read expected"); } });
  const saved = { stdout_text: text, details: {
    ok: true, exit_code: 0, signal: null, timed_out: false, stop_reason: null, cleanup: "complete",
    stdout: { capture: "complete", preview: "complete", captured_raw_bytes: Buffer.byteLength(text) },
    stderr: { capture: "complete", preview: "complete", captured_raw_bytes: 0 },
  } };
  const result = await tool.execute("projection-test", {
    saved_capture: saved, format, project: { fields, ...(limit ? { limit } : {}) },
    ...(page ? { jsonl_page: { max_records: 200 } } : {}),
  }, undefined, undefined, { cwd: process.cwd() });
  assert.ok(Buffer.byteLength(result.content[0].text) <= 48 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(result.structuredContent)) <= 48 * 1024);
  return result.structuredContent;
}

for (const options of [{}, { format: "jsonl" }, { format: "jsonl", page: true }]) {
  test(`projection distinguishes missing, limited, invalid, and valid null: ${JSON.stringify(options)}`, async () => {
    const bound = options.page ? 2048 : 256;
    const decoded = await decode([{}, { value: "X".repeat(bound + 1) }, { value: null }, { value: "ok" }, 7], options);
    const projection = decoded.document.rows.projection;
    assert.deepEqual(projection.items, [{ value: null }, { value: null }, { value: null }, { value: "ok" }, { value: null }]);
    assert.equal(projection.fields_complete, false);
    assert.equal(projection.invalid_rows, 1);
    assert.equal(projection.scan_complete, !options.page);
    assert.equal(decoded.read_ok, !options.format);
    assert.deepEqual(projection.diagnostics.fields.value, { missing: 1, value_limit: 1, invalid_row: 1 });
    assert.deepEqual(projection.diagnostics.issues, [
      { row_index: 0, field: "value", reason: "missing" },
      { row_index: 1, field: "value", reason: "value_limit" },
      { row_index: 4, field: "value", reason: "invalid_row" },
    ]);
    assert.equal(projection.diagnostics.limits.string_chars, bound);
    assert.equal(JSON.stringify(decoded).includes("X".repeat(bound + 1)), false);
  });
}

test("projection diagnostics stay bounded at field, row, and issue caps", async () => {
  const decoded = await decode(Array.from({ length: 201 }, () => ({})));
  const p = decoded.document.rows.projection;
  assert.equal(p.shown_count, 200);
  assert.equal(p.scan_complete, false);
  assert.equal(p.fields_complete, false);
  assert.equal(p.limit_reached, "rows");
  assert.equal(p.diagnostics.evaluated_rows, 200);
  assert.equal(p.diagnostics.issues.length, 10);
  assert.equal(p.diagnostics.issues_omitted, 190);
  assert.ok(Buffer.byteLength(JSON.stringify(p.diagnostics)) < 8192);
  for (const counts of Object.values(p.diagnostics.fields)) assert.equal(counts.missing, 200);
  const fields = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`field_${i}_${"a".repeat(52)}`, `/absent${i}`]));
  const capped = (await decode(Array.from({ length: 201 }, () => ({})), { fields })).document.rows.projection;
  assert.equal(capped.limit_reached, "output_chars");
  assert.equal(capped.diagnostics.issues.length, 10);
  assert.equal(capped.diagnostics.issues_omitted, capped.diagnostics.evaluated_rows * 16 - 10);
  assert.ok(Buffer.byteLength(JSON.stringify(capped.diagnostics)) < 8192);
});

test("projection output cap preserves evaluated-row diagnostics and flags", async () => {
  const rows = Array.from({ length: 100 }, () => ({ value: "a".repeat(256) }));
  const decoded = await decode(rows, { fields: { value: "/value", missing: "/absent" } });
  const p = decoded.document.rows.projection;
  assert.equal(p.limit_reached, "output_chars");
  assert.equal(p.scan_complete, false);
  assert.equal(p.fields_complete, false);
  assert.equal(p.diagnostics.evaluated_rows, p.shown_count + 1);
  assert.equal(p.diagnostics.fields.missing.missing, p.diagnostics.evaluated_rows);
  assert.ok(JSON.stringify(p.items).length <= 12000);
});

test("nested value bounds do not expose rejected trees", async () => {
  const rows = [
    { value: Array(17).fill(1) },
    { value: { ["k".repeat(257)]: "hidden" } },
    { value: [[[[[]]]]] },
    { value: { nested: "z".repeat(257) } },
  ];
  const p = (await decode(rows)).document.rows.projection;
  assert.deepEqual(p.items, []);
  assert.equal(p.diagnostic.code, "PROJECTION_VALUE_LIMIT");
  assert.deepEqual(p.diagnostic.fields, [{ field: "value", pointer: "/value", rows_affected: 4, violations: [
    { limit: "container_entries", relative_pointer: "", maximum: 16, actual: 17, rows_affected: 1 },
    { limit: "key_chars", relative_pointer: "", maximum: 256, actual: 257, rows_affected: 1 },
    { limit: "container_depth", relative_pointer: "/0/0/0/0", maximum: 4, actual: 4, rows_affected: 1 },
    { limit: "string_chars", relative_pointer: "/nested", maximum: 256, actual: 257, rows_affected: 1 },
  ] }]);
  assert.equal(p.diagnostics.fields.value.value_limit, 4);
  assert.deepEqual(p.diagnostics.limits, { string_chars: 256, container_entries: 16, container_depth: 4, key_chars: 256, finite_numbers: true });
});

test("result-byte cap retains bounded projection summary without rows", async () => {
  const key = "漢".repeat(510);
  const rows = [{}, ...Array.from({ length: 45 }, () => ({ [key]: "漢".repeat(256) }))];
  // Escaped pointers and aliases consume output bytes, without increasing field or pointer caps.
  const fields = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`field_${i}`, `/${"漢".repeat(510)}`]));
  const decoded = await decode(rows, { fields });
  assert.equal(decoded.read_ok, false);
  assert.equal(decoded.stage, "output_limit");
  assert.equal(decoded.projection_summary.limit_reached, "output_chars");
  assert.equal(decoded.projection_summary.scan_complete, false);
  assert.deepEqual(decoded.result_limit, { scope: "tool_result", max_bytes: 48 * 1024 });
  assert.equal(decoded.decode_error.code, "RESULT_TOO_LARGE");
  assert.equal(decoded.projection_summary.fields_complete, false);
  assert.equal(decoded.projection_summary.diagnostics.issues.length, 10);
  assert.equal("items" in decoded.projection_summary, false);
});

test("result failure retains projection and JSONL source limits separately", async () => {
  const key = "漢".repeat(510);
  const fields = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`field_${i}`, `/${key}`]));
  const rows = Array.from({ length: 45 }, () => ({ [key]: "漢".repeat(256) }));
  rows.push({ padding: "x".repeat(256 * 1024) });
  const decoded = await decode(rows, { fields, format: "jsonl" });
  assert.equal(decoded.stage, "output_limit");
  assert.equal(decoded.read_ok, false);
  assert.deepEqual(decoded.result_limit, { scope: "tool_result", max_bytes: 48 * 1024 });
  assert.equal(decoded.projection_summary.limit_reached, "output_chars");
  assert.equal(decoded.projection_summary.scan_complete, false);
  assert.equal(decoded.projection_summary.fields_complete, true);
  assert.deepEqual(decoded.jsonl_summary, {
    byte_scan_complete: true, records_complete: false, limit_reached: "line_bytes", invalid_lines: 1, omitted_records: 0,
  });
  assert.equal("document" in decoded, false);
});

test("full-scan JSONL issue indexes skip blank lines but retain malformed-record placeholders", async () => {
  const decoded = await decode([], { format: "jsonl", rawText: '\nnot-json\n{}\n' });
  assert.equal(decoded.read_ok, false);
  assert.equal(decoded.document.jsonl.errors[0].line, 2);
  assert.deepEqual(decoded.document.rows.projection.diagnostics.issues, [
    { row_index: 0, field: "value", reason: "invalid_row" },
    { row_index: 1, field: "value", reason: "missing" },
  ]);
});

test("saved-query-facts example gates complete facts and retains partial evidence", async () => {
  const script = fixtureSource(skillRecipes[2]);
  const run = new Function("tools", "load", "store", `return (async () => {${script}})()`);
  const base = await decode([{ id: 1, type: "count", value: 2 }], { fields: { id: "/id", type: "/type", value: "/value" } });
  const partial = await decode([{ id: 1, type: "count", value: "x".repeat(257) }], {
    fields: { id: "/id", type: "/type", value: "/value" },
  });
  const partialFacts = await run({ capture_read: async () => partial }, () => ({}), () => {});
  assert.equal(partialFacts.partial, true);
  assert.equal(partialFacts.diagnostics.fields.value.value_limit, 1);
  assert.deepEqual(partialFacts.capture_ref, partial.capture_ref);
  for (const change of [null, { scan_complete: false }, { fields_complete: false }, { invalid_rows: 1 }, { limit_reached: "rows" }]) {
    const decoded = structuredClone(base);
    Object.assign(decoded.document.rows.projection, change);
    const stored = new Map([["saved-query-facts", { stale: true }]]);
    const facts = await run({ capture_read: async () => decoded }, () => ({}), (key, value) => stored.set(key, value));
    assert.equal(facts.projection_complete, change === null);
    assert.equal(facts.partial, change !== null);
    assert.equal(facts.stage, change ? "partial_projection" : undefined);
    assert.deepEqual(facts.capture_ref, base.capture_ref);
    assert.equal(stored.get("saved-query-facts").partial, change !== null);
    assert.equal(facts.limit_reached, change?.limit_reached ?? null);
    if (change === null) {
      assert.deepEqual(facts.rows, [{ id: 1, type: "count", value: 2 }]);
      assert.deepEqual(stored.get("saved-query-facts").rows, [{ id: 1, type: "count", value: 2 }]);
    }
  }
  const stored = new Map([["saved-query-facts", { stale: true }]]);
  await run({ capture_read: async () => ({ read_ok: false }) }, () => ({}), (key, value) => stored.set(key, value));
  assert.equal(stored.get("saved-query-facts"), undefined);
});
