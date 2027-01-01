import { readdir } from "node:fs/promises";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createAgentEditTool, createAgentWriteTool } from "../../extensions/agent-tools/file-tools.ts";
import { requestWorkspacePm } from "../../extensions/shared/workspace-pm.ts";
import { WORKSPACE_LINK_PR_TOOL } from "../../extensions/workspace/index.ts";
import { workspacePmRoot } from "../../extensions/workspace/pm.ts";
import { WORKSPACE_SESSION_TYPE } from "../../extensions/workspace/sessions.ts";
import {
  assert, dirname, git, gitSucceeds, join, mkdir, readFile, realpath, removeRepository, repository, resolveLaunch,
  switcher, test, WORKSPACE_PM_SKILL_PATH, workspaceExtension, WorkspaceService, writeFile,
} from "./workspace-test-support.mjs";

async function checkout(t) {
  const root = await realpath(await repository());
  t.after(() => removeRepository(root));
  const branch = "feature/example";
  const cwd = join(root, ".git", "pi-worktrees", branch);
  git(root, "worktree", "add", "-q", "-b", branch, cwd);
  const service = new WorkspaceService(cwd);
  const state = await service.state();
  return { root, cwd, branch, service, state };
}

function conversation(cwd) {
  const manager = SessionManager.create(cwd);
  manager.appendMessage({ role: "user", content: "Keep this conversation", timestamp: Date.now() });
  return manager;
}

function adopt(service, manager, append = (metadata) => manager.appendCustomEntry(WORKSPACE_SESSION_TYPE, metadata)) {
  return service.adopt(manager.getSessionFile(), manager.getSessionId(), append);
}

