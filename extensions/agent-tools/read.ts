import { isUtf8 } from "node:buffer";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { resolveWorkingPath } from "../shared/working-directory.ts";
import { omitNullOptionalFields, prepareInputArguments } from "./optional-input.ts";
import type { ToolFailureDetails, ToolSuccessDetails } from "./tool-result.ts";

const SCAN_BLOCK_BYTES = 65_536;
const MAX_RESULT_BYTES = 48 * 1024;
const MAX_LINE_COUNT = 2_000;
const MAX_RANGES = 32;
const MAX_LINE_NUMBER = 2_147_483_647;
const MAX_LINE_PAGE_BYTES = 40_960;
const MAX_UTF8_PAGE_BYTES = 40_960;
const MAX_BASE64_PAGE_BYTES = 30_720;
const READ_OPTIONAL_FIELDS = [
  "mode",
  "start_line",
  "max_lines",
  "ranges",
  "tail_lines",
  "show_line_numbers",
  "structured",
  "max_bytes",
  "start_byte",
  "encoding",
];
const READ_FIELDS = new Set(["path", ...READ_OPTIONAL_FIELDS]);

const lineNumber = Type.Integer({ minimum: 1, maximum: MAX_LINE_NUMBER });
const lineRange = Type.Object({ start_line: lineNumber, end_line: lineNumber }, { additionalProperties: false });
const readParameters = Type.Object(
  {
    path: Type.String(),
    mode: Type.Optional(Type.Union([Type.Literal("lines"), Type.Literal("bytes")], { description: "Default: lines" })),
    start_line: Type.Optional(lineNumber),
    max_lines: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_LINE_COUNT, description: "Default: 200" })),
    ranges: Type.Optional(
      Type.Array(lineRange, { minItems: 1, maxItems: MAX_RANGES, description: "Ascending, disjoint, inclusive" }),
    ),
    tail_lines: Type.Optional(
      Type.Integer({ minimum: 1, maximum: MAX_LINE_COUNT, description: "Last N lines; numbering ends at -1" }),
    ),
    show_line_numbers: Type.Optional(Type.Boolean({ description: "Line mode default: true" })),
    structured: Type.Optional(Type.Boolean()),
    max_bytes: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: MAX_UTF8_PAGE_BYTES,
        description: "Default: 16384. Base64 limit: 30720.",
      }),
    ),
    start_byte: Type.Optional(
      Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "Default: 0" }),
    ),
    encoding: Type.Optional(
      Type.Union([Type.Literal("utf8"), Type.Literal("base64")], { description: "Byte mode default: utf8" }),
    ),
  },
  { additionalProperties: false },
);

const linePageSchema = Type.Object({
  ok: Type.Literal(true),
  path: Type.String(),
  start_line: Type.Integer(),
  line_count: Type.Integer(),
  text: Type.String(),
  next_line: Type.Union([Type.Integer(), Type.Null()]),
});
const rangePageSchema = Type.Object({
  ok: Type.Literal(true),
  path: Type.String(),
  ranges: Type.Array(Type.Object({ ...lineRange.properties, text: Type.String() })),
  next_ranges: Type.Array(lineRange),
});
const tailPageSchema = Type.Object({
  ok: Type.Literal(true),
  path: Type.String(),
  start_byte: Type.Integer(),
  line_count: Type.Integer(),
  text: Type.String(),
  truncated: Type.Boolean(),
});
const lineErrorSchema = Type.Object({
  ok: Type.Literal(false),
  code: Type.String(),
  message: Type.String(),
  path: Type.Optional(Type.String()),
  line: Type.Optional(Type.Integer()),
  byte_offset: Type.Optional(Type.Integer()),
});

export type AgentReadInput = Static<typeof readParameters>;
type LinePage = Static<typeof linePageSchema>;
type LineRange = Static<typeof lineRange>;
type RangePage = Static<typeof rangePageSchema>;
type TailPage = Static<typeof tailPageSchema>;
type LinePageLimit = "none" | "lines" | "bytes" | "formatted_bytes" | "structured_bytes";
export type ByteEncoding = "utf8" | "base64";

interface LineInput {
  path: string;
  mode: "lines";
  startLine: number;
  maxLines: number;
  ranges?: LineRange[];
  tailLines?: number;
  showLineNumbers: boolean;
  structured: boolean;
  maxBytes: number;
}

interface ByteInput {
  path: string;
  mode: "bytes";
  maxBytes: number;
  startByte: number;
  encoding: ByteEncoding;
}

type NormalizedReadInput = LineInput | ByteInput;

export type ReadErrorCode =
  | "INVALID_INPUT"
  | "NOT_FOUND"
  | "NOT_READABLE"
  | "UNSUPPORTED_FILE_TYPE"
  | "RESOURCE_LIMIT"
  | "FILE_CHANGED"
  | "INVALID_ENCODING"
  | "INVALID_BYTE_BOUNDARY"
  | "BYTE_PAGE_TOO_SMALL"
  | "LINE_TOO_LONG"
  | "CANCELLED"
  | "INTERNAL_ERROR";

export interface ReadFile {
  path: string;
  total_bytes: number;
}

