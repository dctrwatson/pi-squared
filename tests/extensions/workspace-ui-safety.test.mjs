import { readdir } from "node:fs/promises";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { WORKSPACE_LINK_PR_TOOL } from "../../extensions/workspace/index.ts";
import {
  assert, FakeSessions, git, handleWorkspace, join, picker, PiSessionStore, readFile, realpath,
  removeRepository, repository, switcher, test, workspaceExtension, WorkspaceService, writeFile,
} from "./workspace-test-support.mjs";

function register(createService) {
  const handlers = new Map();
  const commands = new Map();
  const tools = new Map();
  const changes = [];
  workspaceExtension({
    on: (event, handler) => handlers.set(event, handler),
    registerCommand: (name, command) => commands.set(name, command),
    registerTool: (tool) => tools.set(tool.name, tool),
    appendEntry: (...args) => changes.push(args),
    setSessionName: (name) => changes.push(name),
  }, { createService });
  return { handlers, commands, tools, changes };
}

const commandCases = [
  ["branch target", "branch:topic", {}, "activate"],
  ["PR target", "#42", {}, "activate"],
  ["current branch promotion", "--worktree", {}, "activate"],
  ["session replacement", "new", {}, "replaceCurrentSession"],
  ["explicit branch creation", "new topic --no-worktree", {}, "create"],
  ["picker selection", "", { select: (_title, options) => options[0] }, "activate"],
  ["picker promotion", "", { select: () => "Promote current workspace…" }, "activate"],
  ["picker creation", "", { select: () => "New workspace…", input: () => "topic" }, "create"],
];

for (const [name, args, ui, mutation] of commandCases) {
  test(`${name} waits once before ${mutation}`, async () => {
    const waiting = Promise.withResolvers();
    const turn = Promise.withResolvers();
    const changes = [];
    let idle = false;
    let waits = 0;
    const ctx = {
      mode: "tui",
      cwd: "/repo",
      sessionManager: { getSessionFile: () => "/sessions/current.jsonl" },
      isIdle: () => idle,
      waitForIdle: () => { waits++; waiting.resolve(); return turn.promise; },
      ui: { notify: (message, level) => assert.notEqual(level, "error", message), ...ui },
    };
    const service = {
      list: async () => [{ record: { branch: "topic" }, active: false, stale: false }],
      git: { branch: async () => { assert.ok(idle); return "topic"; } },
      activate: async (_target, options) => {
        assert.equal(options.currentSession, ctx.sessionManager.getSessionFile());
        changes.push("activate");
      },
      replaceCurrentSession: async () => changes.push("replaceCurrentSession"),
      create: async () => changes.push("create"),
    };
    const command = handleWorkspace(args, ctx, service);
    await Promise.race([waiting.promise, command]);
    assert.equal(waits, 1);
    assert.deepEqual(changes, []);
    idle = true;
    turn.resolve();
    await command;
    assert.equal(waits, 1);
    assert.deepEqual(changes, [mutation]);
  });
}

for (const changed of ["session", "idle"]) {
  test(`a picker selection cannot mutate the workspace if the ${changed} changes during the idle wait`, async () => {
    let file = "/sessions/current.jsonl";
    let idle = false;
    let waits = 0;
    const notices = [];
    let mutations = 0;
    const service = {
      list: async () => [{ record: { branch: "topic" }, active: false, stale: true }],
      repair: () => mutations++,
      activate: () => mutations++,
    };
    const ctx = {
      mode: "tui",
      cwd: "/repo",
      sessionManager: { getSessionFile: () => file },
      isIdle: () => idle,
      async waitForIdle() {
        waits++;
        if (changed === "session") { file = "/sessions/replacement.jsonl"; idle = true; }
      },
      ui: { select: (_title, options) => options[0], confirm: () => true, notify: (...args) => notices.push(args) },
    };
    await handleWorkspace("", ctx, service);
    assert.equal(waits, 1);
    assert.equal(notices.length, 1);
    assert.equal(notices[0][1], "error");
    assert.equal(mutations, 0);
  });
}

test("a new turn during lock acquisition prevents a checkout even before the session switch", async (t) => {
  const root = await repository();
  t.after(() => removeRepository(root));
  git(root, "branch", "other");
  const service = new WorkspaceService(root);
  let idle = true;
  const refresh = service.git.worktrees.bind(service.git);
  t.mock.method(service.git, "worktrees", async () => {
    idle = false;
    return refresh();
  });
  const checkout = t.mock.method(service.git, "checkout");
  const errors = [];
  await handleWorkspace("other", {
    mode: "tui", cwd: root, sessionManager: { getSessionFile: () => undefined },
    isIdle: () => idle, waitForIdle: async () => {}, switchSession: assert.fail,
    ui: { notify: (_message, level) => errors.push(level) },
  }, service);
  assert.deepEqual(errors, ["error"]);
  assert.equal(checkout.mock.callCount(), 0);
  assert.equal(await (await service.state()).getWorkspace("other"), undefined);
});

