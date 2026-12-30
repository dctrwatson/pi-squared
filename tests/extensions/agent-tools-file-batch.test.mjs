import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  InMemoryCredentialStore, fauxAssistantMessage, fauxProvider, fauxToolCall, validateToolArguments,
} from "@earendil-works/pi-ai";
import {
  DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, createAgentSession,
  createEditToolDefinition, createWriteToolDefinition, initTheme,
} from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { createCodemodeExtension } from "../../node_modules/@earendil-works/pi-coding-agent/dist/extensions/codemode/index.js";
import { readFileSnapshot, runFileMutationBatch } from "../../extensions/agent-tools/file-mutations.ts";
import { createAgentToolsExtension } from "../../extensions/agent-tools/index.ts";

async function tempDirectory(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-file-batch-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function setup(t) {
  const root = await tempDirectory(t);
  const cwd = join(root, "selected worktree");
  await mkdir(cwd);
  const ctx = {
    cwd: root,
    sessionManager: {
      getBranch: () => [{ type: "custom", customType: "session-working-directory", data: { cwd } }],
    },
  };
  const tools = [];
  createAgentToolsExtension(["write", "edit"])({
    on() {},
    registerTool: (tool) => tools.push(tool),
  });
  assert.deepEqual(tools.map(({ name }) => name).sort(), ["edit", "write"]);
  return {
    root,
    cwd,
    ctx,
    read: (path) => readFile(join(cwd, path), "utf8"),
    put: (path, content) => writeFile(join(cwd, path), content),
    tool: (name) => tools.find((tool) => tool.name === name),
  };
}

function execute(tool, input, ctx, signal) {
  return tool.execute("file-call", input, signal, undefined, ctx);
}

function accepted(tool, input) {
  const copy = structuredClone(input);
  const args = tool.prepareArguments?.(copy) ?? copy;
  return validateToolArguments(tool, { id: "file-call", name: tool.name, arguments: args });
}

function success(result) {
  assert.notEqual(result.isError, true);
  assert.equal(result.details.ok, true);
  assert.equal(result.structuredContent.ok, true);
  assert.ok(Array.isArray(result.structuredContent.files));
  return result.structuredContent.files;
}

function failure(result, code) {
  assert.equal(result.isError, true);
  assert.equal(result.details.ok, false);
  const error = result.structuredContent;
  assert.equal(error.ok, false);
  assert.equal(error.code, code);
  assert.equal(typeof error.message, "string");
  return error;
}

function replacement(path, old_text, new_text, match_at) {
  return { path, old_text, new_text, ...(match_at ? { match_at } : {}) };
}

test("registered file tools omit constrained sampling and expose only exact edit fields", async (t) => {
  const { tool } = await setup(t);
  const editor = tool("edit");
  const writer = tool("write");
  assert.equal(editor.constrainedSampling, false);
  assert.equal(writer.constrainedSampling, false);
  const { properties, required } = editor.parameters;
  assert.deepEqual(Object.keys(properties), ["edits"]);
  assert.deepEqual(required, ["edits"]);
  const entry = properties.edits.items;
  assert.deepEqual(Object.keys(entry.properties), ["path", "old_text", "new_text", "match_at"]);
  assert.deepEqual(entry.required, ["path", "old_text", "new_text"]);
  assert.equal(entry.additionalProperties, false);
  assert.deepEqual(entry.properties.match_at.required, ["line"]);
  const exact = { edits: [replacement("file.txt", "before", "after")] };
  const legacy = { path: "file.txt", edits: [{ oldText: "before", newText: "after" }] };
  assert.deepEqual(accepted(editor, exact), exact);
  assert.equal(Check(editor.parameters, legacy), false);
  assert.deepEqual(accepted(editor, legacy), { ...exact, core_edit: true });
  const write = { files: [{ path: "file.txt", content: "before" }] };
  assert.deepEqual(accepted(writer, write), write);
});

test("the legacy edit route rejects raw flags and malformed prepared arguments", async (t) => {
  const { ctx, put, read, tool } = await setup(t);
  const path = "existing.txt";
  await put(path, "original");
  const editor = tool("edit");
  const legacy = { path, edits: [{ oldText: "original", newText: "new" }] };
  const prepared = accepted(editor, legacy);
  const [entry] = prepared.edits;
  for (const raw of [prepared, { ...legacy, core_edit: true }, { ...legacy, core_edit: null }]) {
    assert.throws(() => accepted(editor, raw));
  }
  for (const input of [
    { ...prepared, core_edit: false },
    { ...prepared, extra: true },
    { ...prepared, edits: [] },
    { ...prepared, edits: [{ ...entry, match_at: { line: 1 } }] },
    { ...prepared, edits: [{ ...entry, match_at: null }] },
    { ...prepared, edits: [{ ...entry, extra: true }] },
    { ...prepared, edits: [entry, replacement("other.txt", "original", "new")] },
    { ...legacy, core_edit: true },
    { edits: prepared.edits, extra: true },
  ]) {
    failure(await execute(editor, input, ctx), "invalid_input");
    assert.equal(await read(path), "original");
  }
});

test("batch write creates parents and replaces only with permission, in the selected directory", async (t) => {
  const { cwd, root, read, put, tool, ctx } = await setup(t);
  const writer = tool("write");
  await put("existing.txt", "selected");
  await writeFile(join(root, "existing.txt"), "launch directory");
  const input = {
    files: [
      { path: "nested/new.txt", content: "é\n" },
      { path: "nested/empty.txt", content: "" },
      { path: "existing.txt", content: "replacement", overwrite: true },
    ],
  };
  assert.deepEqual(accepted(writer, input), input);
  const result = await execute(writer, input, ctx);
  const files = success(result);
  assert.ok(Check(writer.outputSchema, result.structuredContent));
  assert.deepEqual(files.map(({ path, action }) => ({ path, action })), [
    { path: "nested/new.txt", action: "created" },
    { path: "nested/empty.txt", action: "created" },
    { path: "existing.txt", action: "replaced" },
  ]);
  assert.equal(await read("nested/new.txt"), "é\n");
  assert.equal((await stat(join(cwd, "nested/empty.txt"))).size, 0);
  assert.equal(await read("existing.txt"), "replacement");
  assert.equal(await readFile(join(root, "existing.txt"), "utf8"), "launch directory");
  await assert.rejects(readFile(join(root, "nested/new.txt")), { code: "ENOENT" });
  assert.deepEqual((await readdir(cwd)).sort(), ["existing.txt", "nested"]);
});

test("batch write lists file actions and expands to bounded diffs without changing the structured result", async (t) => {
  const { ctx, put, read, tool } = await setup(t);
  const writer = tool("write");
  await put("replaced.txt", "old line\n");
  const large = "x".repeat(20_000);
  const args = {
    files: [
      { path: "new.txt", content: "new file\n" },
      { path: "replaced.txt", content: "new line\n", overwrite: true },
      { path: "empty.txt", content: "" },
      { path: "large.txt", content: large },
      { path: "fifth.txt", content: "fifth\n" },
      { path: "last.txt", content: "last\n" },
    ],
  };
  const result = await execute(writer, args, ctx);
  assert.deepEqual(success(result), args.files.map(({ path, overwrite }) => ({
    path,
    action: overwrite ? "replaced" : "created",
  })));
  assert.equal(await read("large.txt"), large);
  assert.equal(result.details.files[3].truncated, true);
  assert.ok(Buffer.byteLength(result.details.files[3].diff) <= 8 * 1024);

  const theme = { fg: (_color, text) => text, bold: (text) => text };
  const render = (expanded) => writer.renderResult(
    result,
    { expanded, isPartial: false },
    theme,
    { args, isError: false, keyText: (id) => id === "app.tools.expand" ? "f8" : "" },
  ).render(100).join("\n");
  const collapsed = render(false);
  assert.match(collapsed, /\b6\b.*\bf8\b/);
  assert.match(collapsed, /new\.txt +created +\+1 -0/);
  assert.match(collapsed, /replaced\.txt +replaced +\+1 -1/);
  assert.match(collapsed, /empty\.txt +created +\+0 -0/);
  assert.doesNotMatch(collapsed, /last\.txt|@@/);
  const expanded = render(true);
  assert.match(expanded, /\+new file/);
  assert.match(expanded, /-old line[^\S\n]*\n\s*\+new line/);
  assert.match(expanded, /last\.txt/);
  assert.doesNotMatch(expanded, /\bf8\b/);
});

test("legacy write and edit remain compatible with stock arguments, results, and absolute paths", async (t) => {
  const { root, cwd, ctx, tool, read } = await setup(t);
  const writer = tool("write");
  const editor = tool("edit");
  const stockWrite = createWriteToolDefinition(cwd);
  const stockEdit = createEditToolDefinition(cwd);
  const path = join(root, "absolute.txt");
  await writeFile(path, "old");
  const write = { path, content: "before\r\nkeep\r\n" };
  const expectedWrite = await execute(stockWrite, write, { cwd });
  await writeFile(path, "old again");
  const { structuredContent: writeOutput, ...legacyWrite } = await execute(writer, accepted(writer, write), ctx);
  assert.deepEqual(legacyWrite, expectedWrite);
  assert.equal(writeOutput, expectedWrite.content[0].text);
  assert.equal(await readFile(path, "utf8"), write.content);

  const edit = { path, edits: [{ oldText: "before", newText: "after" }] };
  const expectedEdit = await execute(stockEdit, edit, { cwd });
  for (const input of [
    edit,
    { path, edits: edit.edits[0] },
    { path, edits: JSON.stringify(edit.edits[0]) },
    { path, edits: JSON.stringify(edit.edits) },
    { path, ...edit.edits[0] },
  ]) {
    await writeFile(path, write.content);
    const { structuredContent: editOutput, ...legacyEdit } = await execute(editor, accepted(editor, input), ctx);
    assert.deepEqual(legacyEdit, expectedEdit);
    assert.equal(editOutput, expectedEdit.content[0].text);
    assert.equal(await readFile(path, "utf8"), "after\r\nkeep\r\n");
  }
  await writeFile(path, write.content);
  const { structuredContent, ...directEdit } = await execute(editor, edit, ctx);
  assert.deepEqual(directEdit, expectedEdit);
  assert.equal(structuredContent, expectedEdit.content[0].text);

  initTheme("dark", false);
  const theme = { fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text };
  const render = (definition) => {
    const context = { args: edit, cwd, state: {}, argsComplete: false, isError: false, outputPad: 1 };
    return [
      definition.renderCall(edit, theme, context).render(100),
      definition.renderResult(expectedEdit, { expanded: true, isPartial: false }, theme, context).render(100),
    ];
  };
  assert.deepEqual(render(editor), render(stockEdit));

  const relative = { path: "relative.txt", content: "before" };
  await execute(writer, accepted(writer, relative), ctx);
  await execute(editor, accepted(editor, { ...edit, path: relative.path }), ctx);
  assert.equal(await read(relative.path), "after");
  await assert.rejects(readFile(join(root, relative.path)), { code: "ENOENT" });
});

test("file tools accept strict sampling nulls without changing the caller's arguments", async (t) => {
  const { ctx, read, tool } = await setup(t);
  const writer = tool("write");
  const editor = tool("edit");
  for (const key of ["path", "content", "files"]) {
    assert.ok(key in writer.parameters.properties);
    assert.ok(!(writer.parameters.required ?? []).includes(key));
  }
  const cases = [
    [
      writer,
      { path: null, content: null, files: [{ path: "batch.txt", content: "before", overwrite: null }] },
      { files: [{ path: "batch.txt", content: "before" }] },
    ],
    [writer, { path: "legacy.txt", content: "legacy", files: null }, { path: "legacy.txt", content: "legacy" }],
    [
      editor,
      {
        path: null,
        edits: [{
          ...replacement("batch.txt", "before", "after", { line: 1, column: null }),
          oldText: null,
          newText: null,
        }],
      },
      { edits: [replacement("batch.txt", "before", "after", { line: 1 })] },
    ],
    [
      editor,
      {
        path: "legacy.txt",
        edits: [{ oldText: "legacy", newText: "edited", path: null, old_text: null, new_text: null, match_at: null }],
      },
      { core_edit: true, edits: [replacement("legacy.txt", "legacy", "edited")] },
    ],
  ];
  for (const [definition, input, expected] of cases) {
    const original = structuredClone(input);
    const args = definition.prepareArguments(input);
    assert.deepEqual(input, original);
    const validated = validateToolArguments(definition, { id: "file-call", name: definition.name, arguments: args });
    assert.deepEqual(validated, expected);
    assert.notEqual((await execute(definition, validated, ctx)).isError, true);
    assert.deepEqual(input, original);
  }
  assert.equal(await read("batch.txt"), "after");
  assert.equal(await read("legacy.txt"), "edited");
});

test("offline Codemode retains the file tool result types and respects initial tool selection", async (t) => {
  const cwd = await tempDirectory(t);
  const agentDir = join(cwd, "agent");
  const settingsManager = SettingsManager.inMemory({
    defaultTools: ["read", "codemode"],
    codemode: { mode: "only" },
    compaction: { enabled: false },
    retry: { enabled: false },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    systemPrompt: "", appendSystemPrompt: [],
    additionalExtensionPaths: ["builtin:codemode"],
    extensionFactories: [
      { name: "codemode", builtin: true, factory: createCodemodeExtension({ models: false }) },
      createAgentToolsExtension(["read", "write", "edit"]),
    ],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const provider = fauxProvider({ provider: "file-tools-codemode" });
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsPath: null,
    allowModelNetwork: false, refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(provider.provider);
  const errors = [];
  const openSession = async (options) => {
    const { session } = await createAgentSession({
      cwd, agentDir, resourceLoader, settingsManager, modelRuntime,
      sessionManager: SessionManager.inMemory(cwd), model: provider.getModel(), ...options,
    });
    t.after(() => session.dispose());
    await session.bindExtensions({ mode: "print", onError: (error) => errors.push(error) });
    return session;
  };
  const session = await openSession({});
  assert.deepEqual(session.getActiveToolNames().sort(), ["codemode", "read"]);
  const cliSession = await openSession({ tools: ["codemode"] });
  assert.deepEqual(cliSession.getActiveToolNames(), ["codemode"]);

  session.setActiveToolsByName(["codemode", "read", "write", "edit"]);
  provider.setResponses([
    fauxAssistantMessage(fauxToolCall("codemode", { code: `
      const written = await tools.write({ files: [{ path: "file.txt", content: "before" }] });
      const page = await tools.read({ path: "file.txt", structured: true });
      if (!written.ok || !page.ok) throw new Error("Write or read failed");
      const path = written.files[0].path;
      const edited = await tools.edit({ edits: [
        { path, old_text: page.text, new_text: "during", match_at: { line: page.start_line } },
      ] });
      const failed = await tools.edit({ edits: [{ path, old_text: page.text, new_text: "ignored" }] });
      if (!edited.ok || failed.ok !== false) throw new Error("Unexpected edit results");
      const legacy = await tools.edit({ path, edits: [{ oldText: "during", newText: "after" }] });
      text({ action: written.files[0].action, edited: edited.files[0].path, code: failed.code, legacy: typeof legacy });
    ` }), { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  await session.prompt("Run the file tool script");
  const result = session.messages.findLast(({ role, toolName }) => role === "toolResult" && toolName === "codemode");
  assert.ok(result);
  const output = result.content.map(({ text }) => text ?? "").join("\n");
  assert.equal(result.isError, false, output);
  assert.ok(output.includes(JSON.stringify({
    action: "created", edited: "file.txt", code: "no_match", legacy: "string",
  })), output);
  assert.deepEqual(result.details.calls.map(({ name, status }) => [name, status]), [
    ["write", "ok"], ["read", "ok"], ["edit", "ok"], ["edit", "error"], ["edit", "ok"],
  ]);
  assert.equal(await readFile(join(cwd, "file.txt"), "utf8"), "after");
  assert.deepEqual(errors, []);
});

test("one-file edit uses literal text and preserves line endings", async (t) => {
  const { ctx, cwd, put, read, tool } = await setup(t);
  const editor = tool("edit");
  const path = "literal.txt";
  const original = "a text\r\n[a].*\r\nkeep\r\n";
  await put(path, original);
  for (const old_text of ["^a text", "[a].*\nkeep"]) {
    const input = { edits: [replacement(path, old_text, "wrong")] };
    failure(await execute(editor, accepted(editor, input), ctx), "no_match");
  }
  const absolute = { edits: [replacement(join(cwd, path), "[a].*", "wrong")] };
  failure(await execute(editor, accepted(editor, absolute), ctx), "invalid_path");
  assert.equal(await read(path), original);
  const input = { edits: [replacement(path, "[a].*\r\n", "")] };
  const [file] = success(await execute(editor, accepted(editor, input), ctx));
  assert.equal(file.path, path);
  assert.equal(await read(path), "a text\r\nkeep\r\n");
});

test("batch edit uses original coordinates and does not republish unchanged files", async (t) => {
  const { ctx, cwd, read, put, tool } = await setup(t);
  const editor = tool("edit");
  await put("a.txt", "alpha\r\nbeta\r\n");
  await put("b.txt", "gamma\n");
  await put("unchanged.txt", "keep\n");
  const unchangedPath = join(cwd, "unchanged.txt");
  const before = await stat(unchangedPath, { bigint: true });
  const input = {
    edits: [
      replacement("a.txt", "alpha", "inserted\r\nbeta"),
      replacement("b.txt", "gamma", "delta"),
      replacement("a.txt", "beta", "longer replacement", { line: 2, column: 1 }),
      replacement("unchanged.txt", "keep", "keep"),
    ],
  };
  assert.deepEqual(accepted(editor, input), input);
  const result = await execute(editor, input, ctx);
  const files = success(result);
  assert.ok(Check(editor.outputSchema, result.structuredContent));
  assert.deepEqual(files.map(({ path }) => path), ["a.txt", "b.txt"]);
  for (const [index, removed, added] of [[0, "alpha", "longer replacement"], [1, "gamma", "delta"]]) {
    const { diff, truncated } = files[index];
    assert.ok(diff.includes(removed));
    assert.ok(diff.includes(added));
    assert.equal(truncated, false);
  }
  assert.equal(await read("a.txt"), "inserted\r\nbeta\r\nlonger replacement\r\n");
  assert.equal(await read("b.txt"), "delta\n");
  assert.equal(await read("unchanged.txt"), "keep\n");
  const after = await stat(unchangedPath, { bigint: true });
  assert.deepEqual([after.ino, after.mtimeNs, after.ctimeNs], [before.ino, before.mtimeNs, before.ctimeNs]);
});

test("batch edit bounds the reported diff without truncating the replacement", async (t) => {
  const { ctx, read, put, tool } = await setup(t);
  const original = "a".repeat(20_000);
  const changed = "b".repeat(20_000);
  await put("long-line.txt", original);
  const input = { edits: [replacement("long-line.txt", original, changed)] };
  const [file] = success(await execute(tool("edit"), input, ctx));
  assert.equal(file.path, "long-line.txt");
  assert.equal(file.truncated, true);
  assert.ok(Buffer.byteLength(file.diff) < Buffer.byteLength(changed));
  assert.equal(await read("long-line.txt"), changed);
});

test("ambiguous edit reports overlapping starts and its coordinates can select a match", async (t) => {
  const { ctx, put, read, tool } = await setup(t);
  const editor = tool("edit");
  const source = "\t😀aaaa\r\n\t😀aaaa\r\n";
  await put("repeat.txt", source);
  const entry = replacement("repeat.txt", "aaa", "X");
  const outcome = await execute(editor, { edits: [entry] }, ctx);
  const result = failure(outcome, "ambiguous_match");
  assert.ok(Check(editor.outputSchema, result));
  assert.equal(result.match_count, 4);
  assert.equal(result.path, entry.path);
  assert.deepEqual(result.candidates.map(({ match_at }) => match_at), [
    { line: 1, column: 3 },
    { line: 1, column: 4 },
    { line: 2, column: 3 },
    { line: 2, column: 4 },
  ]);
  const { match_at, nearby } = result.candidates.at(-1);
  assert.ok(nearby.start_line >= 1 && nearby.start_line <= match_at.line);
  assert.ok(nearby.text.includes("😀aaaa"));
  assert.equal(await read("repeat.txt"), source);
  const edits = [{ ...entry, match_at }];
  assert.deepEqual(accepted(editor, { edits }), { edits });
  success(await execute(editor, { edits }, ctx));
  assert.equal(await read("repeat.txt"), "\t😀aaaa\r\n\t😀aX\r\n");

  const lineOnly = { edits: [replacement("repeat.txt", "😀a", "Y", { line: 1 })] };
  success(await execute(editor, accepted(editor, lineOnly), ctx));
  assert.equal(await read("repeat.txt"), "\tYaaa\r\n\t😀aX\r\n");
});

test("batch edit leaves every file unchanged when a later edit has no match or overlaps", async (t) => {
  const { ctx, put, read, tool } = await setup(t);
  const editor = tool("edit");
  await put("first.txt", "original");
  const second = "abcdef\r\nlast";
  await put("second.txt", second);
  const first = replacement("first.txt", "original", "new");
  const cases = [
    ["no_match", [replacement("second.txt", "absent", "X")]],
    ["no_match", [replacement("second.txt", "abcdef\nlast", "X")]],
    ["overlapping_edits", [replacement("second.txt", "abcd", "X"), replacement("second.txt", "cdef", "Y")]],
    ["no_match", [replacement("second.txt", "a", "X", { line: 1, column: 2 })]],
  ];
  for (const [code, edits] of cases) {
    const error = failure(await execute(editor, { edits: [first, ...edits] }, ctx), code);
    assert.equal(error.path, "second.txt");
    assert.equal(error.index, edits.length);
    assert.equal(await read("first.txt"), "original");
    assert.equal(await read("second.txt"), second);
  }
});

test("batch write rejects invalid targets and collisions before creating any parents", async (t) => {
  const { ctx, root, cwd, tool, put, read } = await setup(t);
  const writer = tool("write");
  const outside = join(root, "outside.txt");
  await writeFile(outside, "outside");
  await put("existing.txt", "inside");
  await symlink(outside, join(cwd, "file-link"));
  await symlink(root, join(cwd, "directory-link"));
  const planned = { path: "unmade/first.txt", content: "must not be written" };
  const cases = [
    ["already_exists", { path: "existing.txt", content: "collision" }],
    ["duplicate_target", { path: "./unmade/first.txt", content: "duplicate", overwrite: true }],
    ...[
      outside,
      "../outside.txt",
      "unmade/../existing.txt",
      "file-link",
      "directory-link/outside.txt",
      "unmade/first.txt/child",
    ].map((path) => ["invalid_path", { path, content: "not written", overwrite: true }]),
  ];
  for (const [code, entry] of cases) {
    failure(await execute(writer, { files: [planned, entry] }, ctx), code);
    assert.deepEqual((await readdir(cwd)).sort(), ["directory-link", "existing.txt", "file-link"]);
    assert.equal(await read("existing.txt"), "inside");
    assert.equal(await readFile(outside, "utf8"), "outside");
  }
});

test("batch write rejects hard-linked destinations before writing any file", async (t) => {
  const { ctx, cwd, put, read, tool } = await setup(t);
  await put("existing.txt", "original");
  await link(join(cwd, "existing.txt"), join(cwd, "alias.txt"));
  const files = [
    { path: "unmade/first.txt", content: "new" },
    { path: "existing.txt", content: "second", overwrite: true },
    { path: "alias.txt", content: "third", overwrite: true },
  ];
  const error = failure(await execute(tool("write"), { files }, ctx), "duplicate_target");
  assert.equal(error.path, "alias.txt");
  assert.equal(error.committed, undefined);
  assert.deepEqual((await readdir(cwd)).sort(), ["alias.txt", "existing.txt"]);
  assert.equal(await read("existing.txt"), "original");
  assert.equal(await read("alias.txt"), "original");
});

test("batch write rejects missing case aliases on macOS before creating any output", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const { ctx, cwd, tool } = await setup(t);
  const files = ["unmade/Case.txt", "unmade/case.txt"].map((path) => ({ path, content: "new" }));
  const error = failure(await execute(tool("write"), { files }, ctx), "duplicate_target");
  assert.equal(error.path, files[1].path);
  assert.equal(error.index, 1);
  assert.equal(error.committed, undefined);
  assert.deepEqual(await readdir(cwd), []);
});

test("batch edit rejects symlink components even when the target is inside the directory", async (t) => {
  const { ctx, cwd, tool, put, read } = await setup(t);
  const editor = tool("edit");
  await put("target.txt", "original");
  await symlink("target.txt", join(cwd, "file-link"));
  await symlink(".", join(cwd, "directory-link"));
  for (const path of ["file-link", "directory-link/target.txt"]) {
    failure(await execute(editor, { edits: [replacement(path, "original", "new")] }, ctx), "invalid_path");
    assert.equal(await read("target.txt"), "original");
  }
});

test("batch limits reject too many entries and content over one MiB without mutations", async (t) => {
  const { ctx, cwd, tool, put, read } = await setup(t);
  const writer = tool("write");
  const editor = tool("edit");
  const maxBytes = 1024 * 1024;
  const tooLarge = "é".repeat(maxBytes / 2 + 1);
  const files = Array.from({ length: 33 }, (_, index) => ({ path: `unmade/${index}`, content: "x" }));
  failure(await execute(writer, { files }, ctx), "limit_exceeded");
  failure(await execute(writer, { files: [files[0], { path: "large.txt", content: tooLarge }] }, ctx), "limit_exceeded");
  assert.deepEqual(await readdir(cwd), []);

  await put("small.txt", "small");
  await put("large.txt", tooLarge);
  const first = replacement("small.txt", "small", "new");
  const edits = [first, replacement("large.txt", "é", "X", { line: 1, column: 1 })];
  failure(await execute(editor, { edits }, ctx), "limit_exceeded");
  failure(await execute(editor, { edits: Array(33).fill(first) }, ctx), "limit_exceeded");
  const oversizedResult = { edits: [replacement("small.txt", "small", tooLarge)] };
  failure(await execute(editor, oversizedResult, ctx), "limit_exceeded");
  assert.equal(await read("small.txt"), "small");
  assert.equal(await read("large.txt"), tooLarge);
});

test("malformed or cancelled batches leave the workspace unchanged", async (t) => {
  const { ctx, cwd, put, read, tool } = await setup(t);
  await put("existing.txt", "original");
  const writer = tool("write");
  const editor = tool("edit");
  const create = { path: "unmade/file.txt", content: "new" };
  const change = replacement("existing.txt", "original", "new");
  for (const input of [
    { files: [] },
    { files: [create, { path: "invalid.txt", content: 123 }] },
    { path: "existing.txt", content: "new", files: [create] },
    { path: "existing.txt", content: "new", overwrite: false },
  ]) {
    failure(await execute(writer, input, ctx), "invalid_input");
  }
  for (const input of [
    { edits: [] },
    { edits: [change, replacement("existing.txt", "", "new")] },
    { path: "existing.txt", edits: [change] },
    { path: "existing.txt", edits: [{ oldText: "original", newText: "new", match_at: { line: 2 } }] },
  ]) {
    failure(await execute(editor, input, ctx), "invalid_input");
  }
  failure(await execute(writer, { files: [create] }, ctx, AbortSignal.abort()), "cancelled");
  assert.deepEqual(await readdir(cwd), ["existing.txt"]);
  assert.equal(await read("existing.txt"), "original");
});

test("malformed workspace input cannot fall back to legacy mutations", async (t) => {
  const { ctx, put, read, tool } = await setup(t);
  const path = "existing.txt";
  await put(path, "original");
  const oldEdit = { oldText: "original", newText: "legacy" };
  const exact = replacement(path, "original", "workspace");
  for (const [name, input] of [
    ["write", { path, content: "legacy", files: { path, content: "workspace" } }],
    ["write", { path, content: "legacy", files: '[{"path":' }],
    ["write", { path, content: "legacy", file: { path, content: "workspace" } }],
    ["write", { files: [{ path, overwrite: true }] }],
    ["write", { files: [{ path, content: 123, overwrite: true }] }],
    ["edit", { path, ...oldEdit, edits: exact }],
    ["edit", { path, ...oldEdit, edits: JSON.stringify(exact) }],
    ["edit", { path, ...oldEdit, edits: '[{"path":' }],
    ["edit", { path, edits: [oldEdit, exact] }],
    ["edit", { path, edits: [{ ...oldEdit, ...exact }] }],
    ["edit", { edits: [{ ...exact, ...oldEdit }] }],
    ["edit", { edits: [{ ...exact, match_at: { line: "1" } }] }],
    ["edit", { edits: [{ path, old_text: "original" }] }],
    ["edit", { edits: exact }],
  ]) {
    const definition = tool(name);
    assert.throws(() => accepted(definition, input));
    failure(await execute(definition, input, ctx), "invalid_input");
    assert.equal(await read(path), "original");
  }
});

test("a commit conflict preserves external changes and reports only files already committed", async (t) => {
  const cwd = await tempDirectory(t);
  // Change a target after its snapshot without depending on commit timing.
  const cases = [
    { existed: true, noClobber: false, code: "file_changed" },
    { existed: false, noClobber: false, code: "file_changed" },
    { existed: false, noClobber: true, code: "already_exists" },
  ];
  for (const { existed, noClobber, code } of cases) {
    const entries = ["z-first.txt", "b-conflict.txt", "a-last.txt"].map((path, index) => ({ path, index }));
    const conflict = join(cwd, entries[1].path);
    if (existed) await writeFile(conflict, "old");
    await assert.rejects(
      runFileMutationBatch(cwd, entries, undefined, async (targets) => {
        const files = await Promise.all(targets.map(async (target) => ({
          target,
          original: await readFileSnapshot(target, undefined, !noClobber),
          text: "planned",
          noClobber,
        })));
        await writeFile(conflict, "external change");
        return { files, result: null };
      }),
      (error) => {
        assert.equal(error.detail.code, code);
        assert.equal(error.detail.path, entries[1].path);
        assert.equal(error.detail.index, entries[1].index);
        assert.deepEqual(error.detail.committed, [entries[0].path]);
        return true;
      },
    );
    assert.equal(await readFile(join(cwd, entries[0].path), "utf8"), "planned");
    assert.equal(await readFile(conflict, "utf8"), "external change");
    assert.deepEqual((await readdir(cwd)).sort(), [entries[1].path, entries[0].path]);
    for (const { path } of entries.slice(0, 2)) await rm(join(cwd, path));
  }
});
