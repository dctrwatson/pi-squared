import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { createBashTool, createReadTool, createWriteTool } from "@earendil-works/pi-coding-agent";
import { createAgentToolsExtension } from "../../extensions/agent-tools/index.ts";
import { createInteractiveShellHandler } from "../../extensions/interactive-shell.ts";
import { getWorkingDirectory, withWorkingDirectory } from "../../extensions/shared/working-directory.ts";
import workingDirectory from "../../extensions/working-directory.ts";

async function setup(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-cwd-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktree = join(root, "work tree's directory");
  await mkdir(worktree);
  let branch = [];
  const hooks = new Map();
  const tools = new Map();
  const commands = new Map();
  const statuses = new Map();
  const notices = [];
  const ctx = {
    cwd: root,
    hasUI: true,
    mode: "rpc",
    sessionManager: { getBranch: () => branch },
    ui: {
      setStatus: (key, value) => statuses.set(key, value),
      notify: (...args) => notices.push(args),
    },
    waitForIdle: async () => {},
  };
  const pi = {
    on: (event, handler) => { hooks.set(event, handler); },
    registerTool: (tool) => tools.set(tool.name, tool),
    registerCommand: (name, command) => commands.set(name, command),
    appendEntry: (customType, data) => branch.push({ type: "custom", customType, data }),
    getAllTools: () => [...tools.values()],
    getSettings: () => ({}),
  };
  workingDirectory(pi);
  const select = (path) => tools.get("set_working_directory").execute("switch", { path }, undefined, undefined, ctx);
  const patch = (toolName, input) => {
    hooks.get("tool_call")({ toolName, input }, ctx);
    return input;
  };
  return { root, worktree, pi, ctx, hooks, tools, commands, statuses, notices, select, patch,
    branch: () => branch, restore: (entries) => { branch = entries; } };
}

test("selection is explicit, canonical, branch-local, and survives a new extension instance", async (t) => {
  const s = await setup(t);
  assert.equal(getWorkingDirectory(s.ctx), s.root);
  const alias = join(s.root, "alias");
  await symlink(s.worktree, alias);
  const selected = await s.select("alias");
  assert.equal(selected.details.cwd, s.worktree);
  assert.equal(getWorkingDirectory(s.ctx), s.worktree);
  assert.ok([...s.statuses.values()].some((value) => value.includes(s.worktree)));
  assert.equal(s.tools.get("set_working_directory").executionMode, "sequential");
  assert.equal(s.tools.get("set_working_directory").exposure, "model-only");
  workingDirectory(s.pi);
  s.hooks.get("session_start")({}, s.ctx);
  assert.equal(getWorkingDirectory(s.ctx), s.worktree);
  const branch = s.branch();
  s.restore([]);
  s.hooks.get("session_tree")({}, s.ctx);
  assert.equal(getWorkingDirectory(s.ctx), s.root);
  s.restore(branch);
  const event = { systemPromptOptions: { cwd: s.root } };
  s.hooks.get("before_agent_start")(event, s.ctx);
  assert.equal(event.systemPromptOptions.cwd, s.worktree);
});

test("directory status is hidden at launch and cleared when the original directory is restored", async (t) => {
  const s = await setup(t);
  s.hooks.get("session_start")({}, s.ctx);
  assert.equal(s.statuses.get("working-directory"), undefined);
  await s.select(s.worktree);
  assert.ok(s.statuses.get("working-directory").endsWith(s.worktree));
  await s.select(s.root);
  assert.equal(s.statuses.get("working-directory"), undefined);
  await s.select(s.worktree);
  s.restore([]);
  s.hooks.get("session_tree")({}, s.ctx);
  assert.equal(s.statuses.get("working-directory"), undefined);
});

test("directory status shortens the home prefix and escapes control characters", async (t) => {
  const s = await setup(t);
  const restoreStatus = (cwd) => {
    s.restore([{ type: "custom", customType: "session-working-directory", data: { cwd } }]);
    s.hooks.get("session_start")({}, s.ctx);
    return s.statuses.get("working-directory");
  };
  // These path forms are documented display contracts, not status-label wording.
  assert.ok(restoreStatus(join(homedir(), "worktree")).endsWith("~/worktree"));
  const unsafePath = join(s.root, "line\nbreak\x1b");
  const status = restoreStatus(unsafePath);
  assert.ok(status.endsWith(JSON.stringify(unsafePath)));
  assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(status), false);
});

test("invalid selections do not change the directory; a deleted selection does not fall back", async (t) => {
  const s = await setup(t);
  await s.select(s.worktree);
  await writeFile(join(s.root, "file"), "not a directory");
  for (const value of ["", "\0", join(s.root, "missing"), join(s.root, "file")]) {
    await assert.rejects(s.select(value));
    assert.equal(getWorkingDirectory(s.ctx), s.worktree);
  }
  await rm(s.worktree, { recursive: true });
  assert.equal(getWorkingDirectory(s.ctx), s.worktree);
  const result = s.hooks.get("user_bash")({ command: "pwd", cwd: s.root }, s.ctx);
  await assert.rejects(result.operations.exec("pwd", s.root, { onData() {} }));
});

