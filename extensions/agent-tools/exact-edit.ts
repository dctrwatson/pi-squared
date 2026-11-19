import { Buffer } from "node:buffer";
import { type FileEntry, FileMutationError, MAX_FILE_BATCH_ENTRIES, MAX_FILE_BYTES } from "./file-mutations.ts";

export interface ExactEditEntry extends FileEntry {
  old_text: string;
  new_text: string;
  match_at?: { line: number; column?: number };
}

type MatchAt = NonNullable<ExactEditEntry["match_at"]>;

interface Replacement {
  start: number;
  end: number;
  text: string;
}

const MAX_CANDIDATES = 5;
const MAX_NEARBY_CODE_UNITS = 256;

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function validSelector(value: unknown): value is MatchAt {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    "line" in value &&
    positiveInteger(value.line) &&
    (!("column" in value) || value.column === undefined || positiveInteger(value.column))
  );
}

function getLineStarts(source: string): number[] {
  const starts: number[] = [];
  // LF belongs to the line it ends. Do not add a line at EOF.
  for (let start = 0; start < source.length; ) {
    starts.push(start);
    const lf = source.indexOf("\n", start);
    if (lf === -1) break;
    start = lf + 1;
  }
  return starts;
}

function codePointWidth(source: string, offset: number): number {
  return (source.codePointAt(offset) ?? 0) > 0xffff ? 2 : 1;
}

function offsetAtColumn(source: string, start: number, end: number, column: number): number {
  let offset = start;
  for (let number = 1; number < column && offset < end; number += 1) {
    offset += codePointWidth(source, offset);
  }
  return offset;
}

function lineIndexAtOffset(lineStarts: readonly number[], offset: number): number {
  let low = 0;
  let high = lineStarts.length;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    // The bounds keep middle inside lineStarts.
    if (lineStarts[middle]! <= offset) low = middle;
    else high = middle;
  }
  return low;
}

function candidateAt(source: string, lineStarts: readonly number[], offset: number) {
  const lineIndex = lineIndexAtOffset(lineStarts, offset);
  let column = 1;
  for (let i = lineStarts[lineIndex] ?? 0; i < offset; i += codePointWidth(source, i)) column += 1;

  let start = lineStarts[lineIndex - 1] ?? 0;
  let end = lineStarts[lineIndex + 2] ?? source.length;
  if (end - start > MAX_NEARBY_CODE_UNITS) {
    // Retain text at the match even when its line is too long to show in full.
    start = Math.max(start, Math.min(offset - 96, end - MAX_NEARBY_CODE_UNITS));
    end = start + MAX_NEARBY_CODE_UNITS;
    if ((source.codePointAt(start - 1) ?? 0) > 0xffff) start += 1;
    if ((source.codePointAt(end - 1) ?? 0) > 0xffff) end -= 1;
  }
  return {
    match_at: { line: lineIndex + 1, column },
    nearby: { start_line: lineIndexAtOffset(lineStarts, start) + 1, text: source.slice(start, end) },
  };
}

function findMatches(source: string, anchor: string, start: number, end: number) {
  const offsets: number[] = [];
  let count = 0;
  // A line selector limits the start of the match, not its end.
  const lastStart = Math.min(end - 1, source.length - anchor.length);
  if (lastStart < start || !anchor.isWellFormed()) return { offsets, count };

  // Use a prefix table to count overlapping matches in linear time, even for repeated text.
  const prefix = new Uint32Array(anchor.length);
  for (let i = 1, length = 0; i < anchor.length; i += 1) {
    while (length > 0 && anchor[i] !== anchor[length]) length = prefix[length - 1] ?? 0;
    if (anchor[i] === anchor[length]) length += 1;
    prefix[i] = length;
  }

  const scanEnd = lastStart + anchor.length;
  for (let i = start, length = 0; i < scanEnd; i += 1) {
    while (length > 0 && source[i] !== anchor[length]) length = prefix[length - 1] ?? 0;
    if (source[i] === anchor[length]) length += 1;
    if (length === anchor.length) {
      count += 1;
      if (offsets.length < MAX_CANDIDATES) offsets.push(i - length + 1);
      length = prefix[length - 1] ?? 0;
    }
  }
  return { offsets, count };
}

