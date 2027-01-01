import fs, { symlink } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

import {
  test,
  assert,
  execFileSync,
  chmod,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
  hostname,
  join,
  resolve,
  WorkspaceService,
  GitRepository,
  NodeProcessRunner,
  workspaceMetadata,
  resolveLaunch,
  staleWorkspaceTarget,
  git,
  gitSucceeds,
  repository,
  removeRepository,
  FakeSessions,
  switcher,
  mapWorkspace,
} from "./workspace-test-support.mjs";

test("workspace mappings and the repository-wide last pointer use shared local config", async () => {
  const root = await repository();
  try {
    git(root, "branch", "feature");
    const sessions = new FakeSessions(root);
    const service = new WorkspaceService(root, { sessions });
    const result = await service.activate({ type: "branch", branch: "feature" }, { parallel: false, switchSession: switcher([]) });
    const state = await service.state();
    const mapped = await state.getWorkspace("feature");
    const last = await state.getLast();

    assert.equal(mapped?.session, result.record.session);
    assert.equal(mapped?.cwd, await realpath(root));
    assert.equal(last, "feature");
    assert.equal(git(root, "config", "--local", "--get", state.sessionKey("feature")), result.record.session);
    assert.equal(git(root, "config", "--local", "--get", state.lastKey), "feature");
  } finally {
    await removeRepository(root);
  }
});

test("piw new creates a managed worktree by default or with --worktree", async (t) => {
  for (const flags of [[], ["--worktree"]]) {
    await t.test(flags[0] ?? "default", async () => {
      const root = await repository();
      let session;
      try {
        git(root, "checkout", "-b", "other");
        await writeFile(join(root, "other.txt"), "other\n");
        git(root, "add", "other.txt");
        git(root, "commit", "-m", "other");
        const mainHead = git(root, "rev-parse", "main");

        const plan = await resolveLaunch(["new", "feature", ...flags], root);
        assert.equal(plan.action, "launch");
        session = plan.session;

        assert.equal(git(root, "branch", "--show-current"), "other");
        assert.equal(git(root, "rev-parse", "feature"), mainHead);
        assert.equal(git(plan.cwd, "branch", "--show-current"), "feature");
        assert.equal(await new WorkspaceService(root).git.isManagedWorktree(plan.cwd), true);
      } finally {
        if (session) await rm(session, { force: true });
        await removeRepository(root);
      }
    });
  }
});

test("piw new --no-worktree creates a branch in the primary checkout", async (t) => {
  const root = await repository();
  t.after(() => removeRepository(root));
  const args = ["--model", "test/model"];

  const plan = await resolveLaunch(["new", "feature", "--no-worktree", "--", ...args], root);

  assert.equal(plan.action, "launch");
  assert.equal(plan.cwd, await realpath(root));
  assert.equal(git(root, "branch", "--show-current"), "feature");
  assert.deepEqual(plan.args, args);
  const record = await (await new WorkspaceService(root).state()).getWorkspace("feature");
  assert.equal(record?.cwd, plan.cwd);
  assert.equal(record?.session, plan.session);
});

test("piw --current uses the primary checkout branch", async () => {
  const root = await repository();
  try {
    git(root, "branch", "feature");
    const sessions = new FakeSessions(root);
    const service = new WorkspaceService(root, { sessions });
    const { record } = await mapWorkspace(service, sessions, "main", root);
    await service.activate({ type: "branch", branch: "feature" }, { parallel: true, switchSession: switcher([]) });
    await (await service.state()).releaseLease(record);
    const plan = await resolveLaunch(["--current"], root);

    assert.equal(plan.cwd, await realpath(root));
    assert.equal(plan.session, record.session);
    assert.equal(git(root, "branch", "--show-current"), "main");
  } finally {
    await removeRepository(root);
  }
});