interface LineMetrics {
  limited_by: LinePageLimit;
  show_line_numbers: boolean;
  source_bytes: number;
  formatted_bytes: number;
}

interface ForwardPage {
  mode: "lines";
  start_line: number | null;
  end_line: number | null;
  has_more: boolean;
  next_start_line: number | null;
}

type Selection =
  | { mode: "ranges"; ranges: LineRange[]; next_ranges: LineRange[] }
  | { mode: "tail"; start_byte: number; line_count: number; truncated: boolean };

interface LineResult extends LineMetrics {
  ok: true;
  file: ReadFile & { total_lines: number | null };
  content: string;
}

export interface ReadLinesResult extends LineResult, ForwardPage {
  linePage?: LinePage;
}

type SelectionResult = LineResult & Selection & { linePage?: RangePage | TailPage };

export interface ReadBytesResult {
  ok: true;
  mode: "bytes";
  file: ReadFile;
  encoding: ByteEncoding;
  content: string;
  start_byte: number;
  end_byte: number;
  has_more: boolean;
  next_start_byte: number | null;
}

export interface ReadFailure {
  ok: false;
  error: {
    code: ReadErrorCode;
    message: string;
    path?: string;
    line?: number;
    byte_offset?: number;
  };
}

export type ReadResult = ReadLinesResult | SelectionResult | ReadBytesResult | ReadFailure;

export type ReadToolDetails =
  | (ToolSuccessDetails<"read"> & LineResult["file"] & LineMetrics & (ForwardPage | Selection))
  | (ToolSuccessDetails<"read"> & {
      mode: "bytes";
      path: string;
      total_bytes: number;
      encoding: ByteEncoding;
      start_byte: number;
      end_byte: number;
      next_start_byte: number | null;
      has_more: boolean;
    })
  | (ToolFailureDetails<"read", ReadErrorCode> & {
      error: ReadFailure["error"];
    });

export class ReadToolError extends Error {
  readonly code: ReadErrorCode;
  readonly path: string | undefined;
  readonly line: number | undefined;
  readonly byteOffset: number | undefined;

  constructor(code: ReadErrorCode, message: string, path?: string, line?: number, byteOffset?: number) {
    super(message);
    this.code = code;
    this.path = path;
    this.line = line;
    this.byteOffset = byteOffset;
  }
}

export interface PositionedReader {
  read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
}

export interface ReadHandleStat {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  isFile(): boolean;
}

export interface ReadFileHandle extends PositionedReader {
  stat(options: { bigint: true }): Promise<ReadHandleStat>;
  close(): Promise<void>;
}

export interface AgentReadToolOptions {
  openFile?: (path: string, flags: number) => Promise<ReadFileHandle>;
}

type FileSnapshot = Pick<ReadHandleStat, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs">;

interface PagedFile {
  path: string;
  handle: ReadFileHandle;
  totalBytes: number;
  snapshot: FileSnapshot;
}

interface LineSpan {
  start: number;
  end: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function prepareReadArguments(rawInput: unknown): AgentReadInput {
  return prepareInputArguments(rawInput, READ_OPTIONAL_FIELDS, normalizeInput);
}

function fail(code: ReadErrorCode, message: string, path?: string, line?: number, byteOffset?: number): ReadFailure {
  return {
    ok: false,
    error: {
      code,
      message,
      ...(path === undefined ? {} : { path }),
      ...(line === undefined ? {} : { line }),
      ...(byteOffset === undefined ? {} : { byte_offset: byteOffset }),
    },
  };
}

function validateInteger(value: unknown, name: string, minimum: number, maximum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new ReadToolError("INVALID_INPUT", `${name} must be an integer from ${minimum} through ${maximum}`);
  }
  return value;
}

