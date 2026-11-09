# Classify saved strings with literals

Use `capture_read.string_scan` for claims about all saved messages. For representative
messages only, use `string_field`. Neither route runs a source query or adds a grant.
Select observed JSON Pointers, not inferred field names. Keep the original checkpoint.

## Select leaves before messages

All capture aliases match `[a-z][a-z0-9_]{0,63}`. For example, use `last_state`, not
`lastState`, `LastState`, or `last-state`. Alias spelling does not change the source
pointer. Missing fields and values over a projection limit have different diagnostics.
Do not repeat a broad projection that already failed its container limit.

For a verified JSON log schema with `/rows`, `/time`, `/labels/pod`, and `/message`,
project time and identity first. Then page one exact representative string:

```js
const saved = load("saved-query-envelope");
const identity = await tools.capture_read({ saved_capture: saved,
  project: { fields: { time: "/time", pod: "/labels/pod" }, limit: 200 } });
const projected = identity.document?.rows?.projection;
if (!identity.read_ok || !projected?.scan_complete || !projected.fields_complete)
  return { stage: "identity", decoded: identity };
const representative = await tools.capture_read({ saved_capture: saved,
  string_field: { pointer: "/message", row_index: 0,
    identity_pointers: { time: "/time", pod: "/labels/pod" }, max_bytes: 2048 } });
return { identity, representative, claim_scope: "representative message only" };
```

The 2,048-character JSONL row-page guard stays in force. Full-scan projections keep
their separate 256-character string guard. A representative page cannot establish an
all-row signature count. Continue long strings with `next_cursor`; keep source and
provenance checks from [string-field.md](string-field.md).

## Declarative scan contract

`string_scan` contains:

- `pointer`: an observed string leaf, relative to each selected row, at most 512 characters.
- `contains`: up to eight lowercase aliases mapped to nonempty literal strings. Each
  literal is at most 512 JavaScript characters. Tests are case-sensitive. Each result
  is the first match's UTF-8 byte offset and byte length, or `null` for no match.
  This counts matching rows, not occurrences within a row.
- Optional `extract`: up to eight aliases mapped to `{ after, before }`. Each delimiter
  is a nonempty literal of at most 512 characters. Select the first `after`, then the
  first `before` after it. Return only the intervening text and its UTF-8 byte offsets.
  A missing delimiter is an extraction error, not an empty match. An empty span is valid.
  Extraction is not a JSON, label, or expression parser. Choose delimiters from the
  actual message grammar; do not use this route when delimiters can occur inside the value.
- Optional `max_rows` (1–200, default 200), `max_string_bytes` (1–65,536,
  default 65,536), and `max_total_bytes` (1–1,048,576, default 1,048,576).

At least one test or extraction is required. No regular expressions, callbacks, model
classification, or arbitrary code run in this reader. A span over 2,048 UTF-8 bytes is
an error; it is not clipped. The scan result has a 32,000-byte limit. An overflowing
row is not admitted. The result retains its contiguous bounded prefix, returns
`read_ok: false`, `stage: "output_limit"`, `decode_error.code: "STRING_SCAN_OUTPUT_LIMIT"`,
and `limit_reached: "output_bytes"`. This is an output failure, not a field error.
`fields_complete` still describes the retained fields; an output cap alone does not
make it false. Decode status remains `ok` when the retained records and fields are valid.
The enclosing 48-KiB tool-result limit also applies.

For JSONL, `records_returned`, `records_scanned`, `rows_scanned`, and `bytes_scanned`
cover only the retained prefix. They exclude the refused row. The next cursor points
to that row, immediately after the last retained record. A caller can keep the explicit
prefix and continue at that cursor, or reject the failed page and retry its original
cursor with fewer records. Do not count both the prefix and its retry. If no row fits,
counts remain zero and the cursor does not advance; narrow the rules. A smaller page
cannot make an oversized single-row result fit. JSON has no continuation cursor; its
prefix is incomplete. Do not use either failed result as an exhaustive or empty scan.
Use narrower rules or smaller JSONL pages, not larger global limits.

