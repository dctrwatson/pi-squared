import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ArtifactResolutionError } from "../../extensions/agent-tools/artifact-read.ts";
import { createCaptureReadTool } from "../../extensions/agent-tools/capture-read.ts";

const id = "123e4567-e89b-42d3-a456-426614174100";
const guide = await readFile(new URL("../../skills/codemode/references/capture-string-scan.md", import.meta.url), "utf8");
const scripts = [...guide.matchAll(/```js\n([\s\S]*?)\n```/g)].map((match) => match[1]);
const executeScript = (script, tools, values) => new Function("tools", "load", `return (async () => {${script}})()`)(tools, (key) => values[key]);

function envelope(text, artifact = false, capture = "complete") {
  return { ...(artifact ? {} : { stdout_text: text }), details: {
    ok: true, exit_code: 0, signal: null, timed_out: false, stop_reason: null, cleanup: "complete",
    request: { argv: ["saved-fixture"], window: { start: "2026-10-31T00:10:00Z", end: "2026-10-31T00:39:33Z" } },
    stdout: { capture, preview: artifact ? "truncated" : "complete", captured_raw_bytes: Buffer.byteLength(text) },
    stderr: { capture: "complete", preview: "complete", captured_raw_bytes: 0 },
    ...(artifact ? { artifact: { id, stdout_path: "/not-a-grant/stdout" } } : {}),
  } };
}
const expression = 'sum(kube_horizontalpodautoscaler_status_current_replicas{namespace="fixture"}) >= 2';
const config = { pointer: "/message", contains: { rejected: "HTTP 422", duplicate: "duplicate series", expression },
  extract: { hpa: { after: "hpa=[", before: "]" }, first: { after: "first=[", before: "]" }, second: { after: "second=[", before: "]" } } };
function fixture() {
  return Array.from({ length: 60 }, (_, i) => {
    const pair = i % 2 ? ["instance-b", "instance-a"] : ["instance-a", "instance-b"];
    return { time: `2026-10-31T00:${String(10 + Math.floor(i / 2)).padStart(2, "0")}:00Z`, labels: { pod: `evaluator-${i % 2}` },
      message: `${"padding ".repeat(280)}HTTP 422 duplicate series hpa=[${i < 32 ? "capacity-a" : "capacity-b"}] first=[${pair[0]}] second=[${pair[1]}] expression=[${expression}]` };
  });
}
async function harness(t, text, { artifact = false, capture = "complete", provenanceChanges = false, denied = false } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-string-scan-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const path = join(cwd, "stdout");
  await writeFile(path, text);
  let reads = 0;
  const tool = createCaptureReadTool({ resolveArtifact: async (requestedId, stream) => {
    reads++;
    if (denied || requestedId !== id || stream !== "stdout") throw new ArtifactResolutionError("Current branch has no grant");
    return { path, provenance: { source: "saved-fixture", revision: provenanceChanges && reads > 1 ? 2 : 1 } };
  } });
  const saved = envelope(text, artifact, capture);
  const call = async (input, signal) => {
    const result = await tool.execute("scan-test", { saved_capture: saved, ...input }, signal, undefined, { cwd });
    assert.ok(Buffer.byteLength(result.content[0].text) <= 48 * 1024);
    assert.equal(result.isError, !result.structuredContent.read_ok);
    return result.structuredContent;
  };
  return { tool, saved, call, reads: () => reads };
}