test("resume reads only the target history once and does not rewrite an unchanged binding", async (t) => {
  const root = await repository();
  t.after(() => removeRepository(root));
  const service = new WorkspaceService(root);
  const sessions = new FakeSessions(root);
  git(root, "branch", "other");
  const { record: other } = await mapWorkspace(service, sessions, "other", root);
  const { state, record } = await mapWorkspace(service, sessions, "main", root);
  await writeFile(join(root, ".git", "config.lock"), "");

  const reads = t.mock.method(fs, "readFile");
  syncBuiltinESMExports();
  try {
    for (const args of [["--current"], ["--expect-session", record.session, "main"]]) {
      reads.mock.resetCalls();
      const plan = await resolveLaunch(args, root);
      assert.equal(plan.session, record.session);
      const histories = reads.mock.calls.map(({ arguments: [path] }) => path).filter((path) => path.endsWith(".jsonl"));
      assert.deepEqual(histories, [record.session]);
      await state.releaseLease(record);
    }

    // A live lease on a different binding to this checkout must still block resume.
    await state.acquireLease(other);
    await assert.rejects(service.activate({ type: "current" }, {
      parallel: false, leasePid: process.pid + 1, switchSession: switcher([]),
    }));
    assert.equal(await state.readLease(record.session), undefined);
    assert.equal((await state.readLease(other.session))?.pid, process.pid);
  } finally {
    reads.mock.restore();
    syncBuiltinESMExports();
  }
});

test("piw --current uses the branch at lock acquisition", async (t) => {
  const root = await repository();
  t.after(() => removeRepository(root));
  git(root, "branch", "next");
  const service = new WorkspaceService(root);
  const sessions = new FakeSessions(root);
  await mapWorkspace(service, sessions, "main", root);
  const { record } = await mapWorkspace(service, sessions, "next", root);
  const updateRef = service.git.updateRef.bind(service.git);
  t.mock.method(service.git, "updateRef", (ref, value, old) => {
    if (value) git(root, "checkout", "next");
    return updateRef(ref, value, old);
  });
  const activated = await service.activate({ type: "current" }, { parallel: false, switchSession: switcher([]) });
  assert.equal(activated.record.session, record.session);
  assert.equal(git(root, "branch", "--show-current"), "next");
});

test("resume uses the canonical Git directory for the lease when saved metadata uses an alias", async (t) => {
  const root = await repository();
  t.after(() => removeRepository(root));
  const service = new WorkspaceService(root);
  const sessions = new FakeSessions(root);
  const { state, record } = await mapWorkspace(service, sessions, "main", root);
  const alias = join(root, "old-common-dir");
  await symlink(state.commonDir, alias, "dir");
  await sessions.rebind(record.session, workspaceMetadata(alias, record.branch, record.cwd));

  const plan = await resolveLaunch(["--current"], root);
  assert.equal(plan.session, record.session);
  assert.equal((await state.readLease(record.session))?.repository, state.commonDir);
});

