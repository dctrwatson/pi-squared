# Analyze saved capture results

Use this reference after the short [capture checkpoint](../SKILL.md) when a saved result
needs record parsing or interval checks. The checkpoint keeps the native tool result in
`details`; do not substitute a presentation preview. `details.process ?? details` is the
process status path, `details.request` is the native request metadata, and
`details.error` is an outer tool error. A decoded capture exposes producer fields at
`decoded.document.producer_metadata`, rows at `decoded.document.rows`, source status at
`decoded.status`, capture state at `decoded.capture`, and provenance at
`decoded.provenance`. Do not guess paths that the result does not show.

## Branch before decoding

Keep process status and captured streams separate. A nonzero exit can still return
stdout records, but it is a failed process. Empty stdout is not an empty JSON result;
check stderr and return without parsing. `details.ok` is not a substitute for process
status. For `capture_read`, check `read_ok` before using its decoded rows. A failed read
is not an empty result.

```js
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const saved = load("saved-query-envelope");
const details = saved?.details;
if (!isObject(details)) return { stage: "checkpoint", read_ok: false };
const process = isObject(details.process) ? details.process : details;
const stdout = isObject(process.stdout) ? process.stdout : isObject(details.stdout) ? details.stdout : {};
const stderr = isObject(process.stderr) ? process.stderr : isObject(details.stderr) ? details.stderr : {};
const artifact = details.artifact ?? process.artifact;
const processFailed = saved.is_error === true || details.ok === false
  || (typeof process.exit_code === "number" && process.exit_code !== 0)
  || process.signal != null || process.timed_out === true || process.stop_reason != null;
const stdoutBytes = stdout.captured_raw_bytes ?? stdout.saved_raw_bytes ?? null;
const stdoutText = typeof saved.stdout_text === "string" ? saved.stdout_text : "";
const hasArtifactId = isObject(artifact) && typeof artifact.id === "string" && artifact.id.length > 0;
const hasStdoutArtifact = hasArtifactId && ((typeof stdout.artifact === "string" && stdout.artifact.length > 0)
  || typeof artifact.stdout_path === "string" || typeof process.stdout?.artifact === "string");
const hasSavedOutput = stdoutText.length > 0 || (hasStdoutArtifact && !(typeof stdoutBytes === "number" && stdoutBytes === 0));
const stderrPresent = (typeof stderr.captured_raw_bytes === "number" && stderr.captured_raw_bytes > 0)
  || typeof stderr.artifact === "string";
if (!hasSavedOutput) return {
  stage: stdoutBytes === 0 || (typeof saved.stdout_text === "string" && stdoutText.length === 0)
    ? "streams" : "stdout_unavailable", process_failed: processFailed,
  stdout_capture: stdout.capture ?? null, stdout_bytes: stdoutBytes,
  stderr_present: stderrPresent, decode_attempted: false,
};
const format = load("saved-query-format");
if (format !== "json" && format !== "jsonl")
  return { stage: "format", read_ok: false, error: "Set a documented JSON or JSONL format before decoding" };
const listed = ALL_TOOLS.some(({ name }) => name === "capture_read");
const declared = listed ? await describeTool("capture_read") : undefined;
if (!declared) return { stage: "reader", read_ok: false, error: "capture_read is not callable",
  process_failed: processFailed, stdout_capture: stdout.capture ?? null };
const decoded = await tools.capture_read({ saved_capture: saved, format });
if (!decoded.read_ok) return { stage: "decode", read_ok: false, process_failed: processFailed,
  status: decoded.status, error: decoded.decode_error ?? null };
const rows = decoded.document?.rows;
return { stage: "decoded", read_ok: true, process_failed: processFailed, format, status: decoded.status,
  source_capture: decoded.capture?.state ?? "unknown", row_state: rows?.state ?? "missing",
  row_count: rows?.count ?? null, jsonl_records_complete: decoded.document?.jsonl?.records_complete ?? null,
  request_present: details.request !== undefined,
  outer_error_code: typeof details.error?.code === "string" ? details.error.code : null };
```

Set `saved-query-format` explicitly to `"json"` or `"jsonl"` from the known producer
or action contract before this recipe runs. Unsupported or missing formats fail closed.
Do not infer a format from artifact contents. This recipe routes nonempty artifact-backed
stdout through `capture_read`; it does not interpret a path as an artifact grant. A failed
read stays an error, not an empty result. Process failure, capture state, decode status,
and producer status remain separate. Use
the [advanced decoder](capture-decoding-advanced.md) only when a bounded reducer needs
complete saved text and a safe route the callable reader cannot express.

## Parse complete records and nested arguments separately

Use this only when the observed saved format has one JSON object per line and a known
string field that contains nested JSON. Join chunks before parsing so a record split
across pages is not reported as malformed. The helper keeps outer-record and nested-
argument errors separate. Its returned-versus-loaded check can reveal nonzero returned
records with zero successfully loaded arguments. Offsets are both UTF-8 byte offsets
and JavaScript character offsets; the byte offset advances by each bounded UTF-8 line,
and `marker.length` sets the first record offset.

