import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCaptureReadTool } from "../../extensions/agent-tools/capture-read.ts";

const skill = await readFile(new URL("../../skills/codemode/SKILL.md", import.meta.url), "utf8");
const [saveScript, decodeScript, factsScript] = [...skill.matchAll(/```js\n([\s\S]*?)\n```/g)].map((match) => match[1]);
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

async function harness(t, document, { exitCode = 0, capture = "complete" } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-codemode-saved-facts-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const path = join(cwd, "stdout");
  const text = JSON.stringify(document);
  await writeFile(path, text);
  const artifactId = "123e4567-e89b-42d3-a456-426614174167";
  const provenance = { request_id: "artifact-request", stream: "stdout", capture: { state: capture } };
  let reads = 0;
  const tool = createCaptureReadTool({ resolveArtifact: async (id, stream) => {
    assert.equal(id, artifactId);
    assert.equal(stream, "stdout");
    reads++;
    return { path, provenance };
  } });
  const envelope = {
    details: {
      ok: true, tool: "fixture", exit_code: exitCode, signal: null, timed_out: false,
      stop_reason: null, cleanup: "complete", duration_ms: 7,
      request: { argv: ["fixture", "--summary"], started_at: "2026-01-01T00:00:00Z" },
      artifact: { id: artifactId, stdout_path: "/fixture/stdout" },
      stdout: { capture, preview: "truncated", captured_raw_bytes: Buffer.byteLength(text), saved_raw_bytes: Buffer.byteLength(text) },
      stderr: { capture: "complete", preview: "complete", captured_raw_bytes: 0 },
    },
    is_error: exitCode !== 0, preview_truncated: true, preview: "not JSON data",
  };
  const state = new Map();
  const calls = [];
  const tools = { capture_read: async (input) => {
    calls.push("capture_read");
    const result = await tool.execute("saved-facts", input, undefined, undefined, { cwd, hasUI: false, mode: "json" });
    return result.structuredContent;
  } };
  const run = (script) => new AsyncFunction("store", "load", "tools", "ALL_TOOLS", "describeTool", "processEnvelope", script)(
    (key, value) => state.set(key, structuredClone(value)), (key) => state.get(key), tools,
    [{ name: "capture_read" }], async () => ({ name: "capture_read" }), envelope,
  );
  await run(saveScript);
  return { run, state, calls, envelope, provenance, reads: () => reads };
}

test("short capture recipe rejects missing and wrong-type selected rows without stdout recovery", async (t) => {
  for (const selected of [undefined, "not an array", null]) {
    const h = await harness(t, { series: selected });
    h.state.set("saved-query-selection", { rows_pointer: "/series" });
    const result = await h.run(decodeScript);
    assert.equal(result.read_ok, false);
    assert.equal(result.stage, "selected_shape");
    assert.equal(result.status.decode, "ok", "JSON decoding and selected shape are separate outcomes");
    assert.equal(result.document.rows.state, selected === undefined ? "missing" : "wrong_type");
    assert.equal(h.state.has("saved-query-capture"), false);
    assert.equal(h.reads(), 1);
  }
  const empty = await harness(t, { series: [] });
  empty.state.set("saved-query-selection", { rows_pointer: "/series" });
  assert.equal((await empty.run(decodeScript)).document.rows.count, 0);
});

test("a new checkpoint clears stale selection and both recipes retain shape-failure diagnostics", async (t) => {
  const h = await harness(t, { rows: [] }, { exitCode: 1 });
  const stateGuide = await readFile(new URL("../../skills/codemode/references/store-state.md", import.meta.url), "utf8");
  const stateCheckpointScript = stateGuide.match(/```js\n([\s\S]*?)\n```/)[1];
  for (const checkpointScript of [saveScript, stateCheckpointScript]) {
    h.state.set("saved-query-selection", { rows_pointer: "/old" });
    h.state.set("saved-string-field-config", { format: "json", selection: { rows_pointer: "/old" } });
    h.state.set("saved-string-field-state", { eof: true });
    await h.run(checkpointScript);
    assert.equal(h.state.get("saved-query-selection"), undefined);
    assert.equal(h.state.get("saved-string-field-config"), undefined);
    assert.equal(h.state.get("saved-string-field-state"), undefined);
  }
  h.state.get("saved-query-envelope").details.error = { code: "QUERY_FAILED", message: "exact diagnostic" };
  h.state.set("saved-query-selection", { rows_pointer: "/missing" });
  for (const script of [decodeScript, factsScript]) {
    const result = await h.run(script);
    assert.equal(result.stage, "selected_shape");
    assert.equal(result.status.process, "failed");
    assert.equal(result.status.decode, "ok");
    assert.deepEqual(result.query_error, { code: "QUERY_FAILED", message: "exact diagnostic" });
  }
});