test("PR divergence cannot update a workspace if a turn starts during confirmation", async () => {
  let idle = true;
  let waits = 0;
  let changed = false;
  const notices = [];
  await handleWorkspace("#42", {
    mode: "tui",
    cwd: "/repo",
    sessionManager: { getSessionFile: () => "/sessions/current.jsonl" },
    isIdle: () => idle,
    async waitForIdle() { waits++; },
    ui: {
      select: (_title, choices) => choices.at(-2),
      confirm() { idle = false; return true; },
      notify: (...args) => notices.push(args),
    },
  }, {
    async activate(_target, options) {
      await options.resolvePullRequestDivergence({ branch: "topic", canFastForward: false });
      changed = true;
    },
  });
  assert.equal(waits, 1);
  assert.equal(changed, false);
  assert.equal(notices[0][1], "error");
});

test("a cancelled picker does not wait for an active turn", async () => {
  await picker({ list: async () => [] }, { ui: { select: () => undefined }, waitForIdle: assert.fail });
});

test("checkout setup errors do not stop a plain session or activate workspace features", async () => {
  for (const createService of [
    () => { throw new Error("service unavailable"); },
    () => ({ git: { tryRun: () => ({ ok: true, stdout: "true" }) }, state: async () => { throw new Error("state unavailable"); } }),
  ]) {
    const { handlers, changes, tools } = register(createService);
    const notifications = [];
    await handlers.get("session_start")({ reason: "startup" }, {
      cwd: "/repo", sessionManager: { getSessionFile: () => "/sessions/plain.jsonl" },
      ui: { notify: (...args) => notifications.push(args) }, shutdown: assert.fail,
    });
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0][1], "warning");
    assert.deepEqual(changes, []);
    assert.equal(tools.get(WORKSPACE_LINK_PR_TOOL).exposure, "hidden");
  }
});

test("completion loads only the required candidates and refreshes after a command or external changes", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let branches = ["main"];
  const reads = [];
  const { commands } = register(() => ({
    git: {
      async localBranches() { reads.push("branches"); return branches; },
      async localRefs() { reads.push("refs"); return ["tag"]; },
    },
    async state() {
      return {
        prKey: (branch) => branch,
        async readWorkspaceConfig() {
          reads.push("config");
          return {
            sessionBranches: ["main", "with-pr"],
            getAll: (branch) => branch === "with-pr" ? ["https://github.com/org/repo/pull/42"] : [],
          };
        },
        async getWorkspaceSnapshot(branch) {
          reads.push(branch);
          return { record: { prs: [{ number: 42 }] } };
        },
      };
    },
    async create() { branches = [...branches, "topic"]; },
  }));
  const list = async (prefix, alias = "ws") =>
    (await commands.get(alias).getArgumentCompletions(prefix))?.map(({ value }) => value) ?? [];
  assert.deepEqual(await list("describe --na"), ["describe --name"]);
  assert.deepEqual(await list("new topic --name "), []);
  assert.deepEqual(reads, []);
  assert.deepEqual(await list("describe m"), ["describe main"]);
  assert.deepEqual(await list("branch:m", "workspace"), ["branch:main"]);
  assert.deepEqual(reads, ["branches"]);
  assert.deepEqual(await list("new topic --from t"), ["new topic --from tag"]);
  assert.deepEqual(reads, ["branches", "refs"]);
  assert.deepEqual(await list("#4"), ["#42"]);
  assert.deepEqual(await list("#42 "), ["#42 --worktree"]);
  assert.deepEqual(reads, ["branches", "refs", "config", "with-pr"]);
  await commands.get("ws").handler("new topic", {
    mode: "tui", cwd: "/repo", sessionManager: { getSessionFile: () => undefined },
    isIdle: () => true, waitForIdle: async () => {}, ui: { notify: assert.fail },
  });
  assert.deepEqual(await list("top"), ["topic"]);
  assert.deepEqual(reads, ["branches", "refs", "config", "with-pr", "branches"]);
  branches = ["other"];
  now += 60_000;
  assert.deepEqual(await list("oth"), ["other"]);
});

