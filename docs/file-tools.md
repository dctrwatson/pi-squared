# File tools

`agent-tools` keeps the existing `read`, `write`, and `edit` APIs. It adds structured line pages to `read` and workspace batch forms to `write` and `edit`. No changes to core Pi are necessary.

## Read

`read` accepts relative or absolute paths. Use `start_line` and `max_lines` to select a line page. Keep the default line numbers when you need coordinates for `edit`. Set `show_line_numbers: false` for broad reads without the gutter. The line footer is not part of the source.

In Codemode, pass `structured: true` in line mode to get this result on success:

```ts
type ReadLinePage = {
  ok: true;
  path: string; // Canonical file path
  start_line: number;
  line_count: number;
  text: string;
  next_line: number | null;
};
```

`text` has no gutter or footer. It keeps the original whitespace and line endings, including a missing final newline. Use `next_line` as the next `start_line`. A null value means there are no more lines. An empty page keeps the requested `start_line` and has `line_count: 0`.

The direct model view keeps its display format. The tool can return fewer lines to fit the 48-KiB limit for either this view or the JSON-encoded page. It does not cut a line. If the first requested line cannot fit, a structured read returns `ok: false`, `code: "LINE_TOO_LONG"`, and `byte_offset`. Use that offset as `start_byte` for a byte read. Use byte mode for long lines, binary files, or saved logs. Byte results and default line results are unchanged.

## Existing single-file mutations

- `write({ path, content })` uses core Pi. It creates parents and can overwrite an existing file.
- `edit({ path, edits: [{ oldText, newText }] })` uses core Pi. The entire call targets one file. `oldText` must be unique under Pi's matching rules.

The existing forms keep their path handling and result formats. Workspace batch rules do not apply to them. The overrides follow Pi's active tool selection. Use one input form per call.

## Workspace batch write

```ts
type WriteInput = {
  files: Array<{ path: string; content: string; overwrite?: boolean }>;
};

type WriteResult = {
  ok: true;
  files: Array<{ path: string; action: "created" | "replaced" }>;
};
```

A single item is also a batch. Omit the top-level `path` and `content`. `content` is the complete file text. It can be empty. The tool creates missing parent directories after batch validation. An existing file requires `overwrite: true`. The tool rejects duplicate targets instead of using the last entry.

## Workspace batch edit

```ts
type EditInput = {
  edits: Array<{
    path: string;
    old_text: string;
    new_text: string;
    match_at?: { line: number; column?: number };
  }>;
};

type EditResult = {
  ok: true;
  files: Array<{ path: string; diff: string; truncated: boolean }>;
};
```

Omit the top-level `path`. Each entry targets a file. `old_text` must be nonempty and match exactly, including whitespace and line endings. An empty `new_text` deletes the match, not the file. To insert text, use an existing anchor that is also part of `new_text`.

| Selector | Required match |
| --- | --- |
| No `match_at` | One occurrence in the file. |
| `match_at.line` | One occurrence that starts on that line. It can continue onto later lines. |
| `match_at.line` and `column` | A match that starts at that coordinate. |

Lines and columns start at 1. LF ends a line. CRLF stays intact. A column counts Unicode code points; a tab counts as one. The tool does not use fuzzy matching or try a different location.

All matches use the original text. Inserting lines in one replacement does not change the coordinates of other entries. Overlapping replacements fail validation. If an edit needs text that another edit inserts, combine them or make a second call.

The tool skips unchanged files. For each changed file, it returns a unified diff from Pi. It limits diffs to 8 KiB and 200 lines per file and 16 KiB per call. A shortened or omitted diff has `truncated: true`. Use `read` or `git diff` to see more. You do not submit patches to this tool.

In the terminal, the collapsed result shows up to five changed files. For complete diffs, it shows counts of added and removed lines. It marks shortened or omitted diffs. Expand the result to see all changed paths and the available diffs in color.

### Select a repeated match

When the same text occurs more than once, the batch returns `ambiguous_match`, `match_count`, and up to five candidates. Each candidate has a `match_at` value and a short source excerpt in `nearby` (`start_line` and `text`). Choose the intended occurrence and supply its coordinate:

```json
{
  "edits": [
    {
      "path": "src/config.ts",
      "old_text": "enabled: false",
      "new_text": "enabled: true",
      "match_at": { "line": 32, "column": 3 }
    }
  ]
}
```

## Batch paths and commit rules

- Use paths relative to the [session working directory](working-directory.md). From the source directory of an active managed workspace, use `../pm/<file>` for files in its PM repository. One batch can include both source and PM files. The workspace can link `../pm` to an external PM worktree. If the PM link points to a different directory, reload the session before trying again.
- Apart from the `../pm/` prefix and the workspace's PM link, absolute paths, `..` components, symbolic links, and control characters are not permitted. Targets must be regular UTF-8 text files. A path can have up to 512 UTF-8 bytes. On macOS, the tool also rejects missing paths that could name the same file on a case-insensitive volume.
- A batch can have up to 32 entries. Each original and resulting file can have up to 1 MiB of UTF-8 text. A batch cannot target one existing file by two hard-linked paths.
- The tool validates the full batch and computes the final text before it writes targets or creates parent directories. A validation failure changes no targets.
- Each file is published atomically. If `overwrite` is false, a file that appears before publication is not overwritten. The tool checks that existing files still match their snapshots before replacement.
- On a commit failure, the tool stops. `committed` lists the paths that it published before it stopped, or `[]` if it published none. It does not roll back earlier files or remove parent directories that it created. Check this list before you retry.

These are tool rules for trusted local use, not a sandbox. Other tools and processes can access files outside the selected directory. Do not change a target or its path from another process during a batch.

## Codemode results and errors

Check `ok` before you use `text` or `files`. Structured line reads and workspace batches return `ok: true` on success. On failure they return `ok: false`, `code`, and `message`. They include `path` when available. A read error can include `line` and `byte_offset`. A batch error can include a zero-based input `index`.

Pi records these failures as failed calls, but the script receives the error object. Pi can still reject malformed or blocked calls before execution. Default line reads and single-file mutations keep their text interface. Byte reads keep `{ content, page }` on success.

Workspace batch error codes include:

- `not_found`, `already_exists`, `invalid_path`, `invalid_encoding`, or `duplicate_target` for file validation failures.
- `no_match`, `ambiguous_match`, or `overlapping_edits` for match failures.
- `limit_exceeded` for limits, such as file size or batch length.
- `file_changed` if a snapshot is no longer valid, `io_error` for an I/O failure, and `cancelled` for an interrupted batch.

The `committed` field applies to failures during the commit phase, not argument validation.

### Pass source text from `read` to `edit`

Use the same relative `path` in both calls. Do not pass the canonical `page.path` to a workspace batch. Keep source text in the script. Return only the changed paths if you do not need to review the diff.

```js
const path = "src/config.ts";
const page = await tools.read({ path, structured: true, start_line: 32, max_lines: 1 });
if (!page.ok) return page;
const new_text = page.text.replace("enabled: false", "enabled: true");
if (new_text === page.text) return { ok: true, changed: [] };
const result = await tools.edit({
  edits: [{ path, old_text: page.text, new_text, match_at: { line: page.start_line } }],
});
if (!result.ok) return result;
return { ok: true, changed: result.files.map(({ path }) => path) };
```