`document.string_scan` retains the rules, limits, `source_ref`, `rows_scanned`,
`bytes_scanned`, `scan_complete`, `fields_complete`, `limit_reached`, and per-row
`items`. Each item has a row locator in `source_ref`, `complete`, `errors`, and, when
the string was scanned, `total_bytes`, `matches`, and `extracts`. The shared reference
contains capture identity, format, field pointer, and JSON rows pointer when applicable.
Combine it with each row locator and enclosing `provenance` for an exact source reference.
String offsets refer to decoded UTF-8 text, not escaped JSON source bytes.

Invalid rows, absent or non-string fields, oversized strings, and extraction errors
make `fields_complete` false. A total-byte or row cap makes `scan_complete` false.
A failed scan is not a successful empty result. `scan_complete` describes traversal;
require `fields_complete` too before using negative or exhaustive results. Oversized
strings are not searched as prefixes. Keep their errors and use exact `string_field`
pages if representative access is sufficient.

For JSON, use the existing `selection.rows_pointer` (default `/rows`). JSON scans
have no continuation cursor; a local cap leaves a gap. For JSONL, use existing
`jsonl_page: { start_byte, max_records }` with `string_scan`. Without `jsonl_page`,
the scan starts at zero with at most `max_rows` records. The result uses the existing
`document.jsonl_page` cursor and errors. No second JSONL pager exists. Do not combine
`string_scan` with `project`, `reduce`, `string_field`, `gzip_field`, or
`selection.identity_pointers`.

JSONL `read_ok` can be true for one valid page before EOF. `scan_complete` is true
only for a page that starts at zero and reaches saved EOF without gaps or limits.
For a multi-page all-row claim, check every page, keep contiguous cursors and matching
capture identity, rules, and provenance, and enforce an aggregate row/byte ceiling.
A later page alone cannot establish whole-file coverage. Within a call, changed file
size or provenance fails closed. Between calls, compare returned provenance and source
references. These checks detect reported changes, not every possible in-place edit.
Every artifact page needs the host's current-branch grant. References do not add grants.

This JSON example returns the complete bounded scan, not the raw messages. Configure
`saved-string-scan-config` from observed fields before use, for example
`{ pointer: "/message", contains: { rejected: "HTTP 422", duplicate: "duplicate series" },
extract: { expression: { after: "expression=[", before: "]" } } }`.

```js
const decoded = await tools.capture_read({ saved_capture: load("saved-query-envelope"),
  selection: load("saved-query-selection"), string_scan: load("saved-string-scan-config") });
const scan = decoded.document?.string_scan;
if (!decoded.read_ok || !scan?.scan_complete || !scan.fields_complete || scan.limit_reached !== null)
  return { complete: false, status: decoded.status, capture: decoded.capture,
    capture_ref: decoded.capture_ref, provenance: decoded.provenance,
    error: decoded.decode_error, scan };
return { complete: true, request: decoded.request, process: decoded.process,
  status: decoded.status, capture: decoded.capture, provenance: decoded.provenance,
  producer_metadata: decoded.document.producer_metadata, scan };
```

Complete saved-byte coverage does not prove producer completeness, uncapped query
results, unique failures, or delivery. Preserve producer caps, original projection
failures, request bounds, process status, and capture status beside derived counts.
For larger saved captures, use existing granted artifact routes; do not rerun the source.

## Named-container comparison

For a verified workload object, select `/spec/template/spec/containers` as rows and
project resource leaves. Compare every expected container by name, not by array order.
This example expects the named fixture containers `api`, `worker`, `proxy`, and `metrics`:

```js
const decoded = await tools.capture_read({ saved_capture: load("saved-query-envelope"),
  selection: { rows_pointer: "/spec/template/spec/containers" },
  project: { fields: { name: "/name", cpu: "/resources/requests/cpu",
    memory: "/resources/requests/memory" } } });
const p = decoded.document?.rows?.projection;
if (!decoded.read_ok || !p?.scan_complete || !p.fields_complete) return decoded;
const expected = ["api", "worker", "proxy", "metrics"];
const names = p.items.map((row) => row.name);
if (names.length !== expected.length || new Set(names).size !== expected.length
    || expected.some((name) => !names.includes(name)))
  return { complete: false, error: "Missing, duplicate, or unexpected container", names };
return { complete: true, layer: "current spec", containers: p.items,
  capture_ref: decoded.capture_ref, provenance: decoded.provenance };
```

Select status and last-applied configuration separately when needed. Neither is the
current spec. Do not dump environment or status objects to obtain resource leaves.
An absent resource limit is unset, not zero; retain the missing-field diagnostic.