test("documented string-field recipe advances exact decoded text and does not reread an ended field", async (t) => {
  const reference = await readFile(new URL("../../skills/codemode/references/string-field.md", import.meta.url), "utf8");
  const script = reference.match(/```js\n([\s\S]*?)\n```/)[1];
  const text = 'escaped="quote\\slash" 🙂'.repeat(260);
  const h = await harness(t, { rows: [{ id: "event-1", message: text }] });
  h.state.set("saved-string-field-config", { format: "json", selection: { rows_pointer: "/rows" },
    string_field: { pointer: "/message", row_index: 0, identity_pointers: { id: "/id" } } });
  let reconstructed = "";
  let pages = 0;
  while (!h.state.get("saved-string-field-state")?.eof) {
    const result = await h.run(script);
    assert.ok(result.string_field, JSON.stringify(result));
    assert.deepEqual(result.string_field.identity, { id: "event-1" });
    assert.ok(result.string_field.page_bytes <= 2048);
    reconstructed += result.string_field.text;
    pages++;
    assert.ok(pages < 10);
  }
  assert.equal(reconstructed, text);
  assert.ok(pages > 1);
  const reads = h.reads();
  assert.equal((await h.run(script)).stage, "already_read");
  assert.equal(h.reads(), reads);
  h.state.get("saved-string-field-config").string_field.pointer = "/new-field";
  const stale = await h.run(script);
  assert.equal(stale.read_ok, false, "ended state cannot silently certify another field");
  assert.match(stale.error, /clear state/);
  assert.equal(h.reads(), reads);
  h.state.get("saved-string-field-config").string_field.pointer = "/message";

  h.state.delete("saved-string-field-state");
  await h.run(script);
  h.provenance.request_id = "changed-request";
  const changed = await h.run(script);
  assert.equal(changed.read_ok, false);
  assert.equal(changed.stage, "string_source_changed");
});

test("compact fact recipe retains status and canonical source fields for a tool-free follow-up", async (t) => {
  const label = 'variant="a\\b" ☃';
  const h = await harness(t, { status: "partial", rows: [{ id: label, type: "event", value: 3 }], coverage: { gap: "producer page" } },
    { exitCode: 1, capture: "incomplete" });
  const facts = await h.run(factsScript);
  assert.deepEqual(facts.rows, [{ id: label, type: "event", value: 3 }]);
  assert.deepEqual(facts.status, { process: "failed", capture: "incomplete", decode: "ok", producer: "partial" });
  assert.deepEqual(facts.request, h.envelope.details.request);
  assert.equal(facts.process.exit_code, 1);
  assert.deepEqual(facts.provenance, h.provenance);
  assert.notDeepEqual(facts.process, facts.provenance);
  assert.equal(facts.scan_complete, true);
  assert.equal(facts.fields_complete, true);
  assert.equal(facts.invalid_rows, 0);
  assert.equal(facts.limit_reached, null);
  const before = h.reads();
  const followUp = await h.run('return load("saved-query-facts").rows[0];');
  assert.deepEqual(followUp, facts.rows[0]);
  assert.equal(h.reads(), before);
  assert.deepEqual(h.calls, ["capture_read"], "saved facts need no artifact rescan or source call");
  assert.deepEqual(h.state.get("saved-query-envelope").details, h.envelope.details);
});