test("the branch launcher reuses a legacy single-PR workspace without gh", async () => {
  const root = await repository();
  try {
    const pullRequestHead = git(root, "rev-parse", "main");
    git(root, "checkout", "-b", "pr-branch");
    await writeFile(join(root, "local.txt"), "local\n");
    git(root, "add", "local.txt");
    git(root, "commit", "-m", "local");
    const localHead = git(root, "rev-parse", "HEAD");
    git(root, "checkout", "main");
    const sessions = new FakeSessions(root);
    const service = new WorkspaceService(root, { sessions });
    const pr = {
      number: 42,
      url: "https://github.com/a/b/pull/42",
      baseRepository: "a/b",
      headRepository: "forker/project",
      headRef: "pr-branch",
      headOid: pullRequestHead,
    };
    const { state, record } = await mapWorkspace(service, sessions, "pr-branch", root);
    await writeFile(record.session, `${JSON.stringify({
      type: "custom",
      id: "legacy-pr",
      parentId: null,
      timestamp: new Date().toISOString(),
      customType: "pi-workspace",
      data: { repository: record.repository, branch: record.branch, cwd: record.cwd, pr },
    })}\n`, { flag: "a" });
    git(root, "config", "--local", state.prKey(record.branch), pr.url);
    const stored = await state.getWorkspace(record.branch);
    assert.deepEqual(stored.prs, [pr]);
    assert.deepEqual(stored.prUrls, [pr.url]);
    const fakeBin = join(root, ".git", "fake-bin");
    await mkdir(fakeBin, { recursive: true });
    await writeFile(join(fakeBin, "gh"), "#!/bin/sh\necho gh-called >&2\nexit 91\n");
    await chmod(join(fakeBin, "gh"), 0o755);

    const plan = JSON.parse(execFileSync(process.execPath, [
      "--experimental-strip-types",
      resolve(process.cwd(), "extensions/workspace/launcher.ts"),
      "pr-branch",
    ], {
      cwd: root,
      env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}` },
      encoding: "utf8",
    }));

    assert.equal(git(root, "branch", "--show-current"), "pr-branch");
    assert.equal(git(root, "rev-parse", "HEAD"), localHead);
    assert.equal(plan.session, record.session);
  } finally {
    await removeRepository(root);
  }
});

test("piw --current uses the current secondary checkout branch", async () => {
  const root = await repository();
  try {
    git(root, "branch", "feature");
    const secondary = join(root, "secondary");
    git(root, "worktree", "add", secondary, "feature");
    const sessions = new FakeSessions(root);
    const service = new WorkspaceService(secondary, { sessions });
    const { record } = await mapWorkspace(service, sessions, "feature", secondary);

    const plan = await resolveLaunch(["--current"], secondary);

    assert.equal(plan.cwd, await realpath(secondary));
    assert.equal(plan.session, record.session);
  } finally {
    await removeRepository(root);
  }
});

test("piw preserves its lease owner when it execs Pi", async () => {
  const root = await repository();
  try {
    git(root, "branch", "feature");
    const sessions = new FakeSessions(root);
    const service = new WorkspaceService(root, { sessions });
    const created = await service.activate({ type: "branch", branch: "feature" }, { parallel: true, switchSession: switcher([]) });
    const state = await service.state();
    await state.releaseLease(created.record);
    const fakeBin = join(root, "fake-bin");
    const fakePi = join(fakeBin, "pi");
    const resultFile = join(root, "piw-result");
    await mkdir(fakeBin, { recursive: true });
    await writeFile(fakePi, "#!/bin/sh\necho \"$$\" > \"$PIW_RESULT\"\necho \"$PWD\" >> \"$PIW_RESULT\"\nprintf '%s\\n' \"$@\" >> \"$PIW_RESULT\"\n");
    await chmod(fakePi, 0o755);

    execFileSync(resolve(process.cwd(), "bin/piw"), ["feature", "--", "--model", "test"], {
      cwd: root,
      env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}`, PIW_RESULT: resultFile },
    });

    const lines = (await readFile(resultFile, "utf8")).trim().split("\n");
    const lease = await state.readLease(created.record.session);
    assert.equal(lease?.pid, Number(lines[0]));
    assert.equal(lines[1], created.record.cwd);
    assert.deepEqual(lines.slice(2), ["--session", created.record.session, "--model", "test"]);
  } finally {
    await removeRepository(root);
  }
});

test("an active lease blocks a second live workspace session", async () => {
  const root = await repository();
  try {
    git(root, "checkout", "-b", "feature");
    const sessions = new FakeSessions(root);
    const service = new WorkspaceService(root, { sessions });
    const { state, record } = await mapWorkspace(service, sessions, "feature", root);
    await mkdir(state.leasesRoot, { recursive: true });
    await writeFile(state.leasePath(record.session), JSON.stringify({
      version: 1,
      repository: record.repository,
      branch: "feature",
      session: record.session,
      pid: process.ppid,
      hostname: hostname(),
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }));

    await assert.rejects(
      service.activate({ type: "branch", branch: "feature" }, { parallel: false, switchSession: switcher([]) }),
      /active in another Pi session/,
    );
  } finally {
    await removeRepository(root);
  }
});

