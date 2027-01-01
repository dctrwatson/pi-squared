import { link, symlink } from "node:fs/promises";
import { createEventBus } from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/event-bus.js";
import { createAgentToolsExtension } from "../../extensions/agent-tools/index.ts";
import {
  test, assert, dirname, join, readFile, realpath, rm, writeFile,
  FakeSessions, git, repository, removeRepository, switcher, WorkspaceService, workspaceExtension,
} from "./workspace-test-support.mjs";

async function setup(t, linked = false) {
  const root = await repository();
  t.after(() => removeRepository(root));
  const external = linked ? join(root, "external pm") : undefined;
  if (external) git(root, "init", "--quiet", external);
  const service = new WorkspaceService(root, { sessions: new FakeSessions(root) });
  const { record } = await service.create({ branch: "feature", parallel: true, pm: external }, {
    parallel: true, switchSession: switcher([]),
  });
  const cwd = record.cwd;
  const alias = join(dirname(cwd), "pm");
  const pm = external ?? alias;
  const events = createEventBus();
  const tools = new Map();
  createAgentToolsExtension(["edit", "write"])({
    events: { emit: events.emit, on: events.on },
    on() {},
    registerTool: (tool) => tools.set(tool.name, tool),
  });
  const handlers = new Map();
  workspaceExtension({
    events: { emit: events.emit, on: events.on },
    registerCommand() {},
    on: (event, handler) => handlers.set(event, handler),
    appendEntry() {},
    setSessionName() {},
  });

  const ctx = {
    cwd,
    sessionManager: {
      getSessionFile: () => record.session,
      getSessionName: () => undefined,
      getEntries: () => [],
    },
    ui: { notify: () => {} },
    shutdown: () => assert.fail("Unexpected workspace shutdown"),
  };
  return {
    root, cwd, ctx, alias, pm,
    start: async () => handlers.get("session_start")({ reason: "startup" }, ctx),
    shutdown: async () => handlers.get("session_shutdown")({ reason: "quit" }, ctx),
    prompt(cwd) {
      const systemPromptOptions = { cwd, sections: {} };
      handlers.get("before_agent_start")({ systemPromptOptions }, { ...ctx, cwd });
      return systemPromptOptions.sections.workspace;
    },
    run: async (name, input, context = ctx) => {
      const tool = tools.get(name);
      const result = await tool.execute("batch", tool.prepareArguments(input), undefined, undefined, context);
      assert.equal(!!result.isError, !result.structuredContent.ok);
      return result.structuredContent;
    },
  };
}

for (const linked of [false, true]) {
  test(`PM batches work in an active managed workspace (${linked ? "linked" : "local"} PM)`, async (t) => {
    const { root, cwd, pm, start, run, prompt } = await setup(t, linked);
    await start();
    // The prompt must supply the canonical PM path even when the turn uses a different cwd.
    const canonicalPm = JSON.stringify(await realpath(pm));
    assert.ok(prompt(cwd).includes(canonicalPm));
    assert.ok(prompt(root).includes(canonicalPm));
    const files = [
      { path: "source.txt", content: "source before\n" },
      { path: "../pm/plans/task.txt", content: "PM before\n" },
    ];
    assert.deepEqual(await run("write", { files }), {
      ok: true, files: files.map(({ path }) => ({ path, action: "created" })),
    });
    const edits = files.map(({ path, content }) => ({
      path, old_text: content, new_text: content.replace("before", "after"),
    }));
    const edited = await run("edit", { edits });
    assert.equal(edited.ok, true);
    assert.deepEqual(edited.files.map(({ path }) => path), files.map(({ path }) => path));
    assert.match(edited.files[1].diff, /^--- \.\.\/pm\/plans\/task\.txt\n/);
    assert.equal(await readFile(join(cwd, "source.txt"), "utf8"), "source after\n");
    assert.equal(await readFile(join(pm, "plans", "task.txt"), "utf8"), "PM after\n");

    const change = { path: files[1].path, content: "replacement\n" };
    assert.equal((await run("write", { files: [change] })).code, "already_exists");
    assert.deepEqual(await run("write", { files: [{ ...change, overwrite: true }] }), {
      ok: true, files: [{ path: change.path, action: "replaced" }],
    });
  });
}

test("PM paths require the active session and its source working directory", async (t) => {
  const { root, ctx, pm, start, shutdown, run } = await setup(t);
  const files = [{ path: "../pm/task.txt", content: "test" }];
  const invalid = async (context) => assert.equal((await run("write", { files }, context)).code, "invalid_path");
  await invalid(ctx);
  await start();
  await invalid({ ...ctx, sessionManager: { getSessionFile: () => join(root, "other.jsonl") } });
  await invalid({ ...ctx, sessionManager: {
    ...ctx.sessionManager,
    getBranch: () => [{ type: "custom", customType: "session-working-directory", data: { cwd: root } }],
  } });
  await shutdown();
  await invalid(ctx);
  await start(); // A saved binding without the lease does not activate PM.
  await invalid(ctx);
  await assert.rejects(readFile(join(pm, "task.txt")), { code: "ENOENT" });
});

test("PM batches reject traversal, nested symlinks, and cross-root aliases without writing", async (t) => {
  const { cwd, pm, run, start } = await setup(t);
  await start();
  await writeFile(join(cwd, "old.txt"), "original");
  await link(join(cwd, "old.txt"), join(pm, "hardlink.txt"));
  await symlink(join(cwd, "old.txt"), join(pm, "file-link"));
  await symlink(cwd, join(pm, "directory-link"));
  const first = { path: "unmade/first.txt", content: "must not be written" };
  for (const path of ["../another/file.txt", "../pm/../src/old.txt", "../pm/file-link", "../pm/directory-link/old.txt", join(pm, "abs.txt")]) {
    const result = await run("write", { files: [first, { path, content: "wrong", overwrite: true }] });
    assert.equal(result.code, "invalid_path", path);
    assert.equal(result.path, path);
  }
  const result = await run("write", { files: [
    { path: "old.txt", content: "new", overwrite: true },
    { path: "../pm/hardlink.txt", content: "new", overwrite: true },
  ] });
  assert.equal(result.code, "duplicate_target");
  await assert.rejects(readFile(join(cwd, first.path)), { code: "ENOENT" });
  assert.equal(await readFile(join(cwd, "old.txt"), "utf8"), "original");
});

test("PM batches do not follow a changed PM link", async (t) => {
  const { root, alias, pm, start, run } = await setup(t, true);
  await start();
  const other = join(root, "other pm");
  git(root, "init", "--quiet", other);
  const input = { files: [{ path: "../pm/task.txt", content: "wrong" }] };
  await rm(alias);
  await symlink(other, alias);
  assert.equal((await run("write", input)).code, "file_changed");
  for (const directory of [pm, other]) await assert.rejects(readFile(join(directory, "task.txt")), { code: "ENOENT" });
});
