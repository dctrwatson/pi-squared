import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  test,
  assert,
  join,
  readFile,
  rm,
  git,
  repository,
  removeRepository,
  WorkspaceService,
  PiSessionStore,
  workspaceMetadata,
  switcher,
} from "./workspace-test-support.mjs";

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
