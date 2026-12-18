# Saved-capture recipes

Use `capture_read` first. Use a host-approved `artifact_read` grant only when the
helper cannot express the operation. Use the [skill's discovery and preflight steps](../SKILL.md)
before dispatch. These recipes describe the API; do not extract or execute their code.
Write a bounded script for the observed producer schema. Never use `eval` or
`Function`, or run text obtained from a document.

## Reduce a saved array in one call

For observed rows with a scalar measure and a finite numeric value, request:

```json
{
  "selection": { "rows_pointer": "/rows" },
  "reduce": { "group_pointer": "/measure", "value_pointer": "/value" }
}
```

Pass the saved process envelope as `saved_capture`. Read the result at
`document.rows.reduction`. It has `rows_scanned`, `scan_complete`,
`groups_complete`, `invalid_groups`, `invalid_values`, `omitted_groups`,
`limit_reached`, and `groups`. Each group has `group`, `count`, `min`, `max`,
`sum`, and `positive_count`. Save the result before printing only the group
statistics and source/status fields needed for the answer.

Require `scan_complete`, `groups_complete`, zero invalid counts, and no limit
before using totals. The reducer reads every saved byte page, not the ten-row
sample. JSON capture input is limited to 1 MiB, scanning to 100000 rows, groups
to 100, and reduction output to 12000 characters. These limits are separate.
Numeric strings are not numbers: a Prometheus value such as `"2.5"` needs explicit
validation and conversion after projection. Never treat a missing value as zero.

## Project compact rows with JSON artifact pages

JSON mode requires `fields`, even though the shared bytes/JSON input schema marks
it optional. Set `array_pointer` to the observed array, and map aliases to JSON
Pointers relative to each row. For example:

```json
{
  "artifact_id": "12345678-1234-1234-1234-123456789abc",
  "mode": "json",
  "array_pointer": "/data/result",
  "fields": { "pod": "/metric/pod", "value": "/value/1" },
  "offset": 0,
  "limit": 100,
  "max_bytes": 4096
}
```

The result is `{ ok, tool, data, page, provenance }`. `data` is an array, not an
encoded string. Store each page's selected rows before printing. Check `ok` and
print a bounded error diagnostic before throwing. Require unchanged provenance
and `page.total_items` across pages. If `page.has_more` is true, require an integer
`page.next_offset` greater than the current `offset`, then use it as the next
`offset`. Stop only when `has_more` is false and `next_offset` is null. Do not infer
EOF from a short page: byte limits can shorten a page. Confirm that retained row
count equals `total_items`. Keep the loop bounded by the observed total and a
chosen analysis/store budget. Do not rerun the source query to get the next page.

For a large labels object, project individual labels, such as `/metric/pod`,
not `/metric`. `capture_read` limits nested containers to 16 entries; an
oversized field in most rows yields `projection.diagnostic` and no items.
Individual fields retain `fields_complete` and named per-field diagnostics.
`artifact_read` omits a missing alias instead of creating a value; validate the
required aliases before computing results.

Keep the request once with the artifact ID, `source_entry_id`, `observed_at`,
process status, capture state, producer status, and coverage. Artifact counts
only describe the saved array. They do not prove complete source capture.
`document.missing_metadata` names metadata absent at the selected pointers;
absence is unknown, not success or failure. Kubernetes objects do not use
`/status` as default producer metadata. Set an explicit pointer only when its
meaning is verified. Metadata-limit errors report each selected pointer and its
encoded character and byte sizes; the 8192-character limit is unchanged.

## Retain a raw matrix below 1 MiB

Prefer JSON projection of the observed series path with only the identity labels
and sample arrays needed for the question. Check every `offset` page as above.
Keep a source record for the query, requested window, returned timestamps,
coverage, and provenance. Validate numeric sample strings before conversion;
count non-finite samples separately. Do not substitute `document.rows.sample`
for the full matrix. If projected data exceed the native store limits, retain
smaller facts and the artifact reference instead of claiming complete retention.

If a transform needs exact raw text, use the bytes route with `encoding: "utf8"`.
Follow `page.next_start_byte`, require contiguous offsets and unchanged provenance,
and require final `has_more: false` with `end_byte === total_bytes`. Apply the
1-MiB analysis limit before accumulation. Parse only complete saved JSON with
`JSON.parse`; never parse an envelope preview or run the text as code.

## Rank durations from one saved range read

If the producer summary already has exact per-series duration and complete
coverage, sort those compact rows and print only the top N and coverage limits.
Otherwise read the saved range matrix once through the JSON page loop. Retain
identity labels and sample times/values before printing. Define the duration rule
from the observed evaluation grid, validate sample spacing, and count missing or
non-finite samples. Positive sample count is not an event count. A final sample
does not by itself establish a full trailing interval.

Compute duration per identity, sort by duration, and print only N identities,
duration units, the window, and completeness. Keep the selected rows or compact
per-identity facts within the native store budget. Answer later questions from
those retained facts; do not decode again or issue another range query only to
change N. If rows or required timestamps cannot be retained, report that limit.