for (const artifact of [false, true]) {
  test(`60 saved rows retain 32/28 groups, unordered pairs, order variants, signatures and source references (artifact=${artifact})`, async (t) => {
    const rows = fixture();
    const h = await harness(t, JSON.stringify({ rows, row_count: 60, truncated: true, coverage: { returned: 60, limit: 60 } }), { artifact });
    const projection = await h.call({ project: { fields: { message: "/message" } } });
    assert.equal(projection.document.rows.projection.fields_complete, false);
    assert.equal(projection.document.rows.projection.diagnostics.fields.message.value_limit, 60);
    const values = { "saved-query-envelope": h.saved, "saved-string-scan-config": config };
    const result = await executeScript(scripts[1], { capture_read: h.call }, values);
    assert.equal(result.complete, true);
    assert.equal(result.producer_metadata.truncated, true);
    assert.deepEqual(result.producer_metadata.coverage, { returned: 60, limit: 60 });
    const scan = result.scan;
    assert.equal(scan.rows_scanned, 60);
    assert.equal(scan.items.length, 60);
    assert.equal(scan.fields_complete, true);
    const groups = {}, variants = {};
    for (const item of scan.items) {
      assert.equal(item.complete, true);
      assert.equal(item.errors.length, 0);
      assert.notEqual(item.matches.rejected, null);
      assert.notEqual(item.matches.duplicate, null);
      assert.notEqual(item.matches.expression, null);
      const pair = [item.extracts.first.text, item.extracts.second.text];
      assert.deepEqual([...pair].sort(), ["instance-a", "instance-b"]);
      variants[pair.join(",")] = (variants[pair.join(",")] ?? 0) + 1;
      groups[item.extracts.hpa.text] = (groups[item.extracts.hpa.text] ?? 0) + 1;
      const original = rows[item.source_ref.row_index].message;
      assert.equal(Buffer.from(original).subarray(item.matches.expression.start_byte, item.matches.expression.start_byte + item.matches.expression.bytes).toString(), expression);
    }
    assert.deepEqual(groups, { "capacity-a": 32, "capacity-b": 28 });
    assert.deepEqual(variants, { "instance-a,instance-b": 30, "instance-b,instance-a": 30 });
    assert.equal(scan.source_ref.field_pointer, "/message");
    assert.equal(scan.source_ref.rows_pointer, "/rows");
    assert.deepEqual(scan.source_ref.capture_ref, artifact ? { artifact_id: id, stdout: true, stderr: false } : { source: "stdout_text" });
    const representative = await executeScript(scripts[0], { capture_read: h.call }, values);
    assert.equal(representative.claim_scope, "representative message only");
    assert.equal(representative.representative.document.string_field.clipped, true);
    assert.equal(representative.representative.document.string_field.page_bytes, 2048);
  });
}