function normalizeInput(rawInput: unknown): NormalizedReadInput {
  rawInput = omitNullOptionalFields(rawInput, READ_OPTIONAL_FIELDS);
  if (!isRecord(rawInput)) {
    throw new ReadToolError("INVALID_INPUT", "Input must be an object");
  }
  const unknownKey = Object.keys(rawInput).find((key) => !READ_FIELDS.has(key));
  if (unknownKey !== undefined) {
    throw new ReadToolError("INVALID_INPUT", `Unknown input field: ${unknownKey}`);
  }

  if (typeof rawInput.path !== "string" || rawInput.path.length === 0 || rawInput.path.includes("\0")) {
    throw new ReadToolError("INVALID_INPUT", "path must be a nonempty string without NUL");
  }

  const path = rawInput.path;
  if (path === "@") {
    throw new ReadToolError("INVALID_INPUT", "path must not be only @");
  }

  const mode = rawInput.mode === undefined ? "lines" : rawInput.mode;
  if (mode !== "lines" && mode !== "bytes") {
    throw new ReadToolError("INVALID_INPUT", "mode must be lines or bytes");
  }
  if (rawInput.structured !== undefined && typeof rawInput.structured !== "boolean") {
    throw new ReadToolError("INVALID_INPUT", "structured must be a boolean");
  }

  if (mode === "lines") {
    if (
      (rawInput.start_byte !== undefined && rawInput.start_byte !== 0) ||
      (rawInput.encoding !== undefined && rawInput.encoding !== "utf8")
    ) {
      throw new ReadToolError("INVALID_INPUT", "start_byte and encoding are valid only in byte mode");
    }

    if (rawInput.show_line_numbers !== undefined && typeof rawInput.show_line_numbers !== "boolean") {
      throw new ReadToolError("INVALID_INPUT", "show_line_numbers must be a boolean");
    }

    const ranges = rawInput.ranges;
    const tail = rawInput.tail_lines;
    if (
      (ranges !== undefined || tail !== undefined) &&
      (rawInput.start_line !== undefined ||
        rawInput.max_lines !== undefined ||
        (ranges !== undefined && tail !== undefined))
    ) {
      throw new ReadToolError("INVALID_INPUT", "Use start_line/max_lines, ranges, or tail_lines separately");
    }
    if (ranges !== undefined) {
      if (!Check(readParameters.properties.ranges, ranges)) {
        throw new ReadToolError("INVALID_INPUT", `Use 1 through ${MAX_RANGES} ranges with start_line and end_line`);
      }
      let previousEnd = 0;
      for (const { start_line, end_line } of ranges) {
        if (start_line <= previousEnd || end_line < start_line) {
          throw new ReadToolError("INVALID_INPUT", "Line ranges must be ascending and disjoint");
        }
        previousEnd = end_line;
      }
    }
    return {
      path,
      mode,
      startLine:
        rawInput.start_line === undefined ? 1 : validateInteger(rawInput.start_line, "start_line", 1, MAX_LINE_NUMBER),
      maxLines: ranges ? MAX_LINE_COUNT : validateInteger(rawInput.max_lines ?? 200, "max_lines", 1, MAX_LINE_COUNT),
      ranges: ranges?.map((range) => ({ ...range })),
      tailLines: tail === undefined ? undefined : validateInteger(tail, "tail_lines", 1, MAX_LINE_COUNT),
      showLineNumbers: rawInput.show_line_numbers ?? true,
      structured: rawInput.structured ?? false,
      maxBytes:
        rawInput.max_bytes === undefined
          ? 16_384
          : validateInteger(rawInput.max_bytes, "max_bytes", 1, MAX_LINE_PAGE_BYTES),
    };
  }

  if (
    rawInput.ranges !== undefined ||
    rawInput.tail_lines !== undefined ||
    (rawInput.start_line !== undefined && rawInput.start_line !== 1) ||
    (rawInput.max_lines !== undefined && rawInput.max_lines !== 200) ||
    (rawInput.show_line_numbers !== undefined &&
      rawInput.show_line_numbers !== true &&
      rawInput.show_line_numbers !== false)
  ) {
    throw new ReadToolError("INVALID_INPUT", "Line selectors and show_line_numbers are valid only in line mode");
  }

  if (rawInput.structured === true) {
    throw new ReadToolError("INVALID_INPUT", "structured is valid only in line mode");
  }
  const encoding = rawInput.encoding === undefined ? "utf8" : rawInput.encoding;
  if (encoding !== "utf8" && encoding !== "base64") {
    throw new ReadToolError("INVALID_INPUT", "encoding must be utf8 or base64");
  }

  return {
    path,
    mode,
    startByte:
      rawInput.start_byte === undefined
        ? 0
        : validateInteger(rawInput.start_byte, "start_byte", 0, Number.MAX_SAFE_INTEGER),
    maxBytes:
      rawInput.max_bytes === undefined
        ? 16_384
        : validateInteger(
            rawInput.max_bytes,
            "max_bytes",
            1,
            encoding === "base64" ? MAX_BASE64_PAGE_BYTES : MAX_UTF8_PAGE_BYTES,
          ),
    encoding,
  };
}

function mapFilesystemError(error: unknown, path: string, operation: string): ReadToolError {
  if (error instanceof ReadToolError) return error;
  if (error instanceof Error && "code" in error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return new ReadToolError("NOT_FOUND", `Cannot ${operation}: file was not found`, path);
    }
    if (code === "EACCES" || code === "EPERM") {
      return new ReadToolError("NOT_READABLE", `Cannot ${operation}: permission was denied`, path);
    }
    if (code === "EISDIR") {
      return new ReadToolError("UNSUPPORTED_FILE_TYPE", "The target is not a regular file", path);
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  return new ReadToolError("INTERNAL_ERROR", `Cannot ${operation}: ${message}`, path);
}

const decoderOptions = { fatal: true, ignoreBOM: true } as const;

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error && ((error as NodeJS.ErrnoException).code === "ABORT_ERR" || error.name === "AbortError")
  );
}

function checkCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new ReadToolError("CANCELLED", "Read was cancelled");
}