test("a workspace keeps its lease on reselection and if a switch to its session is cancelled", async (t) => {
  for (const parallel of [true, false]) {
    const root = await repository();
    t.after(() => removeRepository(root));
    const service = new WorkspaceService(root);
    const { record } = await service.create({ branch: "topic", parallel }, { parallel, switchSession: switcher([]) });
    const state = await service.state();
    const target = { type: "branch", branch: record.branch };
    const calls = [];
    const lease = await state.readLease(record.session);
    await service.activate(target, { parallel: false, currentSession: record.session, switchSession: switcher(calls) });
    assert.deepEqual(calls, []);
    assert.deepEqual(await state.readLease(record.session), lease);
    await assert.rejects(service.activate(target, { parallel: false, switchSession: switcher(calls, true) }));
    assert.deepEqual(calls, [record.session]);
    assert.equal((await state.readLease(record.session)).pid, process.pid);
    await assert.rejects(service.activate(target, { parallel: false, leasePid: process.ppid, switchSession: switcher([]) }));
  }
});

test("a detached primary HEAD does not block independent checkout creation, resume or rollback", async (t) => {
  const root = await repository();
  t.after(() => removeRepository(root));
  git(root, "checkout", "--detach");
  const head = git(root, "rev-parse", "HEAD");
  const service = new WorkspaceService(root);
  const state = await service.state();
  const created = await resolveLaunch(["new", "feature", "--from", "current"], root);
  await state.releaseLease(created);
  assert.equal((await resolveLaunch(["--current"], created.cwd)).session, created.session);
  await state.releaseLease(created);
  assert.equal((await resolveLaunch(["feature"], root)).session, created.session);
  await assert.rejects(service.create({ branch: "cancelled", parallel: true }, {
    parallel: true, switchSession: switcher([], true),
  }));
  assert.equal(gitSucceeds(root, "rev-parse", "--verify", "refs/heads/cancelled"), false);
  await assert.rejects(resolveLaunch(["new", "serial", "--no-worktree"], root));
  assert.equal(git(root, "branch", "--show-current"), "");
  assert.equal(git(root, "rev-parse", "HEAD"), head);
});

test("workspace checkout refuses dirty primary state", async () => {
  const root = await repository();
  try {
    git(root, "branch", "feature");
    await writeFile(join(root, "dirty.txt"), "do not move\n");
    const service = new WorkspaceService(root, { sessions: new FakeSessions(root) });

    await assert.rejects(
      service.activate({ type: "branch", branch: "feature" }, { parallel: false, switchSession: switcher([]) }),
      /Refusing to change a checkout with staged, unstaged, or untracked files/,
    );
    assert.equal(git(root, "branch", "--show-current"), "main");
  } finally {
    await removeRepository(root);
  }
});

test("parallel promotion forks the mapped central session into the managed worktree", async () => {
  const root = await repository();
  try {
    git(root, "checkout", "-b", "feature");
    const sessions = new FakeSessions(root);
    const service = new WorkspaceService(root, { sessions });
    const { record } = await mapWorkspace(service, sessions, "feature", root);
    const calls = [];

    const result = await service.activate({ type: "branch", branch: "feature" }, { parallel: true, switchSession: switcher(calls) });

    assert.equal(git(root, "branch", "--show-current"), "main");
    assert.equal(git(root, "-C", result.record.cwd, "branch", "--show-current"), "feature");
    assert.equal(sessions.forks.length, 1);
    assert.equal(sessions.forks[0].source, record.session);
    assert.equal(calls[0], result.record.session);
  } finally {
    await removeRepository(root);
  }
});