```js
const ANALYSIS_MAX_BYTES = 1024 * 1024;
const ANALYSIS_MAX_LINES = 10_000;
const ANALYSIS_MAX_LINE_BYTES = 16 * 1024;
const ANALYSIS_MAX_DETAILS = 5;
const analysisUtf8Bytes = (text) => {
  let bytes = 0;
  for (const character of text) {
    const point = character.codePointAt(0);
    bytes += point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
  }
  return bytes;
};

function parseObservedRecordChunks(chunks, { marker, argument_key, returned_records, stderr_text = "" }) {
  if (!Array.isArray(chunks) || typeof marker !== "string" || marker.length === 0
      || typeof argument_key !== "string" || argument_key.length === 0) {
    throw new Error("Expected saved text chunks, a marker, and an observed argument field");
  }
  const source = chunks.join("");
  const source_bytes = analysisUtf8Bytes(source);
  if (source_bytes > ANALYSIS_MAX_BYTES) throw new Error("Saved records exceed the 1-MiB capture limit");
  if (source.length === 0) {
    const returned = Number.isSafeInteger(returned_records) && returned_records >= 0 ? returned_records : null;
    return { decode_attempted: false, returned_records: returned, loaded_records: 0, stdout_chars: 0,
      stderr_present: stderr_text.length > 0, returned_but_none_loaded: returned !== null && returned > 0 };
  }
  const marker_start = source.indexOf(marker);
  if (marker_start < 0) {
    const returned = Number.isSafeInteger(returned_records) && returned_records >= 0 ? returned_records : null;
    return { decode_attempted: false, marker_found: false, source_bytes, returned_records: returned,
      loaded_records: 0, returned_but_none_loaded: returned !== null && returned > 0 };
  }
  const body_start = marker_start + marker.length;
  const body = source.slice(body_start);
  const lines = body.split("\n");
  const outer_errors = [];
  const argument_errors = [];
  const selected = [];
  let outer_records = 0;
  let loaded_records = 0;
  let outerErrorCount = 0;
  let argumentErrorCount = 0;
  let scanned_lines = 0;
  let line_offset = 0;
  let lineByteOffset = analysisUtf8Bytes(source.slice(0, body_start));
  let scan_complete = true;
  const recordCount = Math.min(lines.length, ANALYSIS_MAX_LINES);
  if (lines.length > recordCount) scan_complete = false;
  for (let index = 0; index < recordCount; index += 1) {
    const rawLine = lines[index];
    const line = rawLine.replace(/\r$/, "");
    const char_offset = body_start + line_offset;
    const byte_offset = lineByteOffset;
    line_offset += rawLine.length + 1;
    const rawLineBytes = analysisUtf8Bytes(rawLine);
    lineByteOffset += rawLineBytes + (index < lines.length - 1 ? 1 : 0);
    scanned_lines += 1;
    if (!line.trim()) continue;
    const line_bytes = rawLineBytes - (rawLine.length === line.length ? 0 : 1);
    if (line_bytes > ANALYSIS_MAX_LINE_BYTES) {
      scan_complete = false;
      break;
    }
    let record;
    try { record = JSON.parse(line); }
    catch {
      outerErrorCount += 1;
      if (outer_errors.length < ANALYSIS_MAX_DETAILS) outer_errors.push({ line: index + 1, byte_offset, char_offset });
      continue;
    }
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      outerErrorCount += 1;
      if (outer_errors.length < ANALYSIS_MAX_DETAILS) outer_errors.push({ line: index + 1, byte_offset, char_offset });
      continue;
    }
    outer_records += 1;
    let args;
    try {
      if (typeof record[argument_key] !== "string") throw new Error("Nested argument is not text");
      if (analysisUtf8Bytes(record[argument_key]) > ANALYSIS_MAX_LINE_BYTES) throw new Error("Nested argument exceeds the line limit");
      args = JSON.parse(record[argument_key]);
    } catch {
      argumentErrorCount += 1;
      if (argument_errors.length < ANALYSIS_MAX_DETAILS) argument_errors.push({ line: index + 1, byte_offset, char_offset });
      continue;
    }
    loaded_records += 1;
    const selectedRecord = { id: typeof record.id === "string" || typeof record.id === "number" ? record.id : null, args };
    if (selected.length < ANALYSIS_MAX_DETAILS && analysisUtf8Bytes(JSON.stringify(selectedRecord)) <= 2048) selected.push(selectedRecord);
  }
  const returned = Number.isSafeInteger(returned_records) && returned_records >= 0 ? returned_records : null;
  return {
    decode_attempted: true, marker_found: true, source_bytes, body_char_offset: body_start,
    scanned_lines, scan_complete, outer_records, outer_errors: outerErrorCount,
    outer_error_offsets: outer_errors, outer_errors_omitted: Math.max(0, outerErrorCount - outer_errors.length),
    argument_errors: argumentErrorCount, argument_error_offsets: argument_errors,
    argument_errors_omitted: Math.max(0, argumentErrorCount - argument_errors.length),
    returned_records: returned, loaded_records,
    returned_but_none_loaded: returned !== null && returned > 0 && loaded_records === 0, selected,
  };
}
```

