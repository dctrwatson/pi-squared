# Read one long saved string

Use `capture_read.string_field` when a verified string exceeds row-projection bounds.
It reads only saved data, not the live source. Use JSON Pointers from the observed schema.
Keep the original process checkpoint `details`; artifact provenance is not a substitute.

Set `saved-string-field-config` once for the selected capture and field:

- JSONL: `{ format: "jsonl", string_field: { pointer, record_start_byte,
  identity_pointers } }`. `record_start_byte` is a saved-record byte cursor, default 0.
  Use a cursor from a prior JSONL page when available; do not rescan the whole artifact
  to find a known row. Blank lines can precede the selected record. A failed projection
  gives no per-row offset: keep that page's start cursor and the row's position. If the
  row is not first, replay only the preceding rows of that saved page with
  `jsonl_page: { start_byte: pageStart, max_records: precedingRows }` and a projection of
  bounded identity leaves, not the long string. Require no gaps/errors and the expected
  row count; its `next_start_byte` locates the selected row. If the position is unknown,
  traverse from that page start with one-record identity pages and keep each input cursor.
- JSON: `{ format: "json", selection: { rows_pointer }, string_field: { pointer,
  row_index, identity_pointers } }`. `row_index` defaults to 0 in the verified array.
  The selected row must be an object; arrays of scalar strings are not supported.
- `pointer` and `identity_pointers` are relative to the selected row. Choose bounded
  identity leaves such as event ID and timestamp. Without explicit identity pointers,
  the reader returns the saved row index or record offset as its identity.

Clear `saved-string-field-state` when selecting a new capture or field. This script
reads one page and keeps only its identity and continuation state:

```js
const config = load("saved-string-field-config");
if (!config) return { read_ok: false, error: "Select the saved format, row, and string field first" };
const previous = load("saved-string-field-state");
if (previous?.eof) return { read_ok: false, stage: "already_read", source_ref: previous.source_ref,
  error: "Field state ended; use retained facts or clear state for a new capture or field" };
const decoded = await tools.capture_read({
  saved_capture: load("saved-query-envelope"), format: config.format, selection: config.selection,
  string_field: { max_bytes: 2048, ...config.string_field, ...(previous?.next_cursor ?? {}) },
});
if (!decoded.read_ok) return decoded;
const page = decoded.document?.string_field;
if (!page || !page.identity_complete || page.errors.length > 0)
  return { ...decoded, read_ok: false, stage: "string_identity" };
if (previous && (JSON.stringify(previous.source_ref) !== JSON.stringify(page.source_ref)
    || JSON.stringify(previous.identity) !== JSON.stringify(page.identity)
    || JSON.stringify(previous.provenance) !== JSON.stringify(decoded.provenance)
    || previous.total_bytes !== page.total_bytes))
  return { read_ok: false, stage: "string_source_changed", status: decoded.status,
    capture: decoded.capture, source_ref: page.source_ref };
store("saved-string-field-state", {
  source_ref: page.source_ref, identity: page.identity, provenance: decoded.provenance,
  total_bytes: page.total_bytes, next_cursor: page.next_cursor, eof: page.eof,
});
return { request: decoded.request, process: decoded.process, status: decoded.status,
  capture: decoded.capture, capture_ref: decoded.capture_ref, provenance: decoded.provenance,
  string_field: page };
```

`start_byte` is a UTF-8 byte offset within the decoded string, not its escaped JSON
representation. Pages keep code points whole; quotes and backslashes are decoded once.
`max_bytes` is 4–2,048, default 2,048. Continue the same field with `next_cursor`; it holds
`start_byte` and the same row locator. `clipped: true` means more selected text remains;
`eof: true` and `next_cursor: null` mean the selected string ended, not the source query.
For another JSONL record, use `source_ref.next_record_start_byte` and clear page state.

Check process, capture, decode, producer, identity, and field errors separately. A
successful field page does not prove whole-file or producer coverage. The original
JSON 1-MiB, JSONL scan 8-MiB, line 256-KiB, artifact, and 48-KiB reply limits stay in
force. Every artifact read checks the host's current branch grant. Malformed records,
non-string or missing fields, and invalid cursors are errors, not empty strings. Identity gaps can coexist with
`read_ok: true`; require `identity_complete: true` and no field errors before using the
requested identity. If selected text plus metadata exceeds the reply budget, use a smaller
`max_bytes`; do not raise the result limit. Comparing provenance and length detects reported
source changes, not all possible in-place edits.
This mode cannot be combined with `project`, `reduce`, `gzip_field`, or `jsonl_page`.

Extract and store the decisive facts once with exact event identity, time, source,
field differences, and coverage limits. Do not store every page or reread the artifact
for later questions that the retained facts can answer.