test("pull request activation uses gh view and gh checkout without a network", async () => {
  const root = await repository();
  try {
    git(root, "branch", "pr-branch");
    const calls = [];
    const nodeRunner = new NodeProcessRunner();
    const runner = {
      async run(command, args, options) {
        if (command !== "gh") return nodeRunner.run(command, args, options);
        calls.push(args);
        if (args[0] === "repo" && args[1] === "view") {
          return { code: 0, stdout: JSON.stringify({ nameWithOwner: "a/b", url: "https://github.com/a/b" }), stderr: "" };
        }
        if (args[1] === "view") {
          return {
            code: 0,
            stdout: JSON.stringify({
              number: 42,
              headRefName: "pr-branch",
              headRefOid: git(root, "rev-parse", "pr-branch"),
              headRepository: { nameWithOwner: "forker/project" },
              url: "https://github.com/a/b/pull/42",
            }),
            stderr: "",
          };
        }
        if (args[1] === "checkout") {
          assert.equal(args[2], "https://github.com/a/b/pull/42");
          const checkoutCwd = options?.cwd ?? root;
          git(checkoutCwd, "checkout", "pr-branch");
          git(checkoutCwd, "remote", "add", "origin", "https://github.com/a/b.git");
          git(checkoutCwd, "config", "branch.pr-branch.remote", "origin");
          git(checkoutCwd, "config", "branch.pr-branch.merge", "refs/pull/42/head");
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 1, stdout: "", stderr: "unexpected gh command" };
      },
    };
    const service = new WorkspaceService(root, {
      git: new GitRepository(root, runner),
      sessions: new FakeSessions(root),
    });
    const result = await service.activate({ type: "pr", number: 42 }, { parallel: false, switchSession: switcher([]) });

    assert.equal(result.record.branch, "pr-branch");
    assert.equal(result.record.prs?.[0].number, 42);
    assert.equal(result.record.prs?.[0].headRepository, "forker/project");
    const state = await service.state();
    assert.equal(git(root, "config", "--get", state.prKey("pr-branch")), "https://github.com/a/b/pull/42");
    assert.deepEqual(calls[0], ["repo", "view", "--json", "nameWithOwner"]);
    assert.deepEqual(calls[1], ["pr", "view", "42", "--json", "number,url,headRefName,headRefOid,headRepository"]);
    assert.deepEqual(calls[2], ["pr", "checkout", "https://github.com/a/b/pull/42"]);
    assert.equal(git(root, "config", "--get", "branch.pr-branch.remote"), "origin");
    assert.equal(git(root, "config", "--get", "branch.pr-branch.merge"), "refs/pull/42/head");
  } finally {
    await removeRepository(root);
  }
});

test("a stale pull request mapping verifies the checked out commit before it replaces its session", async () => {
  const root = await repository();
  try {
    const pullRequestHead = git(root, "rev-parse", "main");
    git(root, "checkout", "-b", "pr-branch");
    await writeFile(join(root, "unrelated.txt"), "unrelated\n");
    git(root, "add", "unrelated.txt");
    git(root, "commit", "-m", "unrelated");
    git(root, "checkout", "main");
    const sessions = new FakeSessions(root);
    const baseService = new WorkspaceService(root, { sessions });
    const pr = {
      number: 42,
      url: "https://github.com/a/b/pull/42",
      baseRepository: "a/b",
      headRepository: "forker/project",
      headRef: "pr-branch",
      headOid: pullRequestHead,
    };
    const { record } = await mapWorkspace(baseService, sessions, "pr-branch", root, [pr]);
    sessions.entries.delete(record.session);
    const stale = (await baseService.list()).find((status) => status.record.branch === "pr-branch");
    assert.equal(stale?.stale, true);
    assert.deepEqual(stale && staleWorkspaceTarget(stale), { type: "pr", number: 42, url: "https://github.com/a/b/pull/42" });
    let checkoutCalls = 0;
    const nodeRunner = new NodeProcessRunner();
    const runner = {
      async run(command, args, options) {
        if (command !== "gh") return nodeRunner.run(command, args, options);
        if (args[0] === "repo") return { code: 0, stdout: JSON.stringify({ nameWithOwner: "a/b" }), stderr: "" };
        if (args[1] === "view") {
          return {
            code: 0,
            stdout: JSON.stringify({
              number: 42,
              url: "https://github.com/a/b/pull/42",
              headRefName: "pr-branch",
              headRefOid: pullRequestHead,
              headRepository: { nameWithOwner: "forker/project" },
            }),
            stderr: "",
          };
        }
        if (args[1] === "checkout") {
          checkoutCalls++;
          const checkoutCwd = options?.cwd ?? root;
          git(checkoutCwd, "checkout", "pr-branch");
          git(checkoutCwd, "reset", "--hard", pullRequestHead);
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 1, stdout: "", stderr: "unexpected gh command" };
      },
    };
    const service = new WorkspaceService(root, { git: new GitRepository(root, runner), sessions });

    const result = await service.activate({ type: "pr", number: 42 }, { parallel: false, switchSession: switcher([]) });

    assert.equal(checkoutCalls, 1);
    assert.equal(git(root, "branch", "--show-current"), "pr-branch");
    assert.equal(git(root, "rev-parse", "HEAD"), pullRequestHead);
    assert.notEqual(result.record.session, record.session);
    assert.equal(await sessions.validate(result.record.session, workspaceMetadata((await service.git.paths()).commonDir, "pr-branch", await realpath(root), [pr])), true);
  } finally {
    await removeRepository(root);
  }
});

