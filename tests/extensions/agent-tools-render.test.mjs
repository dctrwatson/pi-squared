import test from "node:test";
import assert from "node:assert/strict";
import { generateUnifiedPatch } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { createAgentEditTool } from "../../extensions/agent-tools/file-tools.ts";

const gitModule = await import("../../extensions/agent-tools/git.ts");
const ghModule = await import("../../extensions/agent-tools/gh.ts");

const plainTheme = {
  fg: (_color, text) => text,
  bg: (_color, text) => text,
  bold: (text) => text,
};

const editTool = createAgentEditTool();
const editRenderContext = { argsComplete: true, isError: false, outputPad: 1, keyText: () => "" };

function renderBatchEdit(files, expanded, theme = plainTheme, context = editRenderContext) {
  return editTool.renderResult(
    { content: [], details: { ok: true, tool: "edit", files } },
    { expanded, isPartial: false },
    theme,
    context,
  );
}

function editFile(path, before = "old\n", after = "new\n") {
  return { path, diff: generateUnifiedPatch(path, before, after), truncated: false };
}

test("batch edit shows per-file stats when collapsed and themed hunks when expanded", () => {
  const files = [
    editFile("src/main.ts", "-- old\nkeep\n", "++ new\t\u001b[2J\nmore\nkeep\n"),
    editFile("src/removed.ts", "gone\n", ""),
  ];
  const args = { edits: [files[0], ...files].map(({ path }) => ({ path })) };
  const context = {
    ...editRenderContext,
    args,
    keyText: (id) => id === "app.tools.expand" ? "f8" : "",
  };
  const call = editTool.renderCall(args, plainTheme, context).render(120).join("\n");
  assert.match(call, /\bedit\b.*\b3\b/);
  const collapsed = renderBatchEdit(files, false, plainTheme, context).render(120);
  assert.equal(collapsed.length, 3);
  assert.match(collapsed[0], /\b2\b.*\bf8\b/);
  assert.match(collapsed[1], /src\/main\.ts\s+\+2 -1/);
  assert.match(collapsed[2], /src\/removed\.ts\s+\+0 -1/);
  assert.doesNotMatch(collapsed.join("\n"), /@@/);

  const colors = [];
  const theme = {
    ...plainTheme,
    fg(color, text) {
      colors.push([color, text]);
      return text;
    },
  };
  const expanded = renderBatchEdit(files, true, theme, context).render(120).map((line) => line.trimEnd()).join("\n");
  assert.match(expanded, /src\/main\.ts[^\n]*\n\s*@@[^\n]*\n\s*--- old\n\s*\+\+\+ new\\t\\u001b\[2J/);
  assert.match(expanded, /src\/removed\.ts[^\n]*\n\s*@@[^\n]*\n\s*-gone/);
  assert.doesNotMatch(expanded, /\u001b|\bf8\b|(?:---|\+\+\+) src\//);
  assert.ok(colors.some(([color, text]) => color === "toolDiffAdded" && text === "+more"));
  assert.ok(colors.some(([color, text]) => color === "toolDiffRemoved" && text === "--- old"));
});

test("batch edit limits collapsed file rows, including on narrow terminals", () => {
  const files = Array.from({ length: 7 }, (_, index) => editFile(`${"界".repeat(18)}/file-${index}.ts`));
  const component = renderBatchEdit(files, false);
  const wide = component.render(100);
  assert.equal(wide.length, 7); // Summary, five file rows, and an overflow row.
  assert.ok(wide[5].includes(files[4].path));
  assert.ok(!wide.join("\n").includes(files[5].path));
  assert.match(wide.at(-1), /\b2\b/);
  const narrow = component.render(24);
  assert.equal(narrow.length, wide.length);
  assert.ok(narrow.every((line) => visibleWidth(line) <= 24));
  assert.ok(stripTerminalSequences(narrow[1]).trimEnd().endsWith("…"));
  assert.ok(renderBatchEdit(files, true).render(100).join("\n").includes(files.at(-1).path));
});

test("batch edit distinguishes omitted or shortened diffs from complete diffs", () => {
  const partial = editFile("partial.txt");
  const files = [
    { ...partial, diff: partial.diff.split("\n").slice(0, 4).join("\n"), truncated: true },
    { path: "omitted.txt", diff: "", truncated: true },
  ];
  const warnings = [];
  const theme = {
    ...plainTheme,
    fg(color, text) {
      if (color === "warning") warnings.push(text);
      return text;
    },
  };
  const summary = renderBatchEdit(files, false, theme).render(120).join("\n");
  assert.match(summary, /partial\.txt/);
  assert.match(summary, /omitted\.txt/);
  assert.equal(warnings.length, 2);
  assert.doesNotMatch(summary, /[+-]\d/);
  const expanded = renderBatchEdit(files, true).render(120).join("\n");
  assert.match(expanded, /-old/);
  assert.doesNotMatch(expanded, /\+new/);
  assert.match(expanded, /\bgit diff\b/);
});

test("batch edit does not show a diff shortcut when no files changed", () => {
  const collapsed = renderBatchEdit([], false, plainTheme, {
    ...editRenderContext,
    keyText: () => "f8",
  }).render(120);
  const expanded = renderBatchEdit([], true).render(120);
  assert.equal(collapsed.length, 1);
  assert.ok(collapsed[0].trim());
  assert.deepEqual(collapsed, expanded);
  assert.doesNotMatch(collapsed[0], /\bf8\b|[+-]\d/);
});

test("the batch edit call and result share a full-width background", () => {
  const colors = { toolPendingBg: "\x1b[43m", toolSuccessBg: "\x1b[42m", toolErrorBg: "\x1b[41m" };
  const theme = { ...plainTheme, bg: (color, text) => `${colors[color]}${text}\x1b[49m` };
  const file = editFile(`src/${"界".repeat(18)}/settings.ts`);
  const args = { edits: [{ path: file.path, old_text: "old", new_text: "new" }] };
  const width = 24;
  for (const { color, isPartial, isError, content, details } of [
    { color: "toolSuccessBg", details: { ok: true, tool: "edit", files: [file] } },
    { color: "toolSuccessBg", details: { ok: true, tool: "edit", files: [] } },
    { color: "toolPendingBg", isPartial: true, content: "Applying edits" },
    { color: "toolErrorBg", isError: true, content: "File does not exist" },
  ]) {
    for (const expanded of [false, true]) {
      const context = { ...editRenderContext, args, expanded, isPartial: !!isPartial, isError: !!isError };
      const call = editTool.renderCall(args, theme, context).render(width);
      const result = editTool.renderResult(
        { content: content ? [{ type: "text", text: content }] : [], details },
        { expanded, isPartial: !!isPartial },
        theme,
        context,
      ).render(width);
      assert.ok(result.length > 0);
      for (const line of [...call, ...result]) {
        assert.equal(visibleWidth(line), width);
        let activeBackground = "";
        for (const [part] of line.matchAll(/\x1b\[[0-9;]*m|[^\x1b]+/g)) {
          if (part.startsWith("\x1b")) activeBackground = part;
          else assert.equal(activeBackground, colors[color], `Unpainted text: ${JSON.stringify(part)}`);
        }
      }
    }
  }
});

for (const [name, createTool] of [
  ["git", gitModule.createAgentGitTool],
  ["gh", ghModule.createAgentGhTool],
]) {
  test(`${name} renders a clear and safe direct-process invocation`, () => {
    const tool = createTool();
    assert.equal(typeof tool.renderCall, "function");
    assert.equal(typeof tool.renderResult, "function");

    const call = tool.renderCall(
      {
        args: ["pr", "create", "--title", "Ready for review", "bad\u001bargument"],
        cwd: "work\u001bdirectory",
        stdin: "body\u009d52;clipboard",
        timeout_seconds: "1\u009d",
      },
      plainTheme,
      {},
    ).render(200).join("\n");
    assert.match(call, new RegExp(`^\\$ ${name} pr create --title "Ready for review"`));
    assert.match(call, /cwd work\\u001bdirectory/);
    assert.match(call, /stdin body\\u009d52;clipboard/);
    assert.match(call, /timeout 1\\u009ds/);
    assert.doesNotMatch(call, /[\u001b\u009d]/);

    const truncated = tool.renderCall(
      { args: ["pr", "create", "--title", "A title that does not fit the tool row"] },
      plainTheme,
      {},
    ).render(24);
    assert.equal(truncated.length, 1);
    assert.equal(visibleWidth(truncated[0]), 24);
    assert.match(stripTerminalSequences(truncated[0]).trimEnd(), /\.\.\.$/);

    const failure = tool.renderResult(
      {
        content: [{ type: "text", text: `[${name}: exit_code=7; signal=none; timed_out=false; duration_ms=1]` }],
        details: { ok: true, exit_code: 7, signal: null, timed_out: false },
      },
      { expanded: true, isPartial: false },
      { fg: (color, text) => `${color}:${text}`, bold: (text) => text },
      { isError: false },
    ).render(200).join("\n");
    assert.match(failure, /^error:/);

    const result = tool.renderResult(
      { content: [{ type: "text", text: "safe\u001b]52;clipboard\u0007\u009b31m" }], details: undefined },
      { expanded: true, isPartial: false },
      plainTheme,
      { isError: false },
    ).render(200).join("\n");
    assert.doesNotMatch(result, /[\u0007\u001b\u009b]/);
    assert.match(result, /\\u001b/);
  });
}

test("git renders status 1 without an error color only for normal boolean results", () => {
  const tool = gitModule.createAgentGitTool();
  const renderResult = (content) => tool.renderResult(
    {
      content,
      details: { ok: true, exit_code: 1, signal: null, timed_out: false },
    },
    { expanded: true, isPartial: false },
    { fg: (color, text) => `${color}:${text}`, bold: (text) => text },
    { isError: false },
  ).render(200).join("\n");

  assert.match(renderResult([
    { type: "text", text: "[git: exit_code=1; signal=none; timed_out=false; duration_ms=1]" },
  ]), /^toolOutput:/);
  assert.match(renderResult([
    { type: "text", text: "[git: exit_code=1; signal=none; timed_out=false; duration_ms=1]" },
    { type: "text", text: "[stderr: capture=complete; preview=complete]\nfatal: bad revision" },
  ]), /^error:/);
});

test("git and gh keep partial wrapper failures marked as errors", () => {
  const details = {
    ok: false,
    error: { code: "OUTPUT_LIMIT", message: "limit" },
    process: { exit_code: 1, signal: null, timed_out: false, stop_reason: "output_limit", cleanup: "complete" },
  };
  const content = [{ type: "text", text: "[git error: OUTPUT_LIMIT; limit]\n[git: exit_code=1]" }];
  assert.equal(gitModule.gitExitIsExpected(details, content), false);
  for (const create of [gitModule.createAgentGitTool, ghModule.createAgentGhTool]) {
    const rendered = create().renderResult({ details, content }, { expanded: true, isPartial: false }, {
      fg: (color, text) => `${color}:${text}`, bold: (text) => text,
    }, { isError: false }).render(200).join("\n");
    assert.match(rendered, /^error:/);
  }
});

test("process call renderers show the whole-result output budget safely", async () => {
  const { createAgentBashTool } = await import("../../extensions/agent-tools/bash.ts");
  for (const create of [createAgentBashTool, gitModule.createAgentGitTool, ghModule.createAgentGhTool]) {
    const tool = create();
    const required = tool.name === "bash" ? { command: "true" } : { args: ["--version"] };
    const render = (max_output_bytes) => tool.renderCall({ ...required, max_output_bytes }, plainTheme, {
      isPartial: false, isError: false,
    }).render(300).join("\n");
    assert.match(render(8192), /\(output 8192 bytes\)/);
    assert.match(render("2048\u001b"), /output 2048\\u001b bytes/);
    assert.doesNotMatch(render("2048\u001b"), /\u001b/);
  }
});
