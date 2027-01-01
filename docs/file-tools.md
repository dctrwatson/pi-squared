# File tools

Use `read` to select text or bytes. Use the same `edits` array for one file or many. Use `files` for workspace writes. No changes to core Pi are necessary.

## Read

`read` accepts relative or absolute paths. Only `path` is required. The default page starts at line 1 and includes up to 200 lines. Use `start_line` and `max_lines` for a different page. Use `ranges` for separate sections or `tail_lines` for the end of a file. Do not combine these selectors or use them in byte mode.

The line numbers and footer are not part of the source. Set `show_line_numbers: false` to omit the numbers. Each call has one source budget (`max_bytes`, default 16384, maximum 40960) and a limit of 2000 lines. The tool checks the file snapshot before it returns text.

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

### Separate line ranges

```js
const page = await tools.read({
  path: "src/config.ts",
  ranges: [{ start_line: 2, end_line: 6 }, { start_line: 85, end_line: 90 }],
  structured: true,
});
if (!page.ok) return page;
return { sections: page.ranges, remaining: page.next_ranges };
```

Use 1–32 disjoint ranges in ascending order. Both ends are inclusive. The tool scans the file once. It counts only selected lines against the source budget. It stops at EOF or at the last requested line. A range past EOF returns no text.

The structured result has `ok`, `path`, `ranges`, and `next_ranges`. Each returned range has `start_line`, `end_line`, and the exact `text`. If a limit stops the read, use `next_ranges` as the next `ranges` input. An empty array means the selection is complete, not necessarily that the file ended. The direct view shows the first pending line as `next_start_line`. Without line numbers, each block has a range header.

### Last lines

```js
const tail = await tools.read({ path: "run.log", tail_lines: 100, structured: true });
if (!tail.ok) return tail;
return { text: tail.text, truncated: tail.truncated };
```

`tail_lines` accepts 1–2000. The tool reads a bounded window at EOF. It does not scan the prefix to count lines. The gutter counts back from `-1` for the last line. Do not use these numbers for `edit`. A final LF terminates a line. It does not add an empty line.

The structured result has `ok`, `path`, `start_byte`, `line_count`, `text`, and `truncated`. `start_byte` is the absolute offset of the returned text. If a limit applies, the tool keeps the last whole lines and sets `truncated: true`. A short file alone does not cause truncation. If the last line cannot fit, `LINE_TOO_LONG` gives a byte offset for recovery near EOF, not necessarily the start of that line.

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

## Edit one or more workspace files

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

- Use paths relative to the [session working directory](working-directory.md). From the source directory of an active workspace with PM, use `../pm/<file>` for files in its PM repository. In an adopted worktree, this prefix is a batch alias only. Use the `Active workspace PM` path for reads, Git, and single-file calls. One batch can include both source and PM files. The workspace can link `../pm` to an external PM worktree. If the PM link points to a different directory, reload the session before trying again.
- Apart from the `../pm/` prefix and the workspace's PM link, absolute paths, `..` components, symbolic links, and control characters are not permitted. Targets must be regular UTF-8 text files. A path can have up to 512 UTF-8 bytes. On macOS, the tool also rejects missing paths that could name the same file on a case-insensitive volume.
- A batch can have up to 32 entries. Each original and resulting file can have up to 1 MiB of UTF-8 text. A batch cannot target one existing file by two hard-linked paths.
- The tool validates the full batch and computes the final text before it writes targets or creates parent directories. A validation failure changes no targets.
- Each file is published atomically. If `overwrite` is false, a file that appears before publication is not overwritten. The tool checks that existing files still match their snapshots before replacement.
- On a commit failure, the tool stops. `committed` lists the paths that it published before it stopped, or `[]` if it published none. It does not roll back earlier files or remove parent directories that it created. Check this list before you retry.

These are tool rules for trusted local use, not a sandbox. Other tools and processes can access files outside the selected directory. Do not change a target or its path from another process during a batch.

## Existing single-file calls

Existing callers can still use `write({ path, content })` or `edit({ path, edits: [{ oldText, newText }] })`. These calls use core Pi, including its absolute path support, matching rules, and text results. A core write can overwrite an existing file. In an active workspace with PM, a single-file call rejects `../pm/` if the working directory is not the source root or the sibling does not resolve to the active PM repository. Use the absolute `Active workspace PM` path instead. For a one-file batch, use `files` or `edits` without a top-level `path`. Do not mix input forms.

## Codemode results and errors

Check `ok` before you use `text`, `ranges`, or `files`. Structured line reads and workspace batches return `ok: true` on success. On failure they return `ok: false`, `code`, and `message`. They include `path` when available. A read error can include `line` and `byte_offset`. A batch error can include a zero-based input `index`.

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