async function openPagedFile(
  requestedPath: string,
  signal: AbortSignal | undefined,
  openFile: NonNullable<AgentReadToolOptions["openFile"]>,
): Promise<PagedFile> {
  checkCancelled(signal);
  let canonicalPath: string;
  try {
    canonicalPath = await realpath(requestedPath);
    checkCancelled(signal);
  } catch (error) {
    checkCancelled(signal);
    throw mapFilesystemError(error, requestedPath, "resolve path");
  }

  let handle: ReadFileHandle | undefined;
  let opened = false;
  try {
    const fileInfo = await stat(canonicalPath);
    checkCancelled(signal);
    if (!fileInfo.isFile()) {
      throw new ReadToolError("UNSUPPORTED_FILE_TYPE", "The target is not a regular file", canonicalPath);
    }
    handle = await openFile(canonicalPath, constants.O_RDONLY | constants.O_NONBLOCK);
    checkCancelled(signal);
    const snapshot = await handle.stat({ bigint: true });
    checkCancelled(signal);
    if (!snapshot.isFile()) {
      throw new ReadToolError("UNSUPPORTED_FILE_TYPE", "The target is not a regular file", canonicalPath);
    }
    if (snapshot.size < 0n || snapshot.size > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new ReadToolError("RESOURCE_LIMIT", "The file size is not a safe integer", canonicalPath);
    }
    const { dev, ino, size, mtimeNs, ctimeNs } = snapshot;
    opened = true;
    return { path: canonicalPath, handle, totalBytes: Number(size), snapshot: { dev, ino, size, mtimeNs, ctimeNs } };
  } catch (error) {
    checkCancelled(signal);
    throw mapFilesystemError(error, canonicalPath, "open file");
  } finally {
    if (handle && !opened) await handle.close();
  }
}

async function verifySnapshot(file: PagedFile, signal: AbortSignal | undefined): Promise<void> {
  checkCancelled(signal);
  const current = await file.handle.stat({ bigint: true });
  checkCancelled(signal);
  const keys = ["dev", "ino", "size", "mtimeNs", "ctimeNs"] as const;
  if (!current.isFile() || keys.some((key) => current[key] !== file.snapshot[key])) {
    throw new ReadToolError("FILE_CHANGED", "The file changed during read", file.path);
  }
}

async function readPositioned(
  reader: PositionedReader,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number,
  signal: AbortSignal | undefined,
  path?: string,
): Promise<number> {
  checkCancelled(signal);
  let bytesRead: number;
  try {
    ({ bytesRead } = await reader.read(buffer, offset, length, position));
  } catch (error) {
    checkCancelled(signal);
    throw error;
  }
  checkCancelled(signal);
  if (bytesRead === 0) {
    throw new ReadToolError("FILE_CHANGED", "The file changed during read", path);
  }
  if (!Number.isInteger(bytesRead) || bytesRead < 0 || bytesRead > length) {
    throw new ReadToolError("INTERNAL_ERROR", "The positioned read returned an invalid byte count", path);
  }
  return bytesRead;
}

function decodeUtf8(bytes: Buffer, path?: string): string {
  try {
    return new TextDecoder("utf-8", decoderOptions).decode(bytes);
  } catch {
    throw new ReadToolError("INVALID_ENCODING", "The file is not valid UTF-8", path);
  }
}

interface ScannedLinePage {
  bytes: Buffer;
  spans: LineSpan[];
  startByte: number;
  totalLines: number | null;
  limitedBy: "none" | "lines" | "bytes";
}

async function scanLinePage(
  input: LineInput,
  file: PagedFile,
  signal: AbortSignal | undefined,
): Promise<ScannedLinePage> {
  const scratch = Buffer.allocUnsafe(SCAN_BLOCK_BYTES);
  const source = Buffer.allocUnsafe(input.maxBytes + 1);
  const spans: LineSpan[] = [];
  let position = 0;
  let line = 1;
  let lineStart = 0;
  let rangeIndex = 0;
  let range = input.ranges?.[rangeIndex];
  let startByte = 0;
  let retained = 0;
  let candidateStart = 0;
  let totalLines: number | null = file.totalBytes === 0 ? 0 : null;
  let limitedBy: ScannedLinePage["limitedBy"] = "none";

  scan: while (position < file.totalBytes) {
    const count = await readPositioned(
      file.handle,
      scratch,
      0,
      Math.min(SCAN_BLOCK_BYTES, file.totalBytes - position),
      position,
      signal,
      file.path,
    );
    let cursor = 0;
    while (cursor < count) {
      checkCancelled(signal);
      const found = scratch.indexOf(10, cursor);
      const hasLf = found >= 0 && found < count;
      const end = hasLf ? found + 1 : count;
      const absoluteEnd = position + end;
      const atEof = absoluteEnd === file.totalBytes;
      if (line >= (range?.start_line ?? input.startLine)) {
        if (retained === 0) startByte = lineStart;
        const length = end - cursor;
        const kept = Math.min(length, input.maxBytes + 1 - retained);
        scratch.copy(source, retained, cursor, cursor + kept);
        retained += kept;
        if (retained > input.maxBytes) {
          if (spans.length === 0) {
            throw new ReadToolError(
              "LINE_TOO_LONG",
              "The first requested line exceeds max_bytes",
              file.path,
              line,
              lineStart,
            );
          }
          limitedBy = "bytes";
          break scan;
        }
        if (hasLf || atEof) {
          spans.push({ start: candidateStart, end: retained });
          candidateStart = retained;
        }
      }
      if (atEof) totalLines = line;
      if (range && line === range.end_line && (hasLf || atEof)) {
        range = input.ranges?.[++rangeIndex];
        if (!range) break scan;
      }
      if (spans.length === input.maxLines) {
        limitedBy = atEof ? "none" : "lines";
        break scan;
      }
      if (spans.length > 0 && retained === input.maxBytes && (hasLf || atEof)) {
        limitedBy = atEof ? "none" : "bytes";
        break scan;
      }
      if (hasLf) {
        line += 1;
        lineStart = absoluteEnd;
      }
      cursor = end;
    }
    position += count;
  }
  return { bytes: source.subarray(0, retained), spans, startByte, totalLines, limitedBy };
}