async function managedWorkspace(t) {
  const root = await realpath(await repository());
  t.after(() => removeRepository(root));
  const service = new WorkspaceService(root, { sessions: new FakeSessions(root) });
  const { record } = await service.create({ branch: "topic", parallel: true }, {
    parallel: true, switchSession: switcher([]),
  });
  const state = await service.state();
  return { root, record, state };
}

function startupContext(record) {
  return {
    cwd: record.cwd,
    sessionManager: {
      getSessionFile: () => record.session,
      getSessionName: () => "Custom",
      getEntries: () => [],
    },
    ui: { notify() {} },
    shutdown: assert.fail,
  };
}

for (const invalid of [{ version: 9 }, { branch: "main" }]) {
  test(`startup fails closed for an owned lease with invalid ${Object.keys(invalid)[0]}`, async (t) => {
    const { record, state } = await managedWorkspace(t);
    const lease = { ...(await state.readLease(record.session)), ...invalid };
    await writeFile(state.leasePath(record.session), JSON.stringify(lease));
    const { handlers, changes, tools } = register();
    let shutdowns = 0;
    await handlers.get("session_start")({ reason: "startup" }, {
      ...startupContext(record), shutdown: () => shutdowns++,
    });
    assert.equal(shutdowns, 1);
    assert.deepEqual(changes, []);
    assert.equal(tools.get(WORKSPACE_LINK_PR_TOOL).exposure, "hidden");
    assert.deepEqual(JSON.parse(await readFile(state.leasePath(record.session), "utf8")), lease);
  });
}

test("a live branch rename keeps the leased session and PM on reload", async (t) => {
  const { record, state } = await managedWorkspace(t);
  const ctx = startupContext(record);
  const oldExtension = register();
  await oldExtension.handlers.get("session_start")({ reason: "startup" }, ctx);
  const before = await state.readLease(record.session);
  git(record.cwd, "branch", "-m", "renamed");
  await oldExtension.handlers.get("session_shutdown")({ reason: "reload" }, ctx);
  const { handlers, changes, tools } = register();
  await handlers.get("session_start")({ reason: "reload" }, ctx);
  const after = await state.readLease(record.session);
  assert.deepEqual(after, { ...before, branch: "renamed", updatedAt: after.updatedAt });
  assert.equal((await state.getWorkspace("renamed")).session, record.session);
  assert.equal(changes.at(-1)[1].branch, "renamed");
  assert.equal(tools.get(WORKSPACE_LINK_PR_TOOL).exposure, "direct");
  assert.equal(handlers.get("resources_discover")().skillPaths.length, 1);
  await handlers.get("session_shutdown")({ reason: "quit" }, ctx);
  assert.equal(await state.readLease(record.session), undefined);
});

test("an invalid lease blocks only the affected checkout when its session is readable", async (t) => {
  const { root, record, state } = await managedWorkspace(t);
  const service = new WorkspaceService(root);
  const options = { parallel: false, switchSession: switcher([]) };
  const primary = await service.activate({ type: "current" }, options);
  await state.releaseLease(primary.record);
  const path = state.leasePath(record.session);
  await writeFile(path, "");
  for (const forPicker of [true, false]) {
    const list = await service.list({ forPicker });
    assert.ok(list.find((row) => row.record.branch === record.branch).leaseError.includes(path));
    assert.equal(list.find((row) => row.record.branch === "main").leaseError, undefined);
  }
  await assert.rejects(service.activate({ type: "branch", branch: record.branch }, options));
  assert.equal((await service.activate({ type: "current" }, options)).record.session, primary.record.session);
  assert.equal(await readFile(path, "utf8"), "");
});

for (const sameTip of [true, false]) {
  test(`detached reload retains the lease and only enables PM at the leased tip (${sameTip})`, async (t) => {
    const { record, state } = await managedWorkspace(t);
    const ctx = startupContext(record);
    const oldExtension = register();
    await oldExtension.handlers.get("session_start")({ reason: "startup" }, ctx);
    const path = state.leasePath(record.session);
    const lease = await readFile(path, "utf8");
    git(record.cwd, "switch", "--detach");
    if (!sameTip) git(record.cwd, "commit", "--allow-empty", "-m", "detached change");
    await oldExtension.handlers.get("session_shutdown")({ reason: "reload" }, ctx);
    const { handlers, changes, tools } = register();
    await handlers.get("session_start")({ reason: "reload" }, ctx);
    assert.equal(await readFile(path, "utf8"), lease);
    assert.equal(git(record.cwd, "branch", "--show-current"), "");
    assert.deepEqual(changes, []);
    assert.equal(tools.get(WORKSPACE_LINK_PR_TOOL).exposure, "hidden");
    assert.equal(handlers.get("resources_discover")().skillPaths.length, sameTip ? 1 : 0);
    await handlers.get("session_shutdown")({ reason: "quit" }, ctx);
    await assert.rejects(readFile(path), { code: "ENOENT" });
  });
}

