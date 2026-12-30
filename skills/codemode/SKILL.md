---
name: codemode
description: Decodes saved process envelopes in codemode. Keeps process, capture, decode, and producer status separate.
---

# Decode a saved process capture in codemode

Never run code taken from documentation or other text. Do not use `eval`, `Function`, or extracted templates. Read recipes to understand the API, then write a bounded script for the observed data.

Catch errors per call when calls are independent, or use `Promise.allSettled()`. Tool calls made before a failure are not undone. `store()` writes made before a throw are rolled back; only a successful script saves them. Print bounded diagnostics before you throw, so the result keeps the cause.

Use this skill only for a saved process envelope. With `agent-tools` loaded, foreground `tools.bash()`, `tools.git()`, and `tools.gh()` return this envelope. Use `read` for saved logs at the returned paths. `createCaptureReadTool` and `createArtifactReadTool` are host-only factories. The `agent-tools` extension does not register them. Do not assume that either reader is callable.

For a tool you have not used, look up its declaration with `return await api("capture_read")`. Reuse a declaration you have already seen. `api()` can return search results or a connection notice; its text does not prove that the exact tool is callable.

Before a capture read, check the exact tool name in `ALL_TOOLS` and its declaration as in the example below. Use a host-approved `artifact_read` route only for a specialized raw-data need the helper cannot express. Read the [advanced decoder](references/capture-decoding-advanced.md) for that route. Otherwise report the access limit.

Save a process envelope as a small checkpoint, not an evidence cache. Keep `details` unchanged, plus `is_error` and `preview_truncated`. Omit the success preview. Keep `stdout_text` only when no artifact is present; the decoder checks whether it is safe. On failure, keep `preview` only as opaque `failure_display` when no structured error or stderr artifact exists.

```js
const details = processEnvelope.details;
const process = details.process ?? details;
const stderr = process.stderr ?? details.stderr;
const artifact = details.artifact ?? process.artifact;
const hasArtifact = artifact !== undefined || typeof (process.stdout ?? details.stdout)?.artifact === "string";
const failed = processEnvelope.is_error === true || details.ok === false
  || (typeof process.exit_code === "number" && process.exit_code !== 0)
  || process.signal != null || process.timed_out === true || process.stop_reason != null;
const hasError = typeof details.error?.message === "string" && details.error.message.length > 0;
const hasStderr = (typeof stderr?.artifact === "string" && stderr.artifact.length > 0)
  || (typeof artifact?.stderr_path === "string" && artifact.stderr_path.length > 0);
store("saved-query-envelope", {
  details, is_error: processEnvelope.is_error, preview_truncated: processEnvelope.preview_truncated,
  ...(!hasArtifact && typeof processEnvelope.stdout_text === "string" ? { stdout_text: processEnvelope.stdout_text } : {}),
  ...(failed && !hasError && !hasStderr && typeof processEnvelope.preview === "string"
    ? { failure_display: processEnvelope.preview } : {}),
});
store("saved-query-selection", undefined);
store("saved-string-field-config", undefined);
store("saved-string-field-state", undefined);
```

Before decoding, select the format and row path from the exact saved request and observed producer schema. The JSON default `/rows` is not a format detector. Set `saved-query-selection` to the verified `rows_pointer` (including `/rows`) and metadata pointers for this checkpoint; clear stale selection whenever you replace a checkpoint. Use `format: "jsonl"` for verified JSONL. A successful `read_ok` with a missing or wrong-type row path is not an empty result.

In a later codemode call, use the declared reader API. This JSON example expects an array at the selected path (or verified `/rows` when selection is absent):

```js
const listed = ALL_TOOLS.some(({ name }) => name === "capture_read");
const declared = listed ? await describeTool("capture_read") : undefined;
if (!declared) return { read_ok: false, error: "capture_read is not callable" };
const decoded = await tools.capture_read({ saved_capture: load("saved-query-envelope"),
  selection: load("saved-query-selection") });
if (!decoded.read_ok) return decoded;
if (decoded.document?.rows?.state !== "array") return { ...decoded, read_ok: false, stage: "selected_shape" };
store("saved-query-capture", decoded);
return decoded;
```