test("/ws adopt binds a live Pi conversation without switching sessions, changing source, or using a sibling PM directory", async (t) => {
  const { root, branch, cwd, state } = await checkout(t);
  const sibling = join(dirname(cwd), "pm");
  await mkdir(sibling);
  await writeFile(join(sibling, "task.md"), "unrelated");
  await writeFile(join(cwd, "README.md"), "staged");
  git(cwd, "add", "README.md");
  await writeFile(join(cwd, "README.md"), "unstaged");
  await writeFile(join(cwd, "extra"), "untracked");
  const status = git(cwd, "status", "--porcelain");
  const tip = git(cwd, "rev-parse", "HEAD");
  const manager = conversation(cwd);
  manager.appendSessionInfo("Existing name");
  const file = manager.getSessionFile();
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } });
  const agentDir = process.env.PI_CODING_AGENT_DIR;
  let events;
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: [(pi) => { events = pi.events; workspaceExtension(pi); }],
  });
  await resourceLoader.reload();
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
  });
  const { session } = await createAgentSession({ cwd, agentDir, resourceLoader, sessionManager: manager, settingsManager, modelRuntime });
  t.after(() => session.dispose());
  const errors = [];
  await session.bindExtensions({ mode: "tui", onError: (error) => errors.push(error) });
  const runner = session.extensionRunner;
  const ctx = runner.createCommandContext();
  const prompt = async () => (await runner.emitBeforeAgentStart({ messageType: "user", prompt: "next" }, { cwd })).systemPromptOptions;
  assert.equal(requestWorkspacePm(events, ctx), undefined);
  assert.equal(session.getActiveToolNames().includes(WORKSPACE_LINK_PR_TOOL), false);
  assert.equal((await prompt()).sections.workspace, undefined);
  await session.prompt("/ws adopt extra");
  assert.equal(await state.getWorkspace(branch), undefined);
  const leaf = manager.getLeafId();
  const contents = await readFile(file, "utf8");
  await session.prompt("/ws adopt");
  assert.deepEqual(errors, []);
  assert.equal(session.extensionRunner, runner);
  assert.equal(manager.getSessionFile(), file);
  assert.equal(manager.getSessionName(), "Existing name");
  assert.equal(manager.getLeafEntry().parentId, leaf);
  assert.equal(manager.getLeafEntry().customType, WORKSPACE_SESSION_TYPE);
  assert.ok((await readFile(file, "utf8")).startsWith(contents));
  const record = await state.getWorkspace(branch);
  assert.equal(record.session, file);
  assert.equal(record.cwd, cwd);
  assert.equal((await state.readLease(file)).pid, process.pid);
  assert.equal(await state.getLast(), branch);
  assert.equal(session.getActiveToolNames().includes(WORKSPACE_LINK_PR_TOOL), true);
  const pm = requestWorkspacePm(events, ctx);
  assert.equal(pm.source, cwd);
  assert.notEqual(pm.root, sibling);
  assert.equal(git(pm.root, "rev-parse", "--show-toplevel"), pm.root);
  assert.deepEqual(await readdir(pm.root), [".git"]);
  const options = await prompt();
  assert.ok(options.sections.workspace.includes(pm.root)); // The prompt must supply the actual path for reads and Git.
  assert.deepEqual(options.skills.map((skill) => skill.filePath), [WORKSPACE_PM_SKILL_PATH]);
  const write = createAgentWriteTool(events);
  const edit = createAgentEditTool(events);
  const path = "../pm/task.md";
  await assert.rejects(write.execute("single", { path, content: "wrong" }, undefined, undefined, ctx));
  const legacy = { path, edits: [{ oldText: "unrelated", newText: "wrong" }] };
  for (const input of [legacy, edit.prepareArguments(legacy)]) {
    await assert.rejects(edit.execute("single", input, undefined, undefined, ctx));
  }
  await write.execute("single", { path: join(pm.root, "other.md"), content: "owned" }, undefined, undefined, ctx);
  assert.equal(await readFile(join(pm.root, "other.md"), "utf8"), "owned");
  const update = await write.execute("pm", {
    files: [{ path: "../pm/task.md", content: "durable" }],
  }, undefined, undefined, ctx);
  assert.equal(update.structuredContent.ok, true);
  assert.equal(await readFile(join(pm.root, "task.md"), "utf8"), "durable");
  assert.equal(await readFile(join(sibling, "task.md"), "utf8"), "unrelated");
  const adoptedLeaf = manager.getLeafId();
  await session.prompt("/workspace adopt");
  assert.equal(manager.getLeafId(), adoptedLeaf);
  assert.deepEqual(requestWorkspacePm(events, ctx), pm);
  assert.equal(git(cwd, "status", "--porcelain"), status);
  assert.equal(git(cwd, "rev-parse", "HEAD"), tip);
  assert.equal(git(cwd, "show", ":README.md"), "staged");
  assert.equal(await readFile(join(cwd, "README.md"), "utf8"), "unstaged");
  assert.equal(await readFile(join(cwd, "extra"), "utf8"), "untracked");
  await runner.emit({ type: "session_shutdown", reason: "quit" });
  assert.equal(await state.readLease(file), undefined);
  assert.equal(requestWorkspacePm(events, ctx), undefined);
  const plan = await resolveLaunch(["--expect-session", file, branch], root);
  assert.equal(plan.cwd, cwd);
  assert.equal(plan.session, file);
  await runner.emit({ type: "session_start", reason: "startup" });
  assert.deepEqual(requestWorkspacePm(events, ctx), pm);
  assert.deepEqual((await runner.emitResourcesDiscover(cwd, "startup")).skillPaths.map(({ path }) => path), [WORKSPACE_PM_SKILL_PATH]);
  await runner.emit({ type: "session_shutdown", reason: "quit" });
  assert.deepEqual(errors, []);
});

test("recovery and promotion of an adopted branch reuse its PM records", async (t) => {
  const { root, cwd, branch, service, state } = await checkout(t);
  const { record, pm } = await adopt(service, conversation(cwd));
  await writeFile(join(pm.root, "decision.md"), "saved");
  await state.releaseLease(record);
  git(root, "worktree", "remove", cwd);
  const primary = new WorkspaceService(root);
  for (const parallel of [false, true]) {
    const moved = await primary.activate({ type: "branch", branch }, { parallel, switchSession: switcher([]) });
    assert.equal(moved.record.cwd === root, !parallel);
    const primaryState = await primary.state();
    const current = await workspacePmRoot(primaryState, await primaryState.getWorkspace(branch));
    assert.equal(current.root, pm.root);
    assert.equal(await readFile(join(current.root, "decision.md"), "utf8"), "saved");
  }
});

