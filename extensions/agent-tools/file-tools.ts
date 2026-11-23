import { relative } from "node:path";
import {
  type AgentToolResult,
  createEditToolDefinition,
  createWriteToolDefinition,
  type EditToolDetails,
  type ExtensionAPI,
  generateUnifiedPatch,
  type Theme,
  type ToolDefinition,
  truncateHead,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { Text, truncateToWidth } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { requestWorkspacePm, WORKSPACE_PM_PREFIX } from "../shared/workspace-pm.ts";
import { applyExactEdits, type ExactEditEntry } from "./exact-edit.ts";
import {
  type FileBatchError,
  FileMutationError,
  type FileTarget,
  type PlannedFile,
  readFileSnapshot,
  runFileMutationBatch,
} from "./file-mutations.ts";
import { omitNullOptionalFields } from "./optional-input.ts";
import { safeRenderArgument, safeRenderText, textContent } from "./tool-render.ts";

const coreWrite = createWriteToolDefinition(process.cwd());
const coreEdit = createEditToolDefinition(process.cwd());

const workspaceWriteEntry = Type.Object(
  {
    path: Type.String(),
    content: Type.String(),
    overwrite: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
const workspaceEditEntry = Type.Object(
  {
    path: Type.String(),
    old_text: Type.String(),
    new_text: Type.String({ description: "Empty deletes the match" }),
    match_at: Type.Optional(
      Type.Object(
        {
          line: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
          column: Type.Optional(
            Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "Count Unicode code points" }),
          ),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
const writeBatch = Type.Object({ files: Type.Array(workspaceWriteEntry) }, { additionalProperties: false });
const editBatch = Type.Object({ edits: Type.Array(workspaceEditEntry) }, { additionalProperties: false });
// Pi's strict sampling does not accept unions of object types.
const writeParameters = Type.Object({
  path: Type.Optional(Type.String()),
  content: Type.Optional(Type.String()),
  files: Type.Optional(Type.Array(workspaceWriteEntry)),
});
const editParameters = Type.Object({
  path: Type.Optional(Type.String()),
  edits: Type.Array(
    Type.Object({
      oldText: Type.Optional(Type.String()),
      newText: Type.Optional(Type.String()),
      path: Type.Optional(workspaceEditEntry.properties.path),
      old_text: Type.Optional(workspaceEditEntry.properties.old_text),
      new_text: Type.Optional(workspaceEditEntry.properties.new_text),
      match_at: workspaceEditEntry.properties.match_at,
    }),
  ),
});

type CoreEditInput = Static<typeof coreEdit.parameters>;

const writeResult = Type.Object({
  ok: Type.Literal(true),
  files: Type.Array(
    Type.Object({
      path: Type.String(),
      action: Type.Union([Type.Literal("created"), Type.Literal("replaced")]),
    }),
  ),
});
const editResult = Type.Object({
  ok: Type.Literal(true),
  files: Type.Array(
    Type.Object({
      path: Type.String(),
      diff: Type.String(),
      truncated: Type.Boolean(),
    }),
  ),
});
const writeError = Type.Object({
  ok: Type.Literal(false),
  code: Type.String(),
  message: Type.String(),
  path: Type.Optional(Type.String()),
  index: Type.Optional(Type.Integer()),
  committed: Type.Optional(Type.Array(Type.String())),
});
const editError = Type.Object({
  ...writeError.properties,
  match_count: Type.Optional(Type.Integer()),
  candidates: Type.Optional(
    Type.Array(
      Type.Object({
        match_at: Type.Object({ line: Type.Integer(), column: Type.Integer() }),
        nearby: Type.Object({ start_line: Type.Integer(), text: Type.String() }),
      }),
    ),
  ),
});

type WriteResult = Omit<Static<typeof writeResult>, "ok">;
type EditResult = Omit<Static<typeof editResult>, "ok">;
type WriteFile = WriteResult["files"][number];
type FileDiff = EditResult["files"][number];
type WriteDetails = { files: (WriteFile & Partial<FileDiff>)[] };
type BatchDetails<Name extends string, Result> =
  | ({ ok: true; tool: Name } & Result)
  | {
      ok: false;
      tool: Name;
      error: FileBatchError;
    };

const MAX_TOTAL_DIFF_BYTES = 16 * 1024;
const MAX_FILE_DIFF_BYTES = 8 * 1024;
const MAX_DIFF_LINES = 200;
const MAX_CHANGED_LINES = 4096;
const MAX_COLLAPSED_FILES = 5;

function diffBudget(fileCount: number): number {
  return Math.min(MAX_FILE_DIFF_BYTES, Math.floor(MAX_TOTAL_DIFF_BYTES / Math.max(1, fileCount)));
}

function formatDiff(file: PlannedFile, maxBytes: number): EditResult["files"][number] {
  const original = file.original?.text ?? "";
  const path = file.target.path;
  // The SDK's diff does not have a time limit. Skip it when the changed span has too many lines.
  const before = original.split("\n");
  const after = file.text.split("\n");
  const common = Math.min(before.length, after.length);
  let head = 0;
  while (head < common && before[head] === after[head]) head++;
  let tail = 0;
  while (head + tail < common && before[before.length - tail - 1] === after[after.length - tail - 1]) tail++;
  if (before.length + after.length - 2 * (head + tail) > MAX_CHANGED_LINES) {
    return { path, diff: "", truncated: true };
  }
  const prefix = file.target.pm ? WORKSPACE_PM_PREFIX : "";
  const patch = generateUnifiedPatch(
    prefix + relative(file.target.root, file.target.absolutePath),
    original,
    file.text,
  );
  const { content, truncated } = truncateHead(patch, { maxBytes, maxLines: MAX_DIFF_LINES });
  return { path, diff: truncated ? content : patch, truncated };
}

function failure<Name extends string>(tool: Name, error: FileMutationError) {
  const detail = { ...error.detail };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(detail) }],
    details: { ok: false as const, tool, error: detail },
    structuredContent: { ok: false as const, ...detail },
    isError: true,
  };
}

function batchOutput<Name extends string, Result extends WriteResult | EditResult>(
  tool: Name,
  result: Result,
  text: string,
) {
  return {
    content: [{ type: "text" as const, text }],
    details: { ok: true as const, tool, ...result },
    structuredContent: { ok: true as const, ...result },
  };
}

function keepLegacyOutput<T>(result: AgentToolResult<T>): AgentToolResult<T> {
  // Codemode received core write/edit's text before the batch output schemas were added.
  return { ...result, structuredContent: textContent(result) };
}

function usesWorkspaceEditFields(args: CoreEditInput): boolean {
  // Core Pi ignores extra fields. Do not let it ignore a batch path or selector.
  return (
    "match_at" in args ||
    "old_text" in args ||
    "new_text" in args ||
    args.edits.some((entry) => "path" in entry || "match_at" in entry || "old_text" in entry || "new_text" in entry)
  );
}

function prepareLegacyEdit(args: unknown): unknown {
  const input = omitNullOptionalFields(args, []);
  const prepared: unknown = coreEdit.prepareArguments?.(input) ?? input;
  if (!prepared || typeof prepared !== "object" || !("edits" in prepared) || !Array.isArray(prepared.edits)) {
    return prepared;
  }
  const edits = prepared.edits.map((entry) =>
    omitNullOptionalFields(entry, ["path", "match_at", "old_text", "new_text"]),
  );
  return { ...prepared, edits };
}

function legacyEditForRender(input: unknown, argsComplete: boolean): CoreEditInput | undefined {
  if (!input || typeof input !== "object" || !("path" in input) || typeof input.path !== "string") return undefined;
  const prepared = argsComplete ? prepareLegacyEdit(input) : input;
  if (Check(coreEdit.parameters, prepared) && !usesWorkspaceEditFields(prepared)) return prepared;
  return { path: input.path, edits: [] };
}

function batchResultText(result: AgentToolResult<unknown>, expanded: boolean, isError: boolean): string {
  const text = textContent(result);
  return safeRenderText(expanded || isError ? text : (text.split("\n", 1)[0] ?? ""));
}

function batchEditBackground(theme: Theme, isPartial: boolean, isError: boolean): (text: string) => string {
  const color = isPartial ? "toolPendingBg" : isError ? "toolErrorBg" : "toolSuccessBg";
  // Truncation resets all colors. Apply the background again after each reset.
  const reset = "\x1b[0m";
  return (text) =>
    text
      .split(reset)
      .map((part) => theme.bg(color, part))
      .join(reset);
}

function renderBatchFileResult(
  files: readonly (Pick<FileDiff, "path"> & Partial<FileDiff & WriteFile>)[],
  verb: "changed" | "written",
  theme: Theme,
  expanded: boolean,
  outputPad: number,
  expandKey: string,
  paintBackground?: (text: string) => string,
): Component {
  if (files.length === 0) return new Text(theme.fg("muted", `No files ${verb}`), outputPad, 0, paintBackground);

  const summary = theme.fg("toolOutput", `${files.length} ${files.length === 1 ? "file" : "files"} ${verb}`);
  const hasDiffs = files.some((file) => file.truncated || file.diff?.includes("\n@@ "));
  const hint =
    expandKey && (hasDiffs || files.length > MAX_COLLAPSED_FILES)
      ? theme.fg("muted", ` · ${expandKey} to show ${hasDiffs ? "diffs" : "all files"}`)
      : "";
  const lines = [summary + hint];
  const shown = expanded ? files : files.slice(0, MAX_COLLAPSED_FILES);
  for (const file of shown) {
    const patch = file.diff?.split("\n") ?? [];
    if (patch.at(-1) === "") patch.pop();
    // The file row replaces the patch headers. Count only lines in the hunks.
    const firstHunk = patch.findIndex((line) => line.startsWith("@@ "));
    const hunks = firstHunk >= 0 && firstHunk < patch.length - 1 ? patch.slice(firstHunk) : [];
    const row = [theme.fg("accent", safeRenderArgument(file.path))];
    if (file.action) row.push(theme.fg("muted", file.action));
    if (file.truncated) {
      row.push(theme.fg("warning", hunks.length > 0 ? "diff shortened" : "diff omitted"));
    } else if (file.diff !== undefined) {
      row.push(
        [
          theme.fg("toolDiffAdded", `+${hunks.filter((line) => line.startsWith("+")).length}`),
          theme.fg("toolDiffRemoved", `-${hunks.filter((line) => line.startsWith("-")).length}`),
        ].join(" "),
      );
    }
    if (expanded && (hunks.length > 0 || file.truncated)) lines.push("");
    lines.push(`  ${row.join("  ")}`);
    if (!expanded) continue;

    for (const line of hunks) {
      const color = line.startsWith("+")
        ? "toolDiffAdded"
        : line.startsWith("-")
          ? "toolDiffRemoved"
          : "toolDiffContext";
      lines.push(`    ${theme.fg(color, safeRenderText(line))}`);
    }
    if (file.truncated) lines.push(`    ${theme.fg("muted", "Use git diff or read to see more.")}`);
  }
  const remaining = files.length - shown.length;
  if (remaining > 0) lines.push(theme.fg("muted", `  … ${remaining} more`));
  if (expanded) return new Text(lines.join("\n"), outputPad, 0, paintBackground);

  // Keep one row per file even when a path is longer than the terminal width.
  return {
    render(width) {
      const pad = " ".repeat(Math.min(outputPad, Math.max(0, Math.floor((width - 1) / 2))));
      const contentWidth = width - pad.length * 2;
      return lines.map((line) => {
        const text = `${pad}${truncateToWidth(line, contentWidth, "…", !!paintBackground)}${pad}`;
        return paintBackground ? paintBackground(text) : text;
      });
    },
    invalidate() {},
  };
}

export function createAgentWriteTool(
  events?: ExtensionAPI["events"],
): ToolDefinition<typeof writeParameters, BatchDetails<"write", WriteDetails> | undefined> {
  return {
    ...coreWrite,
    // These overrides follow Pi's built-in selection. Do not activate a disabled tool.
    defaultActive: false,
    description:
      "Write path and content (can overwrite), or use only files with relative paths. In an active managed workspace, use ../pm/ for PM files. Batch entries require overwrite: true to replace a file. In Codemode, check batch ok.",
    parameters: writeParameters,
    outputSchema: Type.Union([Type.String(), writeResult, writeError]),
    prepareArguments(args) {
      const input = omitNullOptionalFields(args, ["path", "content", "files"]);
      if (input && typeof input === "object" && "overwrite" in input) {
        throw new Error("Set overwrite inside a files entry, not at the top level.");
      }
      if (input && typeof input === "object" && "files" in input) {
        const files = Array.isArray(input.files)
          ? input.files.map((entry) => omitNullOptionalFields(entry, ["overwrite"]))
          : input.files;
        const prepared = { ...input, files };
        if (!Check(writeBatch, prepared)) throw new Error("Use files alone for a workspace write batch.");
        return prepared;
      }
      return input as Static<typeof writeParameters>;
    },
    async execute(id, args, signal, _onUpdate, ctx) {
      if (args.files === undefined && !("overwrite" in args) && Check(coreWrite.parameters, args)) {
        return keepLegacyOutput(await coreWrite.execute(id, args, signal, undefined, ctx));
      }
      if (!Check(writeBatch, args))
        return failure("write", new FileMutationError("invalid_input", "Use path and content, or files alone."));
      const entries = args.files.map((file, index) => ({ ...file, index }));
      try {
        const written = await runFileMutationBatch(
          ctx.cwd,
          entries,
          signal,
          async (targets) => {
            const files: PlannedFile[] = [];
            const paths = new Set<string>();
            for (const target of targets) {
              if (paths.has(target.absolutePath))
                throw new FileMutationError("duplicate_target", "File occurs twice in this batch.", target);
              paths.add(target.absolutePath);
              const entry = entries[target.index];
              if (!entry) throw new Error("File target has no input entry.");
              const overwrite = entry.overwrite === true;
              const original = await readFileSnapshot(target, signal, overwrite);
              files.push({ target, original, text: entry.content, noClobber: !overwrite });
            }
            return { files, result: files };
          },
          () => requestWorkspacePm(events, ctx),
        );
        const budget = diffBudget(written.length);
        const files = written.map((file): FileDiff & WriteFile => ({
          ...formatDiff(file, budget),
          action: file.original ? "replaced" : "created",
        }));
        // Keep the preview out of the model-facing result.
        const result = { files: files.map(({ path, action }) => ({ path, action })) };
        const output = batchOutput("write", result, `Wrote ${files.length} files.\n${JSON.stringify(result)}`);
        return { ...output, details: { ...output.details, files } };
      } catch (error) {
        if (error instanceof FileMutationError) return failure("write", error);
        throw error;
      }
    },
    renderCall(args, theme, ctx) {
      if (args && args.files == null && coreWrite.renderCall) {
        const legacy = { path: args.path ?? "", content: args.content ?? "" };
        return coreWrite.renderCall(legacy, theme, { ...ctx, args: legacy });
      }
      const title = theme.fg("toolTitle", theme.bold("write"));
      const count = Array.isArray(args?.files) ? args.files.length : 0;
      const summary = count > 0 ? `${count} ${count === 1 ? "file" : "files"}` : "batch";
      return new Text(`${title} ${theme.fg("muted", summary)}`, 0, 0);
    },
    renderResult(result, options, theme, ctx) {
      if (!ctx.args?.files && coreWrite.renderResult) {
        const legacy = { path: ctx.args?.path ?? "", content: ctx.args?.content ?? "" };
        return coreWrite.renderResult({ ...result, details: undefined }, options, theme, { ...ctx, args: legacy });
      }
      if (!options.isPartial && !ctx.isError && result.details?.ok) {
        const expandKey = options.expanded ? "" : ctx.keyText("app.tools.expand");
        return renderBatchFileResult(result.details.files, "written", theme, options.expanded, 0, expandKey);
      }
      return new Text(batchResultText(result, options.expanded, ctx.isError), 0, 0);
    },
  };
}

export function createAgentEditTool(
  events?: ExtensionAPI["events"],
): ToolDefinition<typeof editParameters, BatchDetails<"edit", EditResult> | EditToolDetails | undefined> {
  return {
    ...coreEdit,
    defaultActive: false,
    description:
      "Use top-level path with oldText/newText for one file. For a batch, omit top-level path and use literal old_text/new_text with relative paths, not the absolute path from read. In an active managed workspace, use ../pm/ for PM files. In Codemode, check batch ok.",
    promptGuidelines: [
      "Use disjoint matches in edit. Each match must be unique unless a batch entry selects it with match_at.",
    ],
    parameters: editParameters,
    outputSchema: Type.Union([Type.String(), editResult, editError]),
    prepareArguments(args) {
      const input = omitNullOptionalFields(args, ["path"]);
      if (input && typeof input === "object" && !("path" in input) && "edits" in input && Array.isArray(input.edits)) {
        const edits = input.edits.map((entry) => {
          const prepared = omitNullOptionalFields(entry, ["oldText", "newText", "match_at"]);
          if (prepared && typeof prepared === "object" && "match_at" in prepared) {
            return { ...prepared, match_at: omitNullOptionalFields(prepared.match_at, ["column"]) };
          }
          return prepared;
        });
        const prepared = { ...input, edits };
        if (!Check(editBatch, prepared))
          throw new Error("Workspace edits require per-entry path, old_text, and new_text.");
        return prepared;
      }
      const prepared = prepareLegacyEdit(input);
      if (Check(coreEdit.parameters, prepared) && usesWorkspaceEditFields(prepared)) {
        throw new Error("Use top-level path with oldText/newText, or per-entry paths with old_text/new_text.");
      }
      // Pi validates and coerces legacy arguments after preparation.
      return prepared as Static<typeof editParameters>;
    },
    async execute(id, args, signal, _onUpdate, ctx) {
      if (Check(coreEdit.parameters, args) && !usesWorkspaceEditFields(args)) {
        return keepLegacyOutput(await coreEdit.execute(id, args, signal, undefined, ctx));
      }
      if (!Check(editBatch, args))
        return failure(
          "edit",
          new FileMutationError(
            "invalid_input",
            "Use a top-level path with oldText/newText, or per-entry paths with old_text/new_text.",
          ),
        );
      const entries: ExactEditEntry[] = args.edits.map((entry, index) => ({ ...entry, index }));
      try {
        const result = await runFileMutationBatch(
          ctx.cwd,
          entries,
          signal,
          async (targets) => {
            const groups = new Map<string, { target: FileTarget; edits: ExactEditEntry[] }>();
            for (const target of targets) {
              const entry = entries[target.index];
              if (!entry) throw new Error("File target has no input entry.");
              const group = groups.get(target.absolutePath);
              if (group) group.edits.push(entry);
              else groups.set(target.absolutePath, { target, edits: [entry] });
            }
            const files: PlannedFile[] = [];
            for (const { target, edits } of groups.values()) {
              const original = await readFileSnapshot(target, signal);
              if (!original) throw new FileMutationError("not_found", "File does not exist.", target);
              const text = applyExactEdits(original.text, edits);
              if (text !== original.text) files.push({ target, original, text });
            }
            const budget = diffBudget(files.length);
            return { files, result: { files: files.map((file) => formatDiff(file, budget)) } };
          },
          () => requestWorkspacePm(events, ctx),
        );
        const text = [
          `Edited ${result.files.length} files.`,
          ...result.files.map((file) =>
            [JSON.stringify(file.path), file.diff, file.truncated ? "[Diff shortened. Use git diff or read.]" : ""]
              .filter(Boolean)
              .join("\n"),
          ),
        ].join("\n");
        return batchOutput("edit", result, text);
      } catch (error) {
        if (error instanceof FileMutationError) return failure("edit", error);
        throw error;
      }
    },
    renderCall(args, theme, ctx) {
      const legacy = legacyEditForRender(args, ctx.argsComplete);
      if (legacy && coreEdit.renderCall) {
        return coreEdit.renderCall(legacy, theme, { ...ctx, args: legacy });
      }
      const count = Array.isArray(args?.edits) ? args.edits.length : 0;
      const summary = count > 0 ? `${count} ${count === 1 ? "replacement" : "replacements"}` : "batch";
      const title = `${theme.fg("toolTitle", theme.bold("edit"))} ${theme.fg("muted", summary)}`;
      return new Text(title, ctx.outputPad, 1, batchEditBackground(theme, ctx.isPartial, ctx.isError));
    },
    renderResult(result, options, theme, ctx) {
      const legacy = legacyEditForRender(ctx.args, ctx.argsComplete);
      if (legacy && coreEdit.renderResult) {
        const details = result.details && "diff" in result.details ? result.details : undefined;
        return coreEdit.renderResult({ ...result, details }, options, theme, { ...ctx, args: legacy });
      }
      const paintBackground = batchEditBackground(theme, ctx.isPartial, ctx.isError);
      const details = result.details;
      if (!options.isPartial && !ctx.isError && details && "ok" in details && details.ok) {
        const expandKey = options.expanded ? "" : ctx.keyText("app.tools.expand");
        return renderBatchFileResult(
          details.files,
          "changed",
          theme,
          options.expanded,
          ctx.outputPad,
          expandKey,
          paintBackground,
        );
      }
      return new Text(batchResultText(result, options.expanded, ctx.isError), ctx.outputPad, 0, paintBackground);
    },
  };
}