/** Match every edit against the original text before constructing the result. */
export function applyExactEdits(original: string, entries: readonly ExactEditEntry[]): string {
  if (entries.length > MAX_FILE_BATCH_ENTRIES) {
    throw new FileMutationError("limit_exceeded", `Use at most ${MAX_FILE_BATCH_ENTRIES} file entries.`);
  }
  let resultBytes = original.length > MAX_FILE_BYTES ? original.length : Buffer.byteLength(original);
  if (resultBytes > MAX_FILE_BYTES) {
    throw new FileMutationError("limit_exceeded", `The file exceeds ${MAX_FILE_BYTES} bytes.`, entries[0]);
  }

  let insertedBytes = 0;
  let overflowEntry: ExactEditEntry | undefined;
  let lineStarts: number[] | undefined;
  const replacements: Replacement[] = [];
  for (const entry of entries) {
    const { old_text: anchor, new_text: text, match_at: selector } = entry;
    if (anchor.length === 0) throw new FileMutationError("invalid_input", "old_text must not be empty.", entry);
    if (selector !== undefined && !validSelector(selector)) {
      throw new FileMutationError(
        "invalid_input",
        "Use positive integers for match_at.line and match_at.column.",
        entry,
      );
    }

    // Every replacement stays in the result. Use the code-unit count to reject large payloads without scanning them.
    const remaining = MAX_FILE_BYTES - insertedBytes;
    const textBytes = text.length > remaining ? text.length : Buffer.byteLength(text);
    if (textBytes > remaining) {
      throw new FileMutationError(
        "limit_exceeded",
        `Replacement text exceeds ${MAX_FILE_BYTES} bytes per file.`,
        entry,
      );
    }
    if (!text.isWellFormed()) {
      throw new FileMutationError("invalid_encoding", "new_text is not valid Unicode.", entry);
    }
    insertedBytes += textBytes;

    let start = 0;
    let end = original.length;
    if (selector !== undefined) {
      lineStarts ??= getLineStarts(original);
      start = lineStarts[selector.line - 1] ?? original.length;
      end = lineStarts[selector.line] ?? original.length;
    }

    let match: number | undefined;
    if (selector?.column !== undefined) {
      const offset = offsetAtColumn(original, start, end, selector.column);
      if (
        offset < end &&
        anchor.length <= original.length - offset &&
        anchor.isWellFormed() &&
        original.startsWith(anchor, offset)
      ) {
        match = offset;
      }
    } else {
      const { offsets, count } = findMatches(original, anchor, start, end);
      if (count > 1) {
        const starts = lineStarts ?? getLineStarts(original);
        throw new FileMutationError("ambiguous_match", "old_text matches more than once. Set match_at.", entry, {
          match_count: count,
          candidates: offsets.map((offset) => candidateAt(original, starts, offset)),
        });
      }
      match = offsets[0];
    }
    if (match === undefined) {
      throw new FileMutationError("no_match", "old_text has no exact match in the selected range.", entry, {
        match_count: 0,
      });
    }

    const matchEnd = match + anchor.length;
    if (replacements.some((range) => match < range.end && range.start < matchEnd)) {
      throw new FileMutationError("overlapping_edits", "The matched range overlaps another edit.", entry);
    }
    replacements.push({ start: match, end: matchEnd, text });
    resultBytes += textBytes - Buffer.byteLength(anchor);
    // A later edit can reduce the final size. Keep the entry that starts the current overflow.
    overflowEntry = resultBytes > MAX_FILE_BYTES ? (overflowEntry ?? entry) : undefined;
  }

  if (overflowEntry !== undefined) {
    throw new FileMutationError("limit_exceeded", `The result exceeds ${MAX_FILE_BYTES} bytes.`, overflowEntry);
  }

  replacements.sort((a, b) => a.start - b.start);
  const parts: string[] = [];
  let position = 0;
  for (const { start, end, text } of replacements) {
    parts.push(original.slice(position, start), text);
    position = end;
  }
  parts.push(original.slice(position));
  return parts.join("");
}
