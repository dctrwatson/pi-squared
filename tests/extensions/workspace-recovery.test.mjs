import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  test,
  assert,
  join,
  readFile,
  writeFile,
  rm,
  picker,
  resolveLaunch,
  git,
  repository,
  removeRepository,
  WorkspaceService,
  PiSessionStore,
  workspaceMetadata,
  switcher,
} from "./workspace-test-support.mjs";

for (const parallel of [false, true]) {
  test(`explicit repair of a truncated ${parallel ? "managed" : "primary"} workspace retains the conversation and PRs`, async (t) => {
    const root = await repository();
    t.after(() => removeRepository(root));
    const sessions = new PiSessionStore(join(root, ".git", "recovery-sessions"));
    const service = new WorkspaceService(root, { sessions });
    const branch = "feature/recovery";
    const { record } = await service.create({ branch, parallel }, { parallel, switchSession: switcher([]) });
    const state = await service.state();
    await state.releaseLease(record);
    const manager = SessionManager.open(record.session);
    const prs = [
      { number: 42, url: "https://github.com/a/b/pull/42", baseRepository: "a/b", headRepository: "a/b", headRef: branch },
      { number: 42, url: "https://github.com/c/d/pull/42", baseRepository: "c/d", referenceOnly: true },
    ];
    manager.appendCustomEntry("pi-workspace", workspaceMetadata(state.commonDir, branch, record.cwd, prs));
    const message = { role: "user", content: "History before the crash", timestamp: Date.now() };
    manager.appendMessage(message);
    await state.putWorkspace({ ...record, prs });
    await writeFile(record.session, '{"type":"message"', { flag: "a" });
    const original = await readFile(record.session);
    const config = await readFile(join(root, ".git", "config"));
    const [selected] = await service.list();
    assert.equal(selected.stale, true);
    assert.equal(selected.sessionProblem, "truncated");
    assert.equal(selected.record.cwd, record.cwd);
    assert.deepEqual(selected.record.prs, prs);
    for (const args of [[branch], ["--current"], ["--expect-session", record.session, branch]]) {
      await assert.rejects(resolveLaunch(args, record.cwd));
    }
    assert.deepEqual(await readFile(join(root, ".git", "config")), config);
    assert.equal(await state.readLease(record.session), undefined);
    const calls = [];
    await picker(service, {
      mode: "tui", cwd: root, sessionManager: { getSessionFile: () => undefined },
      waitForIdle: async () => {}, isIdle: () => true,
      ui: { select: async (_, rows) => rows[0], confirm: async () => true, notify() {} },
      switchSession: switcher(calls),
    });
    const updated = await state.getWorkspace(branch);
    assert.notEqual(updated.session, record.session);
    assert.deepEqual(calls, [updated.session]);
    assert.deepEqual(updated.prs, prs);
    assert.equal(updated.worktreeId, record.worktreeId);
    const copy = SessionManager.open(updated.session);
    assert.notEqual(copy.getSessionId(), manager.getSessionId());
    assert.equal(copy.getHeader().parentSession, record.session);
    assert.deepEqual(copy.getEntries().at(-1).message, message);
    assert.deepEqual(await readFile(record.session), original);
    await state.releaseLease(updated);
    // A second picker with the old selection must not replace the repaired session.
    await assert.rejects(service.repair(branch, selected));
    assert.equal((await resolveLaunch([branch], root)).session, updated.session);
  });
}

test("mid-file damage and mismatched PRs cannot replace a binding or discard history", async (t) => {
  const root = await repository();
  t.after(() => removeRepository(root));
  const service = new WorkspaceService(root);
  const { record } = await service.activate({ type: "current" }, { parallel: false, switchSession: switcher([]) });
  const state = await service.state();
  await state.releaseLease(record);
  const original = await readFile(record.session, "utf8");
  await state.setConfig(state.prKey(record.branch), "https://github.com/a/b/pull/42");
  for (const suffix of ["", '{"type":', 'null\n{"type":"message"}\n', '{"type":\n{"type":"message"}\n']) {
    await writeFile(record.session, original + suffix);
    await assert.rejects(resolveLaunch([record.branch], root));
    await assert.rejects(service.repair(record.branch));
    assert.equal(await state.getConfig(state.sessionKey(record.branch)), record.session);
    assert.equal(await readFile(record.session, "utf8"), original + suffix);
  }
});

test("a conflicting session header cannot silently replace a readable conversation", async (t) => {
  const root = await repository();
  t.after(() => removeRepository(root));
  const service = new WorkspaceService(root);
  const options = { parallel: false, switchSession: switcher([]) };
  const { record } = await service.activate({ type: "current" }, options);
  const state = await service.state();
  await state.releaseLease(record);
  const lines = (await readFile(record.session, "utf8")).split("\n");
  lines[0] = JSON.stringify({ ...JSON.parse(lines[0]), cwd: join(root, "other") });
  const conflict = lines.join("\n");
  await writeFile(record.session, conflict);
  const [selected] = await service.list();
  assert.equal(selected.stale, true);
  await assert.rejects(service.activate({ type: "current" }, options));
  await assert.rejects(service.repair(record.branch, selected));
  assert.equal((await state.getWorkspace(record.branch)).session, record.session);
  assert.equal(await readFile(record.session, "utf8"), conflict);
});

test("a Git branch rename followed by name reuse keeps the original session with the renamed branch", async (t) => {
  const root = await repository();
  t.after(() => removeRepository(root));
  const service = new WorkspaceService(root);
  const { record } = await service.create({ branch: "one", parallel: true }, { parallel: true, switchSession: switcher([]) });
  const state = await service.state();
  await state.releaseLease(record);
  git(root, "branch", "-m", "one", "two");
  git(root, "branch", "one", "main");
  assert.equal((await service.list())[0].stale, false);
  const restored = await resolveLaunch(["two"], root);
  assert.equal(restored.session, record.session);
  assert.equal(await state.getWorkspace("one"), undefined);
  assert.equal((await state.getWorkspace("two")).worktreeId, record.worktreeId);
});