test("switching branches cannot transfer an adoption, and deleting the old branch frees the checkout", async (t) => {
  const { cwd, branch, service, state } = await checkout(t);
  const first = await adopt(service, conversation(cwd));
  await state.releaseLease(first.record);
  git(cwd, "switch", "-qc", "other");
  const next = conversation(cwd);
  await assert.rejects(adopt(service, next));
  assert.equal(await state.getWorkspace("other"), undefined);
  git(cwd, "branch", "-d", branch);
  const second = await adopt(service, next);
  assert.notEqual(second.pm.root, first.pm.root);
  assert.equal(git(first.pm.root, "rev-parse", "--show-toplevel"), first.pm.root);
});

test("adoption requires a saved session at the linked worktree root and a checked out branch", async (t) => {
  const { root, cwd, branch, service, state } = await checkout(t);
  const empty = SessionManager.create(cwd);
  await assert.rejects(adopt(service, empty));
  await assert.rejects(readFile(empty.getSessionFile()), { code: "ENOENT" });
  empty.appendMessage({ role: "user", content: "start now", timestamp: Date.now() });
  await assert.rejects(adopt(new WorkspaceService(root), conversation(root)));
  await assert.rejects(adopt(service, conversation(root)));
  await assert.rejects(service.adopt(empty.getSessionFile(), "other-id", assert.fail));
  git(cwd, "checkout", "-q", "--detach");
  await assert.rejects(adopt(service, empty));
  assert.equal(await state.getWorkspace(branch), undefined);
  assert.equal(await state.getLast(), undefined);
  assert.equal(await state.readLease(empty.getSessionFile()), undefined);
});

test("adoption rolls back an append failure without losing a conversation or leaving ownership behind", async (t) => {
  const { cwd, branch, service, state } = await checkout(t);
  const manager = conversation(cwd);
  const file = manager.getSessionFile();
  const before = await readFile(file);
  await state.setConfig(state.lastKey, "main");
  const failure = new Error("append failed");
  await assert.rejects(adopt(service, manager, () => { throw failure; }), (error) => error === failure);
  assert.equal(await state.getWorkspace(branch), undefined);
  assert.equal(await state.getLast(), "main");
  assert.equal(await state.readLease(file), undefined);
  assert.equal(gitSucceeds(cwd, "config", "--get", state.worktreeIdKey(branch)), false);
  assert.deepEqual(await readdir(join(state.root, "pm")), []);
  assert.deepEqual(await readFile(file), before);
  assert.equal((await adopt(service, manager)).record.session, file);
});

test("adoption refuses a different saved conversation and another process's live lease", async (t) => {
  const { cwd, branch, service, state } = await checkout(t);
  const activation = await service.activate({ type: "current" }, { parallel: false, switchSession: switcher([]), leasePid: process.ppid });
  const { record } = activation;
  assert.equal(record.worktreeId, undefined);
  const manager = SessionManager.open(record.session);
  await assert.rejects(adopt(service, manager));
  assert.equal((await state.readLease(record.session)).pid, process.ppid);
  await state.releaseLease(record, process.ppid);
  const other = conversation(cwd);
  await assert.rejects(adopt(service, other));
  assert.equal((await state.getWorkspace(branch)).session, record.session);
  assert.equal(await state.readLease(other.getSessionFile()), undefined);
  const adopted = await adopt(service, manager);
  assert.equal(adopted.record.session, record.session);
  assert.equal(git(adopted.pm.root, "rev-parse", "--show-toplevel"), adopted.pm.root);
  const replacement = await service.replaceCurrentSession({ switchSession: switcher([]) });
  assert.notEqual(replacement.record.session, record.session);
  assert.equal((await state.getWorkspace(branch)).worktreeId, adopted.record.worktreeId);
});