async function scanTail(
  file: PagedFile,
  count: number,
  maxBytes: number,
  signal: AbortSignal | undefined,
): Promise<ScannedLinePage> {
  // One byte before the window can prove a line boundary. Three can locate a UTF-8 lead byte for recovery.
  const startByte = Math.max(0, file.totalBytes - maxBytes - 3);
  const bytes = Buffer.allocUnsafe(file.totalBytes - startByte);
  let offset = 0;
  while (offset < bytes.length) {
    offset += await readPositioned(
      file.handle,
      bytes,
      offset,
      bytes.length - offset,
      startByte + offset,
      signal,
      file.path,
    );
  }

  const spans: LineSpan[] = [];
  let end = bytes.length;
  let limitedBy: ScannedLinePage["limitedBy"] = "none";
  while (end > 0 && spans.length < count) {
    // An LF belongs to the line it ends, not an extra empty line after it.
    const before = bytes[end - 1] === 10 ? end - 2 : end - 1;
    const start = before < 0 ? 0 : bytes.lastIndexOf(10, before) + 1;
    if (bytes.length - start > maxBytes) {
      if (!spans.length) {
        let recovery = start > 0 || startByte === 0 ? start : bytes.length - maxBytes;
        while (recovery > 0 && isContinuationByte(bytes[recovery])) recovery--;
        throw new ReadToolError(
          "LINE_TOO_LONG",
          "The last line exceeds max_bytes; use byte mode for its suffix",
          file.path,
          -1,
          startByte + recovery,
        );
      }
      limitedBy = "bytes";
      break;
    }
    spans.push({ start, end });
    end = start;
  }
  return {
    bytes,
    spans: spans.reverse(),
    startByte,
    totalLines: startByte + end === 0 ? spans.length : null,
    limitedBy,
  };
}

function lineFooter(startLine: number | null, endLine: number | null, hasMore: boolean): string {
  if (startLine === null || endLine === null) {
    return "[lines none; next_start_line=null; eof=true]";
  }
  return `[lines ${startLine}-${endLine}; next_start_line=${hasMore ? endLine + 1 : "null"}; eof=${!hasMore}]`;
}

function contentWithFooter(content: string, footer: string): string {
  if (content.length === 0) return footer;
  return content.endsWith("\n") ? `${content}\n${footer}` : `${content}\n\n${footer}`;
}

function renderNumberedLines(bytes: Buffer, spans: LineSpan[], startLine: number): string {
  const endLine = startLine + spans.length - 1;
  const width = Math.max(String(startLine).length, String(endLine).length);
  return spans
    .map((span, index) => {
      const lineNumber = String(startLine + index).padStart(width, " ");
      const source = bytes.toString("utf8", span.start, span.end);
      return `${lineNumber} │ ${source}`;
    })
    .join("");
}

function renderRanges(
  requested: LineRange[],
  page: ScannedLinePage,
  count: number,
  numbered: boolean,
): { ranges: RangePage["ranges"]; next_ranges: LineRange[]; content: string } {
  const ranges: RangePage["ranges"] = [];
  const next: LineRange[] = [];
  const blocks: string[] = [];
  let index = 0;
  for (const range of requested) {
    const end = Math.min(range.end_line, page.totalLines ?? range.end_line);
    if (range.start_line > end) break;
    const length = Math.min(count - index, end - range.start_line + 1);
    if (length > 0) {
      const spans = page.spans.slice(index, index + length);
      const text = page.bytes.toString("utf8", spans[0]?.start, spans.at(-1)?.end);
      const last = range.start_line + length - 1;
      ranges.push({ start_line: range.start_line, end_line: last, text });
      blocks.push(
        numbered
          ? renderNumberedLines(page.bytes, spans, range.start_line)
          : `[lines ${range.start_line}-${last}]\n${text}`,
      );
      index += length;
    }
    const resume = range.start_line + length;
    if (resume <= end) next.push({ start_line: resume, end_line: end });
  }
  const footer = `[ranges=${ranges.length}; next_start_line=${next[0]?.start_line ?? "null"}; eof=${page.totalLines !== null && next.length === 0}]`;
  return { ranges, next_ranges: next, content: contentWithFooter(blocks.join("\n"), footer) };
}