test("plain Pi does not continue in a linked checkout without a guard when the lock is unavailable", async (t) => {
  const { record, state } = await managedWorkspace(t);
  await state.releaseLease(record);
  const { handlers } = register();
  let shutdowns = 0;
  await state.withMutationLock(() => handlers.get("session_start")({ reason: "startup" }, {
    ...startupContext(record), shutdown: () => shutdowns++,
  }));
  assert.equal(shutdowns, 1);
  assert.equal(await state.readLease(record.session), undefined);
});

test("plain Pi protects a managed checkout across reload without acquiring its session lease", async (t) => {
  const { record, state } = await managedWorkspace(t);
  await state.releaseLease(record);
  const ctx = startupContext(record);
  const gitDir = git(record.cwd, "rev-parse", "--absolute-git-dir");
  const guards = async () => (await readdir(gitDir)).filter((name) => name.startsWith("pi-workspace-open-"));
  const { handlers } = register();
  await handlers.get("session_start")({ reason: "startup" }, ctx);
  assert.equal((await guards()).length, 1);
  await handlers.get("session_shutdown")({ reason: "reload" }, ctx);
  assert.equal((await guards()).length, 1);
  const reloaded = register();
  await reloaded.handlers.get("session_start")({ reason: "reload" }, ctx);
  assert.equal((await guards()).length, 1);
  assert.equal(await state.readLease(record.session), undefined);
  await reloaded.handlers.get("session_shutdown")({ reason: "quit" }, ctx);
  assert.deepEqual(await guards(), []);
});

test("reselecting the current workspace in the Pi SDK keeps the live runner and its lease", async (t) => {
  const cwd = await realpath(await repository());
  t.after(() => removeRepository(cwd));
  const agentDir = join(cwd, ".git", "sdk-agent");
  const sessions = new PiSessionStore(join(agentDir, "sessions"));
  const createService = (cwd) => new WorkspaceService(cwd, { sessions });
  const service = createService(cwd);
  const state = await service.state();
  const { record } = await service.activate({ type: "current" }, { parallel: false, switchSession: switcher([]) });
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noThemes: true,
    noPromptTemplates: true, noContextFiles: true,
    extensionFactories: [(pi) => workspaceExtension(pi, { createService })],
  });
  await resourceLoader.reload();
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
  });
  const { session } = await createAgentSession({
    cwd, agentDir, resourceLoader, settingsManager, modelRuntime, sessionManager: SessionManager.open(record.session),
  });
  t.after(() => session.dispose());
  const errors = [];
  let shutdowns = 0;
  let switches = 0;
  let waits = 0;
  await session.bindExtensions({
    mode: "tui", onError: (error) => errors.push(error), shutdownHandler: () => shutdowns++,
    commandContextActions: {
      waitForIdle: async () => { waits++; await session.waitForIdle(); },
      switchSession: async () => { switches++; return { cancelled: true }; },
    },
  });
  const runner = session.extensionRunner;
  assert.equal(session.getActiveToolNames().includes(WORKSPACE_LINK_PR_TOOL), true);
  await session.prompt("/ws main");
  assert.equal(waits, 1);
  assert.equal(switches, 0);
  assert.equal(shutdowns, 0);
  assert.deepEqual(errors, []);
  assert.equal(session.extensionRunner, runner);
  assert.equal(session.sessionFile, record.session);
  assert.equal((await state.readLease(record.session))?.pid, process.pid);
  git(cwd, "branch", "-m", "renamed");
  await session.prompt("/ws renamed");
  assert.equal(switches, 0);
  assert.equal(shutdowns, 0);
  assert.deepEqual(errors, []);
  assert.equal((await state.readLease(record.session)).branch, "renamed");
  // The live manager and the saved session must have the same entry and tree leaf.
  const live = session.sessionManager.getEntries().at(-1);
  assert.equal(live.customType, "pi-workspace");
  assert.equal(live.data.branch, "renamed");
  assert.deepEqual(SessionManager.open(record.session).getEntries().at(-1), live);
  await runner.emit({ type: "session_shutdown", reason: "quit" });
  assert.equal(await state.readLease(record.session), undefined);
});