test("a trusted pull request workspace does not reset local commits", async () => {
  const root = await repository();
  try {
    const pullRequestHead = git(root, "rev-parse", "main");
    git(root, "checkout", "-b", "pr-branch");
    const sessions = new FakeSessions(root);
    const baseService = new WorkspaceService(root, { sessions });
    const pr = {
      number: 42,
      url: "https://github.com/a/b/pull/42",
      baseRepository: "a/b",
      headRepository: "forker/project",
      headRef: "pr-branch",
      headOid: pullRequestHead,
    };
    const { record } = await mapWorkspace(baseService, sessions, "pr-branch", root, [pr]);
    await writeFile(join(root, "local.txt"), "local\n");
    git(root, "add", "local.txt");
    git(root, "commit", "-m", "local");
    const localHead = git(root, "rev-parse", "HEAD");
    const nodeRunner = new NodeProcessRunner();
    const runner = {
      async run(command, args, options) {
        if (command !== "gh") return nodeRunner.run(command, args, options);
        if (args[0] === "repo") return { code: 0, stdout: JSON.stringify({ nameWithOwner: "a/b" }), stderr: "" };
        if (args[1] === "view") {
          return {
            code: 0,
            stdout: JSON.stringify({
              number: 42,
              url: "https://github.com/a/b/pull/42",
              headRefName: "pr-branch",
              headRefOid: pullRequestHead,
              headRepository: { nameWithOwner: "forker/project" },
            }),
            stderr: "",
          };
        }
        if (args[1] === "checkout") throw new Error("trusted pull request must not check out again");
        return { code: 1, stdout: "", stderr: "unexpected gh command" };
      },
    };
    const service = new WorkspaceService(root, { git: new GitRepository(root, runner), sessions });

    const result = await service.activate({ type: "pr", number: 42 }, {
      parallel: false,
      resolvePullRequestDivergence: async () => "keep-local",
      switchSession: switcher([]),
    });

    assert.equal(result.record.session, record.session);
    assert.equal(git(root, "rev-parse", "HEAD"), localHead);
  } finally {
    await removeRepository(root);
  }
});

test("a cancelled switch rolls back a new worktree, branch, session map, and pointer", async () => {
  const root = await repository();
  try {
    const sessions = new FakeSessions(root);
    const service = new WorkspaceService(root, { sessions });
    const state = await service.state();

    await assert.rejects(
      service.create({ branch: "feature", parallel: true }, { parallel: true, switchSession: switcher([], true) }),
      /switch was cancelled/,
    );
    assert.equal(await state.getWorkspace("feature"), undefined);
    assert.equal(await state.getLast(), undefined);
    assert.equal(gitSucceeds(root, "rev-parse", "--verify", "feature"), false);
    assert.equal((await service.git.worktrees()).length, 1);
    await assert.rejects(readFile(join(sessions.root, "sessions", "1.jsonl"), "utf8"));
  } finally {
    await removeRepository(root);
  }
});