function renderLinePage(
  input: LineInput,
  page: ScannedLinePage,
  file: LineResult["file"],
  count: number,
  limitedBy: LinePageLimit,
): ReadLinesResult | SelectionResult {
  const selected = input.tailLines ? page.spans.slice(-count) : page.spans.slice(0, count);
  const start = selected[0]?.start ?? 0;
  const end = selected.at(-1)?.end ?? 0;
  const metrics = {
    ok: true as const,
    file,
    limited_by: limitedBy,
    show_line_numbers: input.showLineNumbers,
    source_bytes: end - start,
  };
  const text = page.bytes.toString("utf8", start, end);
  // Count source bytes, not the replacement characters for invalid UTF-8, until the selection is final.
  const displayBytes = (formatted: string) =>
    Buffer.byteLength(formatted) - Buffer.byteLength(text) + metrics.source_bytes;
  if (input.ranges) {
    const { ranges, next_ranges, content } = renderRanges(input.ranges, page, count, input.showLineNumbers);
    return {
      ...metrics,
      mode: "ranges",
      content,
      formatted_bytes: displayBytes(content),
      ranges: ranges.map(({ start_line, end_line }) => ({ start_line, end_line })),
      next_ranges,
      ...(input.structured ? { linePage: { ok: true, path: file.path, ranges, next_ranges } } : {}),
    };
  }
  const startLine = input.tailLines ? -count : input.startLine;
  const content = input.showLineNumbers ? renderNumberedLines(page.bytes, selected, startLine) : text;
  if (input.tailLines) {
    const tail = { start_byte: page.startByte + start, line_count: count, truncated: limitedBy !== "none" };
    const footer = `[tail: lines=${count}; start_byte=${tail.start_byte}; truncated=${tail.truncated}; eof=true]`;
    const formatted = contentWithFooter(content, footer);
    return {
      ...metrics,
      ...tail,
      mode: "tail",
      content: formatted,
      formatted_bytes: displayBytes(formatted),
      ...(input.structured ? { linePage: { ok: true, path: file.path, ...tail, text } } : {}),
    };
  }
  const first = count ? startLine : null;
  const last = count ? startLine + count - 1 : null;
  const hasMore = count > 0 && page.startByte + end < file.total_bytes;
  const next = hasMore ? startLine + count : null;
  const formatted = contentWithFooter(content, lineFooter(first, last, hasMore));
  return {
    ...metrics,
    mode: "lines",
    content: formatted,
    start_line: first,
    end_line: last,
    has_more: hasMore,
    next_start_line: next,
    formatted_bytes: displayBytes(formatted),
    ...(input.structured
      ? { linePage: { ok: true, path: file.path, start_line: startLine, line_count: count, text, next_line: next } }
      : {}),
  };
}

async function buildLineResult(
  input: LineInput,
  pagedFile: PagedFile,
  signal: AbortSignal | undefined,
): Promise<ReadLinesResult | SelectionResult> {
  const page = input.tailLines
    ? await scanTail(pagedFile, input.tailLines, input.maxBytes, signal)
    : await scanLinePage(input, pagedFile, signal);
  const file = { path: pagedFile.path, total_bytes: pagedFile.totalBytes, total_lines: page.totalLines };
  // Size the actual output, including range boundaries and continuation data. Only validate emitted UTF-8.
  let low = 0;
  let high = page.spans.length;
  let count = high;
  let limitedBy: LinePageLimit = page.limitedBy;
  let result: ReadLinesResult | SelectionResult | undefined;
  do {
    const candidate = renderLinePage(input, page, file, count, limitedBy);
    if (candidate.formatted_bytes > MAX_RESULT_BYTES) {
      limitedBy = "formatted_bytes";
      high = count;
    } else if (candidate.linePage && Buffer.byteLength(JSON.stringify(candidate.linePage)) > MAX_RESULT_BYTES) {
      limitedBy = "structured_bytes";
      high = count;
    } else {
      result = candidate;
      low = count;
    }
    count = Math.floor((low + high) / 2);
  } while (high - low > 1);
  if (!result) {
    const first = input.tailLines ? page.spans.at(-1) : page.spans[0];
    if (first) decodeUtf8(page.bytes.subarray(first.start, first.end), file.path);
    throw new ReadToolError(
      "LINE_TOO_LONG",
      input.tailLines
        ? "The last line exceeds the 48-KiB result limit"
        : "The first requested line exceeds the 48-KiB result limit",
      file.path,
      input.tailLines ? -1 : (input.ranges?.[0]?.start_line ?? input.startLine),
      page.startByte + (first?.start ?? 0),
    );
  }
  const start = result.mode === "tail" ? result.start_byte - page.startByte : 0;
  if (!isUtf8(page.bytes.subarray(start, start + result.source_bytes))) {
    throw new ReadToolError("INVALID_ENCODING", "The file is not valid UTF-8", file.path);
  }
  checkCancelled(signal);
  result.limited_by = limitedBy;
  return result;
}

function isContinuationByte(value: number | undefined): boolean {
  return value !== undefined && value >= 0x80 && value <= 0xbf;
}

export interface BytePageOptions {
  totalBytes: number;
  startByte: number;
  maxBytes: number;
  encoding: ByteEncoding;
  path?: string;
  signal?: AbortSignal;
  /** Withhold a valid partial UTF-8 code point at a live prefix end. */
  allowIncompleteUtf8?: boolean;
  /** Return the selected raw bytes with the decoded page. */
  includeBytes?: boolean;
}

export interface BytePage {
  encoding: ByteEncoding;
  content: string;
  start_byte: number;
  end_byte: number;
  has_more: boolean;
  next_start_byte: number | null;
  bytes?: Buffer;
}