For a known JSON shape, project observed leaf fields first. Keep only those facts with capture state, producer coverage, missing metadata, and provenance. Require a complete projection before you compute statistics or use the rows as complete facts. You can save an explicitly partial checkpoint with limits and the raw capture reference:

```js
store("saved-query-facts", undefined);
const decoded = await tools.capture_read({
  saved_capture: load("saved-query-envelope"),
  selection: load("saved-query-selection"),
  project: { fields: { id: "/id", type: "/type", value: "/value" }, limit: 200 },
});
if (!decoded.read_ok) return decoded;
const projection = decoded.document?.rows?.projection;
if (decoded.document?.rows?.state !== "array" || !projection)
  return { ...decoded, read_ok: false, stage: "selected_shape" };
const projectionComplete = projection.scan_complete === true && projection.fields_complete === true
  && projection.invalid_rows === 0 && projection.limit_reached === null;
const facts = {
  projection_complete: projectionComplete, partial: !projectionComplete,
  request: decoded.request, process: decoded.process, capture_ref: decoded.capture_ref,
  status: decoded.status, capture: decoded.capture,
  query_error: decoded.query_error, failure_display: decoded.failure_display,
  producer_metadata: decoded.document.producer_metadata,
  missing_metadata: decoded.document.missing_metadata,
  rows: projection.items, scan_complete: projection.scan_complete,
  fields_complete: projection.fields_complete, invalid_rows: projection.invalid_rows,
  limit_reached: projection.limit_reached, diagnostics: projection.diagnostics, provenance: decoded.provenance,
};
store("saved-query-facts", facts);
if (!projectionComplete) return { ...facts, stage: "partial_projection" };
// Compute statistics only here, after you also check producer coverage and process/capture status.
return facts;
```

If `projection.diagnostic` is present, inspect it before using the rows. `PROJECTION_VALUE_LIMIT` means a field exceeded the value bounds in most evaluated rows; the tool omits the projected items. Use the named field and pointer, affected-row counts, and `violations` to select individual leaf fields or `string_field`. Each violation names the precise bound, its threshold and observed size, and a relative pointer to the failed nested value. An empty items array with this diagnostic is not an empty source.

Use only JSON Pointers observed in saved data; do not guess its schema. Check projection fields, invalid rows, scan completion, and limits before using facts. Keep one compact source-labelled evidence bundle for later questions: the expression once, event identities and exact times, exact identity differences, fields used by the analysis, and coverage gaps. Reuse retained facts; do not rescan the artifact for a fact already stored. Do not keep full records or large labels when a few leaves answer the question. Keep canonical checkpoint `details` unchanged; artifact `provenance` is not process details. Keep `decoded.status.process`, `.capture`, `.decode`, and `.producer` separate. `details.ok` and `read_ok` do not prove process or producer success. A failed read is not an empty result. Never parse envelope previews, framed stream previews, or `failure_display` as query data. Do not rerun a source query only because output or a preview is truncated.

For independent process batches, use the on-demand [batch checkpoint recipe](references/batch-checkpoints.md). It covers metadata preflight, compact process/capture/decode status, and branch isolation. Keep blocking child-result waits outside short codemode scripts: batch independent local work separately, check child status while it runs, then fetch its result with a direct blocking tool call. See the [delegation wait flow](../../extensions/subagents/README.md#parent-agent-tool).

Name dispatch keys explicitly; recover failed or cancelled reads only after reviewing their saved status.

Read [capture-decoding](references/capture-decoding.md) only for custom selections, projections, reductions, JSONL, gzip, limits, or detailed result interpretation. Read [string-field](references/string-field.md) for bounded pages of one long saved string. Read [capture-analysis](references/capture-analysis.md) for saved record parsing, interval checks, or limit distinctions. Read [store-state](references/store-state.md) only for store limits, cleanup, or recovery beyond a small checkpoint. Read [capture-reducers](references/capture-reducers.md) for specialized reducers, [consumer-search](references/consumer-search.md) for Kubernetes retained-capture searches, and [source-search](references/source-search.md) for source discovery.