for (const expired of [false, true]) {
  test(`chained renames and name reuse never replace a readable transcript (expired reflog: ${expired})`, async (t) => {
    const root = await repository();
    t.after(() => removeRepository(root));
    const service = new WorkspaceService(root);
    const { record } = await service.create({ branch: "one", parallel: true }, { parallel: true, switchSession: switcher([]) });
    const state = await service.state();
    await state.releaseLease(record);
    SessionManager.open(record.session).appendMessage({ role: "user", content: "saved history", timestamp: Date.now() });
    const before = await readFile(record.session);
    git(root, "branch", "-m", "one", "two");
    git(root, "branch", "-m", "two", "three");
    git(root, "branch", "one", "main");
    if (expired) git(root, "reflog", "expire", "--expire=all", "refs/heads/three");
    const [selected] = await service.list();
    assert.equal(selected.stale, expired);
    const calls = [];
    const open = picker(service, {
      mode: "tui", cwd: root, sessionManager: { getSessionFile: () => undefined },
      waitForIdle: async () => {}, isIdle: () => true,
      ui: { select: (_, choices) => choices[0], confirm: () => true, notify() {} }, switchSession: switcher(calls),
    });
    if (expired) {
      await assert.rejects(open);
      assert.deepEqual(calls, []);
      assert.deepEqual(await readFile(record.session), before);
    } else {
      await open;
      assert.deepEqual(calls, [record.session]);
      assert.equal((await state.readLease(record.session)).branch, "three");
    }
    assert.equal((await state.getWorkspace("three")).session, record.session);
  });
}

test("a missing managed checkout cannot enter Pi's missing-directory switch flow", async () => {
  const root = await repository();
  try {
    const sessions = new PiSessionStore(join(root, ".git", "recovery-sessions"));
    const service = new WorkspaceService(root, { sessions });
    const created = await service.create(
      { branch: "feature/recovery", parallel: true },
      { parallel: true, switchSession: switcher([]) },
    );
    const state = await service.state();
    await state.releaseLease(created.record);
    const original = await readFile(created.record.session, "utf8");
    const config = await readFile(join(root, ".git", "config"), "utf8");
    await rm(created.record.cwd, { recursive: true });
    const calls = [];

    assert.equal((await service.list())[0].stale, true);
    for (const parallel of [false, true]) {
      await assert.rejects(service.activate(
        { type: "branch", branch: created.record.branch },
        { parallel, switchSession: switcher(calls) },
      ));
    }

    assert.deepEqual(calls, []);
    assert.equal(await state.readLease(created.record.session), undefined);
    assert.equal(await readFile(join(root, ".git", "config"), "utf8"), config);
    assert.equal(await readFile(created.record.session, "utf8"), original);
    assert.equal(git(root, "branch", "--show-current"), "main");
    assert.equal(await service.git.refOid(state.mutationLockRef), undefined);
  } finally {
    await removeRepository(root);
  }
});

test("recovery into a usable checkout forks before switching and preserves the source on cancel and retry", async () => {
  const root = await repository();
  try {
    const sessions = new PiSessionStore(join(root, ".git", "recovery-sessions"));
    const service = new WorkspaceService(root, { sessions });
    const created = await service.create(
      { branch: "feature/recovery", parallel: true },
      { parallel: true, switchSession: switcher([]) },
    );
    const state = await service.state();
    await state.releaseLease(created.record);
    const source = SessionManager.open(created.record.session);
    source.appendMessage({ role: "user", content: "Preserve this recovery history.", timestamp: Date.now() });
    const original = await readFile(created.record.session, "utf8");
    await rm(created.record.cwd, { recursive: true });
    git(root, "worktree", "prune");
    const cancelled = [];
    await assert.rejects(service.activate(
      { type: "branch", branch: created.record.branch },
      { parallel: false, switchSession: switcher(cancelled, true) },
    ));
    assert.equal(cancelled.length, 1);
    assert.notEqual(cancelled[0], created.record.session);
    await assert.rejects(readFile(cancelled[0]));
    assert.equal(await state.readLease(cancelled[0]), undefined);
    assert.equal((await state.getWorkspace(created.record.branch)).session, created.record.session);
    assert.equal(git(root, "branch", "--show-current"), "main");

    const resultCwd = state.primaryCwd;
    const result = await service.activate(
      { type: "branch", branch: created.record.branch },
      {
        parallel: false,
        switchSession: async (session) => {
          const replacement = SessionManager.open(session);
          assert.notEqual(session, created.record.session);
          assert.notEqual(replacement.getHeader().id, source.getHeader().id);
          assert.equal(replacement.getHeader().cwd, resultCwd);
          assert.equal(await sessions.validate(session, workspaceMetadata(
            state.commonDir, created.record.branch, resultCwd,
          )), true);
          assert.equal((await state.readLease(session)).session, session);
          assert.ok(replacement.getEntries().some((entry) => entry.type === "message"
            && entry.message.role === "user" && entry.message.content === "Preserve this recovery history."));
          return { cancelled: false };
        },
      },
    );
    assert.equal(result.createdSession, true);
    assert.equal((await state.getWorkspace(created.record.branch)).session, result.record.session);
    assert.equal(await state.readLease(created.record.session), undefined);
    assert.equal(await readFile(created.record.session, "utf8"), original);
    assert.equal(await service.git.refOid(state.mutationLockRef), undefined);
  } finally {
    await removeRepository(root);
  }
});