function utf8Width(lead: number): number {
  return lead <= 0x7f
    ? 1
    : lead >= 0xc2 && lead <= 0xdf
      ? 2
      : lead >= 0xe0 && lead <= 0xef
        ? 3
        : lead >= 0xf0 && lead <= 0xf4
          ? 4
          : 0;
}

function bytePageRange(options: BytePageOptions): { startByte: number; length: number } {
  validateInteger(options.totalBytes, "totalBytes", 0, Number.MAX_SAFE_INTEGER);
  validateInteger(options.startByte, "startByte", 0, Number.MAX_SAFE_INTEGER);
  if (options.encoding !== "utf8" && options.encoding !== "base64") {
    throw new ReadToolError("INVALID_INPUT", "encoding must be utf8 or base64");
  }
  validateInteger(
    options.maxBytes,
    "maxBytes",
    1,
    options.encoding === "base64" ? MAX_BASE64_PAGE_BYTES : MAX_UTF8_PAGE_BYTES,
  );
  const startByte = Math.min(options.startByte, options.totalBytes);
  const length = Math.min(options.maxBytes + (options.encoding === "utf8" ? 3 : 0), options.totalBytes - startByte);
  return { startByte, length };
}

/** Supply bytes from startByte through maxBytes plus three UTF-8 lookahead bytes, or EOF. */
export function decodeBytePage(bytes: Buffer, options: BytePageOptions): BytePage {
  checkCancelled(options.signal);
  const { startByte, length } = bytePageRange(options);
  if (bytes.length < length) {
    throw new ReadToolError("INVALID_INPUT", "The byte page buffer is shorter than the requested range", options.path);
  }
  const budget = Math.min(options.maxBytes, options.totalBytes - startByte);
  bytes = bytes.subarray(0, length);
  let selected = budget;
  if (options.encoding === "utf8") {
    if (isContinuationByte(bytes[0])) {
      throw new ReadToolError("INVALID_BYTE_BOUNDARY", "start_byte is inside a UTF-8 code point", options.path);
    }
    let withheld = false;
    if (budget > 0) {
      let tail = budget - 1;
      while (tail > 0 && tail >= budget - 3 && isContinuationByte(bytes[tail])) tail -= 1;
      const width = utf8Width(bytes[tail]!);
      if (width > budget - tail) {
        if (options.allowIncompleteUtf8 && startByte + budget === options.totalBytes) {
          try {
            new TextDecoder("utf-8", decoderOptions).decode(bytes.subarray(tail, budget), { stream: true });
          } catch {
            throw new ReadToolError("INVALID_ENCODING", "The file is not valid UTF-8", options.path);
          }
          withheld = true;
        } else {
          decodeUtf8(bytes.subarray(tail, tail + width), options.path);
        }
        selected = tail;
      }
    }
    if (selected === 0 && budget > 0 && !withheld) {
      throw new ReadToolError(
        "BYTE_PAGE_TOO_SMALL",
        "max_bytes cannot contain the next UTF-8 code point",
        options.path,
      );
    }
  }
  const endByte = startByte + selected;
  const hasMore = endByte < options.totalBytes;
  const content =
    options.encoding === "base64"
      ? bytes.subarray(0, selected).toString("base64")
      : decodeUtf8(bytes.subarray(0, selected), options.path);
  checkCancelled(options.signal);
  return {
    encoding: options.encoding,
    content,
    start_byte: startByte,
    end_byte: endByte,
    has_more: hasMore,
    next_start_byte: hasMore ? endByte : null,
    ...(options.includeBytes ? { bytes: bytes.subarray(0, selected) } : {}),
  };
}

/** Read a frozen byte prefix. The caller owns the handle and consistency checks. */
export async function readBytePage(reader: PositionedReader, options: BytePageOptions): Promise<BytePage> {
  checkCancelled(options.signal);
  const { startByte, length } = bytePageRange(options);
  const bytes = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    offset += await readPositioned(
      reader,
      bytes,
      offset,
      length - offset,
      startByte + offset,
      options.signal,
      options.path,
    );
  }
  return decodeBytePage(bytes, options);
}

async function executeRead(
  rawInput: unknown,
  ctx: ExtensionContext,
  signal: AbortSignal | undefined,
  options: AgentReadToolOptions,
): Promise<ReadResult> {
  let input: NormalizedReadInput;
  try {
    input = normalizeInput(rawInput);
  } catch (error) {
    if (error instanceof ReadToolError) {
      return fail(error.code, error.message, error.path, error.line, error.byteOffset);
    }
    return fail("INVALID_INPUT", error instanceof Error ? error.message : String(error));
  }

  let errorPath = resolveWorkingPath(ctx.cwd, input.path);
  try {
    const file = await openPagedFile(errorPath, signal, options.openFile ?? open);
    errorPath = file.path;
    let result: ReadLinesResult | SelectionResult | ReadBytesResult;
    try {
      if (input.mode === "lines") {
        result = await buildLineResult(input, file, signal);
      } else {
        const page = await readBytePage(file.handle, {
          totalBytes: file.totalBytes,
          startByte: input.startByte,
          maxBytes: input.maxBytes,
          encoding: input.encoding,
          path: file.path,
          signal,
        });
        result = { ok: true, mode: "bytes", file: { path: file.path, total_bytes: file.totalBytes }, ...page };
      }
      await verifySnapshot(file, signal);
    } finally {
      await file.handle.close();
    }
    checkCancelled(signal);
    return result;
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) return fail("CANCELLED", "Read was cancelled");
    const mapped = mapFilesystemError(error, errorPath, "read file");
    return fail(mapped.code, mapped.message, mapped.path, mapped.line, mapped.byteOffset);
  }
}