test("native file tools and native Bash execute in the selection, including quoted paths", async (t) => {
  const s = await setup(t);
  await s.select(s.worktree);
  const writer = createWriteTool(s.root);
  await writer.execute("write", s.patch("write", { path: "file.txt", content: "selected" }));
  assert.equal(await readFile(join(s.worktree, "file.txt"), "utf8"), "selected");
  const reader = createReadTool(s.root);
  const result = await reader.execute("read", s.patch("read", { path: "file.txt" }));
  assert.equal(result.content[0].text, "selected"); // File contents must be delivered without changes.
  const bash = createBashTool(s.root);
  s.tools.set("bash", bash);
  const shell = await bash.execute("bash", s.patch("bash", { command: "pwd" }));
  assert.equal(shell.content[0].text.trim(), s.worktree);
  for (const name of ["read", "write", "edit", "find", "grep", "ls"]) {
    assert.equal(s.patch(name, { path: "relative" }).path, join(s.worktree, "relative"));
    assert.equal(s.patch(name, { path: s.root }).path, s.root);
  }
  assert.equal(s.patch("find", {}).path, s.worktree);
  assert.equal(s.patch("grep", {}).path, s.worktree);
  for (const name of ["git", "gh", "launch_pi", "create_workspace"]) {
    assert.equal(s.patch(name, {}).cwd, s.worktree);
    assert.equal(s.patch(name, { cwd: "child" }).cwd, join(s.worktree, "child"));
    assert.equal(s.patch(name, { cwd: s.root }).cwd, s.root);
  }
});

test("agent tools receive the selected context and explicit cwd arguments still take precedence", async (t) => {
  const s = await setup(t);
  createAgentToolsExtension(["read"])(s.pi);
  await writeFile(join(s.root, "file.txt"), "original");
  await writeFile(join(s.worktree, "file.txt"), "selected");
  await s.select(s.worktree);
  const result = await s.tools.get("read").execute("read", { path: "file.txt" }, undefined, undefined, s.ctx);
  assert.ok(result.content.some((content) => content.text?.includes("selected")));
  assert.ok(!result.content.some((content) => content.text?.includes("original")));
  let received;
  const executeTool = async () => ({});
  Object.defineProperty(s.ctx, "executeTool", { value: executeTool });
  const tools = [];
  Object.defineProperty(s.ctx, "tools", { get: () => tools });
  withWorkingDirectory(s.pi).registerTool({
    name: "context_probe", execute: async (...args) => { received = args[4]; },
  });
  await s.tools.get("context_probe").execute("probe", {}, undefined, undefined, s.ctx);
  assert.equal(received.cwd, s.worktree);
  assert.equal(received.executeTool, executeTool);
  assert.equal(received.tools, tools);
  assert.equal(s.ctx.cwd, s.root);
  s.tools.set("bash", { name: "bash", parameters: { properties: { cwd: {} } } });
  assert.equal(s.patch("bash", { command: "pwd" }).cwd, s.worktree);
  assert.equal(s.patch("bash", { command: "pwd", cwd: s.root }).cwd, s.root);
});

test("captured ! and !! commands execute in the selection outside TUI mode", async (t) => {
  const s = await setup(t);
  await s.select(s.worktree);
  for (const excludeFromContext of [false, true]) {
    const result = s.hooks.get("user_bash")({ command: "pwd", cwd: s.root, excludeFromContext }, s.ctx);
    let output = "";
    const status = await result.operations.exec("pwd", s.root, { onData: (data) => { output += data; } });
    assert.equal(status.exitCode, 0);
    assert.equal(output.trim(), s.worktree);
  }
});

test("captured commands retain the configured shell, including home paths and file URLs", async (t) => {
  const s = await setup(t);
  await s.select(s.worktree);
  const shell = join(s.root, "configured-shell");
  await writeFile(shell, '#!/usr/bin/env bash\nprintf "configured-shell\\n"\nexec /usr/bin/env bash "$@"\n', { mode: 0o755 });
  for (const shellPath of [shell, `~/${relative(homedir(), shell)}`, pathToFileURL(shell).href]) {
    s.pi.getSettings = () => ({ shellPath });
    const result = s.hooks.get("user_bash")({ command: "pwd", cwd: s.root }, s.ctx);
    let output = "";
    const status = await result.operations.exec("pwd", s.root, { onData: (data) => { output += data; } });
    assert.equal(status.exitCode, 0);
    // The shell marker and pwd output must reach the user without changes.
    assert.equal(output, `configured-shell\n${s.worktree}\n`);
  }
});

test("interactive !! commands use the selection without a load-order dependency", async (t) => {
  const s = await setup(t);
  await s.select(s.worktree);
  let spawned;
  const handler = createInteractiveShellHandler({
    spawn: (_shell, _args, options) => { spawned = options.cwd; return { status: 0, signal: null }; },
    writeTerminal() {}, now: (() => { let n = 0; return () => n++ * 1000; })(),
  });
  const ctx = { ...s.ctx, mode: "tui", ui: { ...s.ctx.ui, custom: async (factory) => {
    let result;
    factory({ stop() {}, start() {}, requestRender() {} }, {}, {}, (value) => { result = value; });
    return result;
  } } };
  await handler({ command: "pwd", cwd: s.root, excludeFromContext: true }, ctx);
  assert.equal(spawned, s.worktree);
});

test("/cwd waits for idle, shows the directory, and changes paths without shell parsing", async (t) => {
  const s = await setup(t);
  let waited = false;
  s.ctx.waitForIdle = async () => { waited = true; };
  await s.commands.get("cwd").handler(s.worktree, s.ctx);
  assert.equal(waited, true);
  assert.equal(getWorkingDirectory(s.ctx), s.worktree);
  const entries = s.branch().length;
  await s.commands.get("cwd").handler("", s.ctx);
  assert.equal(s.branch().length, entries);
  await s.commands.get("cwd").handler("/no/such/directory", s.ctx);
  assert.equal(s.notices.at(-1)[1], "error");
  assert.equal(getWorkingDirectory(s.ctx), s.worktree);
});