test("JSONL scans reuse exact contiguous page cursors and decoded Unicode byte offsets", async (t) => {
  const rows = [{ message: '🙂 \\" expression=[é漢🙂]' }, { message: "expression=[]" }, { message: "expression=[other]" }];
  const text = `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
  const h = await harness(t, text, { artifact: true });
  const rule = { pointer: "/message", contains: { emoji: "🙂", absent: "not present" }, extract: { expression: { after: "expression=[", before: "]" } } };
  let cursor = 0, scanned = 0;
  const expected = ["é漢🙂", "", "other"];
  for (let i = 0; i < rows.length; i++) {
    const decoded = await h.call({ format: "jsonl", jsonl_page: { start_byte: cursor, max_records: 1 }, string_scan: rule });
    assert.equal(decoded.read_ok, true);
    assert.equal(decoded.document.string_scan.scan_complete, false, "later pages are not globally complete");
    const item = decoded.document.string_scan.items[0];
    assert.equal(item.source_ref.record_start_byte, cursor);
    assert.equal(item.extracts.expression.text, expected[i]);
    const span = item.extracts.expression;
    assert.equal(Buffer.from(rows[i].message).subarray(span.start_byte, span.end_byte).toString(), expected[i]);
    assert.equal(item.matches.absent, null);
    scanned++;
    cursor = decoded.document.jsonl_page.next_start_byte;
    assert.equal(decoded.document.jsonl_page.eof, i === rows.length - 1);
  }
  assert.equal(scanned, 3);
  assert.equal(cursor, Buffer.byteLength(text));
  const all = await h.call({ format: "jsonl", string_scan: rule });
  assert.equal(all.document.string_scan.scan_complete, true);
  const badCursor = await h.call({ format: "jsonl", jsonl_page: { start_byte: 2 }, string_scan: rule });
  assert.equal(badCursor.decode_error.code, "INVALID_CURSOR");
});

for (const format of ["json", "jsonl"]) {
  test(`per-row extraction errors, missing fields and oversized strings stay explicit (${format})`, async (t) => {
    const rows = [{}, { message: 42 }, null, { message: "x".repeat(65_537) }, { message: "no delimiters" }, { message: "expression=[ok]" }];
    const text = format === "json" ? JSON.stringify({ rows }) : rows.map((row) => JSON.stringify(row)).join("\n");
    const h = await harness(t, text);
    const decoded = await h.call({ format, string_scan: { pointer: "/message", contains: { x: "x" }, extract: { expression: { after: "expression=[", before: "]" } } } });
    assert.equal(decoded.read_ok, false);
    const scan = decoded.document.string_scan;
    assert.equal(scan.scan_complete, format === "json", "JSONL non-object records also fail record coverage");
    assert.equal(scan.fields_complete, false);
    assert.deepEqual(scan.items.slice(0, 5).map((item) => item.errors[0].code), ["FIELD_NOT_FOUND", "FIELD_NOT_STRING", format === "jsonl" ? "INVALID_RECORD" : "INVALID_ROW", "STRING_TOO_LARGE", "DELIMITER_NOT_FOUND"]);
    assert.equal(scan.items[5].complete, true);
  });
}

test("row, total-byte and extraction caps cannot become exhaustive negatives", async (t) => {
  const h = await harness(t, JSON.stringify({ rows: [{ message: "abc" }, { message: "HTTP 422" }] }));
  const base = { pointer: "/message", contains: { rejected: "HTTP 422" } };
  for (const limits of [{ max_rows: 1 }, { max_total_bytes: 3 }]) {
    const decoded = await h.call({ string_scan: { ...base, ...limits } });
    assert.equal(decoded.read_ok, false);
    assert.equal(decoded.document.string_scan.scan_complete, false);
    assert.equal(decoded.document.string_scan.items.length, 1);
  }
  const big = await harness(t, JSON.stringify({ rows: [{ message: `[${"x".repeat(2049)}]` }] }));
  const decoded = await big.call({ string_scan: { pointer: "/message", contains: {}, extract: { span: { after: "[", before: "]" } } } });
  assert.equal(decoded.read_ok, false);
  assert.equal(decoded.document.string_scan.items[0].errors[0].code, "EXTRACT_TOO_LARGE");
});

test("scan output cap refuses the overflowing row without marking valid fields incomplete", async (t) => {
  const h = await harness(t, JSON.stringify({ rows: Array.from({ length: 20 }, () => ({ message: `[${"漢".repeat(600)}]` })) }));
  const decoded = await h.call({ string_scan: { pointer: "/message", contains: {}, extract: { span: { after: "[", before: "]" } } } });
  const scan = decoded.document.string_scan;
  assert.equal(decoded.read_ok, false);
  assert.equal(scan.limit_reached, "output_bytes");
  assert.equal(scan.scan_complete, false);
  assert.equal(scan.fields_complete, true);
  assert.ok(scan.items.length > 0 && scan.items.length < 20);
  assert.equal(scan.rows_scanned, scan.items.length);
  assert.equal(scan.bytes_scanned, scan.items.length * Buffer.byteLength(`[${"漢".repeat(600)}]`));
  assert.ok(Buffer.byteLength(JSON.stringify(scan)) <= scan.limits.max_output_bytes);
  assert.equal(decoded.stage, "output_limit");
  assert.equal(decoded.decode_error.code, "STRING_SCAN_OUTPUT_LIMIT");
  assert.equal(decoded.status.decode, "ok");
});

test("malformed JSONL rows retain exact source offsets and cannot establish complete records", async (t) => {
  const h = await harness(t, '{"message":"ok"}\nnot-json\n{"message":"HTTP 422"}\n');
  const decoded = await h.call({ format: "jsonl", string_scan: { pointer: "/message", contains: { rejected: "HTTP 422" } } });
  assert.equal(decoded.read_ok, false);
  assert.equal(decoded.document.string_scan.scan_complete, false);
  assert.equal(decoded.document.string_scan.fields_complete, false);
  assert.equal(decoded.document.string_scan.items[1].errors[0].code, "INVALID_JSON");
  assert.equal(decoded.document.string_scan.items[1].source_ref.record_start_byte, 17);
  assert.equal(decoded.document.jsonl_page.errors[0].start_byte, 17);
});

test("source truncation, grant denial, changed provenance, invalid UTF-8 and cancellation remain distinct", async (t) => {
  const input = { string_scan: { pointer: "/message", contains: { ok: "ok" } } };
  const text = JSON.stringify({ rows: [{ message: "ok" }], padding: "x".repeat(45_000) });
  const partial = await harness(t, text, { artifact: true, capture: "incomplete" });
  const completeSaved = await partial.call(input);
  assert.equal(completeSaved.document.string_scan.scan_complete, true);
  assert.equal(completeSaved.capture.state, "incomplete");
  assert.equal(completeSaved.capture.saved_eof, true);
  const denied = await harness(t, text, { artifact: true, denied: true });
  assert.equal((await denied.call(input)).read_ok, false);
  assert.equal((await denied.call(input)).document, undefined);
  const changed = await harness(t, text, { artifact: true, provenanceChanges: true });
  assert.equal((await changed.call(input)).decode_error.code, "PROVENANCE_CHANGED");
  const invalid = await harness(t, Buffer.from([0xff, 0x0a]), { artifact: true });
  assert.equal((await invalid.call({ ...input, format: "jsonl" })).read_ok, false);
  const abort = new AbortController(); abort.abort();
  const cancelled = await partial.call(input, abort.signal);
  assert.equal(cancelled.decode_error.code, "ABORTED");
  assert.equal(cancelled.document, undefined);
});

test("aliases and declarative scan limits reject unsupported or executable forms", async (t) => {
  const h = await harness(t, JSON.stringify({ rows: [{ message: "ok", lastState: 1 }] }));
  assert.equal((await h.call({ project: { fields: { last_state: "/lastState" } } })).read_ok, true);
  for (const alias of ["lastState", "LastState", "last-state", "0last"]) {
    assert.equal((await h.call({ project: { fields: { [alias]: "/lastState" } } })).decode_error.code, "INVALID_SELECTION");
    assert.equal((await h.call({ string_scan: { pointer: "/message", contains: { [alias]: "ok" } } })).decode_error.code, "INVALID_SELECTION");
  }
  for (const string_scan of [
    { pointer: "/message", contains: {} }, { pointer: "/message", contains: { ok: "" } },
    { pointer: "/message", contains: { ok: "ok" }, regex: ".*" },
    { pointer: "/message", contains: { ok: "ok" }, max_rows: 201 },
    { pointer: "/message", contains: { ok: "ok" }, max_string_bytes: 65_537 },
    { pointer: "/message", contains: { ok: "ok" }, max_total_bytes: 1_048_577 },
    { pointer: "/message", contains: { ok: "ok" }, extract: { span: { after: "[", before: "]", code: "eval()" } } },
  ]) assert.equal((await h.call({ string_scan })).decode_error.code, "INVALID_SELECTION");
});

test("named-container executable guide joins all four identities without environment or status dumps", async (t) => {
  const containers = ["proxy", "api", "metrics", "worker"].map((name, i) => ({ name, env: Array.from({ length: 50 }, () => ({ name: "irrelevant", value: "fixture" })),
    resources: { requests: { cpu: `${i + 1}00m`, memory: "128Mi" } } }));
  const h = await harness(t, JSON.stringify({ spec: { template: { spec: { containers } } }, status: { phase: "irrelevant" } }));
  const result = await executeScript(scripts[2], { capture_read: h.call }, { "saved-query-envelope": h.saved });
  assert.equal(result.complete, true);
  assert.equal(result.layer, "current spec");
  assert.deepEqual(result.containers.map((row) => row.name), ["proxy", "api", "metrics", "worker"]);
  assert.equal(JSON.stringify(result).includes("irrelevant"), false);
  const missing = await harness(t, JSON.stringify({ spec: { template: { spec: { containers: containers.slice(1) } } } }));
  assert.equal((await executeScript(scripts[2], { capture_read: missing.call }, { "saved-query-envelope": missing.saved })).complete, false);
});

test("invalid Unicode scalar strings cannot split byte boundaries in literals or extraction", async (t) => {
  for (const invalid of ["\ud800", "\udfff", "a\ud800b", "\ud800\ud800", "\udc00\ud800", "🙂\udc00"]) {
    const h = await harness(t, JSON.stringify({ rows: [{ message: invalid }] }));
    const decoded = await h.call({ string_scan: { pointer: "/message", contains: { x: "x" } } });
    assert.equal(decoded.read_ok, false);
    assert.equal(decoded.document.string_scan.items[0].errors[0].code, "INVALID_UNICODE");
    assert.equal((await h.call({ string_scan: { pointer: "/message", contains: { x: invalid } } })).decode_error.code, "INVALID_SELECTION");
    assert.equal((await h.call({ string_scan: { pointer: "/message", contains: {}, extract: { span: { after: invalid, before: "]" } } } })).decode_error.code, "INVALID_SELECTION");
  }
  for (const valid of ["", "ASCII", "é漢", "\ud800\udc00", "\udbff\udfff", "🙂🙂"]) {
    const h = await harness(t, JSON.stringify({ rows: [{ message: `[${valid}]` }] }));
    const decoded = await h.call({ string_scan: { pointer: "/message", contains: { x: valid || "[" }, extract: { span: { after: "[", before: "]" } } } });
    assert.equal(decoded.read_ok, true);
    assert.equal(decoded.document.string_scan.items[0].extracts.span.text, valid);
  }
});

test("JSONL keeps the 2048-character projection guard and scans long strings without a raw row dump", async (t) => {
  const h = await harness(t, `${JSON.stringify({ time: "now", message: `${"x".repeat(2049)}HTTP 422` })}\n`);
  const projected = await h.call({ format: "jsonl", jsonl_page: { max_records: 200 }, project: { fields: { message: "/message" } } });
  assert.equal(projected.read_ok, false);
  assert.equal(projected.document.rows.projection.diagnostics.limits.string_chars, 2048);
  assert.equal(projected.document.rows.projection.diagnostics.fields.message.value_limit, 1);
  const scan = await h.call({ format: "jsonl", string_scan: { pointer: "/message", contains: { rejected: "HTTP 422" } } });
  assert.equal(scan.document.string_scan.scan_complete, true);
  assert.notEqual(scan.document.string_scan.items[0].matches.rejected, null);
  assert.equal(scan.document.rows.sample, null);
  assert.equal(scan.document.rows.sample_incomplete, true);
  assert.equal(JSON.stringify(scan).includes("x".repeat(2049)), false);
});

test("native codemode describes and calls the saved-string declaration without a live query", async (t) => {
  const { InMemoryCredentialStore, fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const { DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, createAgentSession } = await import("@earendil-works/pi-coding-agent");
  const { createCodemodeExtension } = await import("../../node_modules/@earendil-works/pi-coding-agent/dist/extensions/codemode/index.js");
  const h = await harness(t, JSON.stringify({ rows: [{ message: "HTTP 422 expression=[fixture]" }] }));
  const cwd = await mkdtemp(join(tmpdir(), "pi-string-scan-codemode-"));
  const errors = [];
  let session;
  t.after(async () => { session?.dispose(); await rm(cwd, { recursive: true, force: true }); assert.deepEqual(errors, []); });
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, defaultTools: ["+codemode"], codemode: { mode: "only" } });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: join(cwd, "agent"), settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    additionalExtensionPaths: ["builtin:codemode"], systemPrompt: "", appendSystemPrompt: [],
    extensionFactories: [{ name: "codemode", builtin: true, factory: createCodemodeExtension({ models: false }) },
      (pi) => { pi.registerTool(h.tool); }],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const provider = fauxProvider({ provider: "capture-string-scan-native" });
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(provider.provider);
  ({ session } = await createAgentSession({ cwd, agentDir: join(cwd, "agent"), resourceLoader, settingsManager, modelRuntime,
    sessionManager: SessionManager.inMemory(cwd), model: provider.getModel() }));
  await session.bindExtensions({ mode: "print", onError: (error) => errors.push(error) });
  const code = `const declared = await describeTool("capture_read");
    if (!JSON.stringify(declared).includes("string_scan")) throw new Error("Missing declaration");
    store("saved-query-envelope", ${JSON.stringify(h.saved)});
    store("saved-string-scan-config", { pointer: "/message", contains: { rejected: "HTTP 422" }, extract: { expression: { after: "expression=[", before: "]" } } });
    ${scripts[1]}`;
  provider.setResponses([fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
  await session.prompt("Run the offline saved-string fixture");
  const result = session.messages.findLast((message) => message.role === "toolResult" && message.toolName === "codemode");
  assert.ok(result);
  assert.equal(result.isError, false, JSON.stringify(result.content));
  const decoded = JSON.parse(result.content.filter((item) => item.type === "text").at(-1).text);
  assert.equal(decoded.complete, true);
  assert.equal(decoded.scan.items[0].extracts.expression.text, "fixture");
  assert.equal(h.reads(), 0);
});

for (const artifact of [false, true]) {
  test(`JSONL scan output refusal retains an exact contiguous prefix and retry cursor (artifact=${artifact})`, async (t) => {
    const rows = Array.from({ length: 40 }, (_, seq) => ({ seq, message: `[${seq}:${"漢".repeat(600)}]` }));
    const text = `${rows.map(row => JSON.stringify(row)).join("\n")}\n`;
    const h = await harness(t, text, { artifact });
    const rules = { pointer: "/message", contains: {}, extract: { span: { after: "[", before: "]" } } };
    const first = await h.call({ format: "jsonl", jsonl_page: { max_records: 200 }, string_scan: rules });
    const firstScan = first.document.string_scan;
    const firstPage = first.document.jsonl_page;
    assert.equal(first.read_ok, false);
    assert.equal(first.stage, "output_limit");
    assert.equal(first.status.decode, "ok");
    assert.equal(first.decode_error.code, "STRING_SCAN_OUTPUT_LIMIT");
    assert.equal(firstPage.limit_reached, "output_bytes");
    assert.equal(firstScan.fields_complete, true);
    assert.equal(firstScan.scan_complete, false);
    assert.ok(firstScan.items.length > 0);
    assert.equal(firstScan.rows_scanned, firstScan.items.length);
    assert.equal(firstPage.records_returned, firstScan.items.length);
    assert.equal(firstPage.records_scanned, firstScan.items.length);
    assert.equal(firstPage.next_start_byte, firstScan.items.at(-1).source_ref.next_record_start_byte);
    assert.equal(firstPage.gaps.length, 0);
    assert.equal(firstPage.errors.length, 0);

    // A caller that rejects the failed page can retry the original cursor with a smaller page.
    const retry = await h.call({ format: "jsonl", jsonl_page: { start_byte: 0, max_records: firstScan.items.length }, string_scan: rules });
    assert.equal(retry.read_ok, true);
    assert.equal(retry.document.jsonl_page.next_start_byte, firstPage.next_start_byte);
    assert.deepEqual(retry.document.string_scan.items, firstScan.items);
    assert.equal(retry.document.string_scan.bytes_scanned, firstScan.bytes_scanned);

    // A caller that retains the explicit prefix can continue without a skipped or double-counted row.
    let decoded = first;
    let cursor = 0;
    let stringBytes = 0;
    const seen = [];
    for (let pageIndex = 0; pageIndex < 5; pageIndex++) {
      const scan = decoded.document.string_scan;
      const page = decoded.document.jsonl_page;
      assert.equal(page.start_byte, cursor);
      assert.equal(scan.fields_complete, true);
      assert.equal(scan.rows_scanned, scan.items.length);
      assert.equal(page.records_returned, scan.items.length);
      assert.equal(page.records_scanned, scan.items.length);
      assert.ok(Buffer.byteLength(JSON.stringify(scan)) <= scan.limits.max_output_bytes);
      let bytes = 0;
      for (const item of scan.items) {
        const ref = item.source_ref;
        assert.equal(ref.record_start_byte, cursor);
        const row = JSON.parse(Buffer.from(text).subarray(ref.record_start_byte, ref.record_end_byte).toString());
        assert.equal(item.extracts.span.text, `${row.seq}:${"漢".repeat(600)}`);
        seen.push(row.seq);
        bytes += Buffer.byteLength(row.message);
        cursor = ref.next_record_start_byte;
      }
      assert.equal(scan.bytes_scanned, bytes, "the refused row contributes no retained coverage or byte count");
      stringBytes += scan.bytes_scanned;
      assert.equal(page.next_start_byte, cursor);
      if (page.eof) { assert.equal(decoded.read_ok, true); break; }
      assert.equal(decoded.decode_error.code, "STRING_SCAN_OUTPUT_LIMIT");
      decoded = await h.call({ format: "jsonl", jsonl_page: { start_byte: cursor, max_records: 200 }, string_scan: rules });
    }
    assert.deepEqual(seen, rows.map(row => row.seq));
    assert.equal(cursor, Buffer.byteLength(text));
    assert.equal(stringBytes, rows.reduce((sum, row) => sum + Buffer.byteLength(row.message), 0));
  });
}

test("a JSONL scan row that cannot fit alone leaves zero admitted coverage and a stalled retry cursor", async (t) => {
  const message = `[${"\u0001".repeat(2048)}]`;
  const h = await harness(t, `${JSON.stringify({ message })}\n`);
  const rules = { pointer: "/message", contains: {}, extract: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`span_${i}`, { after: "[", before: "]" }])) };
  for (const max_records of [200, 1]) {
    const decoded = await h.call({ format: "jsonl", jsonl_page: { max_records }, string_scan: rules });
    const scan = decoded.document.string_scan;
    const page = decoded.document.jsonl_page;
    assert.equal(decoded.read_ok, false);
    assert.equal(decoded.stage, "output_limit");
    assert.equal(decoded.decode_error.code, "STRING_SCAN_OUTPUT_LIMIT");
    assert.equal(decoded.status.decode, "ok");
    assert.equal(scan.limit_reached, "output_bytes");
    assert.equal(scan.fields_complete, true);
    assert.equal(scan.scan_complete, false);
    assert.deepEqual(scan.items, []);
    assert.equal(scan.rows_scanned, 0);
    assert.equal(scan.bytes_scanned, 0);
    assert.equal(page.records_returned, 0);
    assert.equal(page.records_scanned, 0);
    assert.equal(page.next_start_byte, page.start_byte);
    assert.equal(page.eof, false);
  }
});