function singleLineReadMessage(message: string): string {
  return message.replace(/[\u0000-\u001f\u007f-\u009f[\]]/g, (character) => {
    if (character === "\n") return "\\n";
    if (character === "\r") return "\\r";
    if (character === "\t") return "\\t";
    if (character === "[") return "\\[";
    if (character === "]") return "\\]";
    const code = character.codePointAt(0) ?? 0;
    return `\\u${code.toString(16).padStart(4, "0")}`;
  });
}

function formatReadResult(result: ReadResult): string {
  if (!result.ok) {
    const suffix =
      result.error.code === "LINE_TOO_LONG"
        ? `; line=${result.error.line}; byte_offset=${result.error.byte_offset}`
        : "";
    return `[read error: ${result.error.code}; ${singleLineReadMessage(result.error.message)}${suffix}]`;
  }

  return result.content;
}

function detailsFor(result: ReadResult): ReadToolDetails {
  if (!result.ok) return { ok: false, tool: "read", error: result.error };
  if (result.mode !== "bytes") {
    const { file, content: _content, linePage: _linePage, ...details } = result;
    return { tool: "read", ...file, ...details };
  }
  return {
    ok: true,
    tool: "read",
    mode: "bytes",
    path: result.file.path,
    total_bytes: result.file.total_bytes,
    encoding: result.encoding,
    start_byte: result.start_byte,
    end_byte: result.end_byte,
    next_start_byte: result.next_start_byte,
    has_more: result.has_more,
  };
}

function boundResult(result: ReadResult, structured: boolean) {
  const text = formatReadResult(result);
  let lineResult: LinePage | RangePage | TailPage | ({ ok: false } & ReadFailure["error"]) | undefined;
  if (result.ok && result.mode !== "bytes") lineResult = result.linePage;
  if (!result.ok && structured) lineResult = { ok: false, ...result.error };
  if (
    Buffer.byteLength(text) <= MAX_RESULT_BYTES &&
    (!lineResult || Buffer.byteLength(JSON.stringify(lineResult)) <= MAX_RESULT_BYTES)
  ) {
    return { result, text, lineResult };
  }
  const failure = fail("RESOURCE_LIMIT", "The read result exceeds the 48-KiB result limit");
  return {
    result: failure,
    text: formatReadResult(failure),
    lineResult: structured ? { ok: false as const, ...failure.error } : undefined,
  };
}

export function createAgentReadTool(
  options: AgentReadToolOptions = {},
): ToolDefinition<typeof readParameters, ReadToolDetails> {
  return {
    name: "read",
    label: "read",
    description:
      "Read lines (from 1), ranges, tail_lines, or bytes (from 0). Use one selector. In Codemode, set structured: true for exact line text and check ok.",
    promptSnippet: "Read file contents with bounded line or byte paging",
    promptGuidelines: [
      "Use read for paging and line numbers, not nl, cat -n, or sed.",
      "After LINE_TOO_LONG, use read byte mode at the returned byte_offset.",
    ],
    parameters: readParameters,
    outputSchema: Type.Union([
      Type.String(),
      linePageSchema,
      rangePageSchema,
      tailPageSchema,
      lineErrorSchema,
      Type.Object({
        content: Type.String(),
        page: Type.Object({
          encoding: Type.Union([Type.Literal("utf8"), Type.Literal("base64")]),
          total_bytes: Type.Integer(),
          start_byte: Type.Integer(),
          end_byte: Type.Integer(),
          next_start_byte: Type.Union([Type.Integer(), Type.Null()]),
          has_more: Type.Boolean(),
        }),
      }),
    ]),
    constrainedSampling: false,
    prepareArguments: prepareReadArguments,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const structured = params?.structured === true && (params.mode == null || params.mode === "lines");
      const bounded = boundResult(await executeRead(params, ctx, signal, options), structured);
      const bytePage =
        bounded.result.ok && bounded.result.mode === "bytes"
          ? {
              encoding: bounded.result.encoding,
              total_bytes: bounded.result.file.total_bytes,
              start_byte: bounded.result.start_byte,
              end_byte: bounded.result.end_byte,
              next_start_byte: bounded.result.next_start_byte,
              has_more: bounded.result.has_more,
            }
          : undefined;
      return {
        content: [
          { type: "text", text: bounded.text },
          ...(bytePage === undefined
            ? []
            : [{ type: "text" as const, text: JSON.stringify({ page: { ...bytePage, eof: !bytePage.has_more } }) }]),
        ],
        details: detailsFor(bounded.result),
        ...(bounded.lineResult?.ok === false ? { isError: true } : {}),
        structuredContent:
          bounded.lineResult ?? (bytePage === undefined ? bounded.text : { content: bounded.text, page: bytePage }),
      };
    },
  };
}

export function registerAgentReadTool(pi: ExtensionAPI): void {
  pi.registerTool(createAgentReadTool());
}