Do not print full record arrays or raw arguments. Check both error counts and the scan
limit. A successful outer JSON parse does not prove nested arguments loaded. If the
process returned records but none loaded, report that mismatch and inspect the retained
source offsets; do not convert it to an empty-result claim.

## Separate source, producer, and projection limits

`capture.state` describes the saved process stream. An observed producer `truncated`
field describes the producer result. A projection's `limit_reached` describes only the
selected decoder output. Keep all three facts separate:

```js
function captureCoverage(decoded) {
  const rows = decoded?.document?.rows;
  const metadata = decoded?.document?.producer_metadata ?? {};
  return {
    read_ok: decoded?.read_ok === true,
    source_capture: decoded?.capture?.state ?? "unknown",
    producer_truncated: typeof metadata.truncated === "boolean" ? metadata.truncated : null,
    projection_limit: rows?.projection?.limit_reached ?? null,
    projection_scan_complete: rows?.projection?.scan_complete ?? null,
    projection_fields_complete: rows?.projection?.fields_complete ?? null,
  };
}

const decoded = await tools.capture_read({
  saved_capture: load("saved-query-envelope"),
  project: { fields: { time: "/timestamp", value: "/value" }, limit: 100 },
});
if (!decoded.read_ok) return { read_ok: false, status: decoded.status, error: decoded.decode_error ?? null };
const coverage = captureCoverage(decoded);
store("saved-query-coverage", coverage);
return coverage;
```

A projection limit does not prove source truncation. A complete saved stream does not
prove that the producer returned complete data. If producer truncation is not an
observed field, keep it `null`.

## Check timestamps and retain interval facts

Use one declared unit for numeric timestamps. The matrix reducer converts accepted ISO
date-times to numeric Unix seconds. It does not convert numeric values; declare their
observed unit in capture metadata and check it before comparison. Validate timestamp
syntax and type before using a delta. Set a plausible maximum from the question, not
from the observed result.

```js
const ANALYSIS_ISO_TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})$/;
function timestampMicros(value, numericUnit) {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (numericUnit === "seconds") return BigInt(Math.round(value * 1_000_000));
    if (numericUnit === "milliseconds") return BigInt(Math.round(value * 1_000));
    if (numericUnit === "microseconds") return BigInt(Math.round(value));
    return { error: "numeric timestamp needs seconds, milliseconds, or microseconds" };
  }
  if (typeof value !== "string") return { error: "timestamp type is not supported" };
  const match = ANALYSIS_ISO_TIME.exec(value);
  if (!match) return { error: "timestamp is not a supported ISO date-time" };
  if (match[3] !== "Z") {
    const [hours, minutes] = match[3].slice(1).split(":").map(Number);
    if (hours > 23 || minutes > 59) return { error: "timestamp offset is invalid" };
  }
  const wholeMillis = Date.parse(`${match[1]}${match[3]}`);
  if (!Number.isFinite(wholeMillis)) return { error: "timestamp date-time is invalid" };
  const fraction = BigInt((match[2] ?? "").padEnd(6, "0") || "0");
  return BigInt(wholeMillis) * 1000n + fraction;
}

function checkTimestampInterval(start, end, { numeric_unit, max_delta_seconds, expected_seconds, tolerance_seconds }) {
  if (typeof start !== typeof end) return { ok: false, error: "timestamp types differ" };
  const first = timestampMicros(start, numeric_unit);
  const last = timestampMicros(end, numeric_unit);
  if (typeof first !== "bigint") return { ok: false, error: first.error };
  if (typeof last !== "bigint") return { ok: false, error: last.error };
  const deltaMicros = last - first;
  const seconds = Number(deltaMicros) / 1_000_000;
  const plausible = deltaMicros >= 0n && seconds <= max_delta_seconds;
  const expected = Math.abs(seconds - expected_seconds) <= tolerance_seconds;
  return { ok: plausible && expected, seconds, unit: "seconds", plausible, expected };
}

const interval = checkTimestampInterval(
  "2026-10-20T19:00:00.123456Z",
  "2026-10-20T19:00:30.993559Z",
  { numeric_unit: null, max_delta_seconds: 60, expected_seconds: 30.870103, tolerance_seconds: 0.000001 },
);
store("saved-interval-fact", { source: "observed-capture", interval });
return interval;
```

The example fixture has an exact `30.870103s` interval. `BigInt` is local arithmetic;
store only the finite numeric duration and its unit. Reject mixed timestamp types, unknown
numeric units, invalid dates, negative intervals, and deltas above the stated maximum.

For temporal matrices, use `reduceTemporalMatrix` once, then run
`checkTemporalMatrix` against its retained facts. See
[capture-reducers.md](capture-reducers.md) for required families and types, finite
samples, counter resets, expected gaps, peers, provenance, and output limits. Retain the
capture source, query, window, time unit, and provenance with those facts. If the active
scope changes, redisplay them with their captured identity and mark their applicability
unknown; do not relabel old facts as evidence for the new scope or rerun the old capture.
