import { appendFileSync } from "node:fs";

import {
  test,
  assert,
  mkdir,
  readFile,
  writeFile,
  realpath,
  join,
  dirname,
  WorkspaceService,
  GitRepository,
  NodeProcessRunner,
  repository,
  removeRepository,
  FakeSessions,
  mapWorkspace,
  git,
  gitSucceeds,
  switcher,
} from "./workspace-test-support.mjs";
import { readWorkspaceSession } from "../../extensions/workspace/sessions.ts";

function mockedRunner(options = {}) {
  const realRunner = new NodeProcessRunner();
  const calls = [];
  return {
    calls,
    async run(command, args, processOptions) {
      calls.push({ command, args });
      if (command !== "gh") return realRunner.run(command, args, processOptions);
      if (args[0] === "repo") {
        return { stdout: JSON.stringify({ nameWithOwner: options.baseRepository ?? "owner/repo" }), stderr: "", code: 0 };
      }
      if (args[0] === "pr" && args[1] === "view") {
        await options.onPrView?.();
        const requested = Number(args[2].split("/").at(-1));
        const pr = { ...options.pr, ...options.prOverrides?.get(requested) };
        const number = pr.number ?? requested;
        return {
          stdout: JSON.stringify({
            number,
            url: pr.url ?? `https://github.com/owner/repo/pull/${number}`,
            headRefName: pr.headRefName ?? options.branch ?? "main",
            headRefOid: pr.headRefOid ?? options.headOid ?? "0123456789abcdef0123456789abcdef01234567",
            headRepository: pr.headRepository === null ? null : { nameWithOwner: pr.headRepository ?? "owner/repo" },
          }),
          stderr: "",
          code: 0,
        };
      }
      throw new Error(`Unexpected gh command: ${args.join(" ")}`);
    },
  };
}

async function fixture({ managed = false, pr = {}, onPrView, branch } = {}) {
  const root = await repository();
  const sessions = new FakeSessions(root);
  const actualBranch = branch ?? (managed ? "feature/pr-link" : "main");
  const prOverrides = new Map();
  const runner = mockedRunner({ branch: actualBranch, pr, prOverrides, onPrView, headOid: git(root, "rev-parse", "HEAD") });
  let cwd = await realpath(root);
  if (!managed && actualBranch !== "main") git(root, "checkout", "-b", actualBranch);
  if (managed) {
    const setupService = new WorkspaceService(root, { git: new GitRepository(root, runner), sessions });
    const setupState = await setupService.state();
    cwd = setupState.worktreePath(actualBranch);
    await mkdir(dirname(cwd), { recursive: true });
    git(root, "worktree", "add", "-b", actualBranch, cwd);
  }
  const service = new WorkspaceService(cwd, { git: new GitRepository(cwd, runner), sessions });
  const { state, record: initialRecord } = await mapWorkspace(service, sessions, actualBranch, cwd);
  const head = git(cwd, "rev-parse", "HEAD");
  const record = {
    ...initialRecord,
    name: "PR workspace",
    description: "Keep this label",
    baseBranch: "release",
    baseOid: git(root, "rev-parse", "HEAD"),
  };
  await state.putWorkspace(record);
  await state.putLast(record);
  await state.acquireLease(record);
  const savedRecord = await state.getWorkspace(actualBranch);
  return { root, cwd, service, sessions, state, runner, prOverrides, branch: actualBranch, record: savedRecord, head };
}

function appendMetadata(sessions, record, entries) {
  return (metadata) => {
    appendFileSync(record.session, `${JSON.stringify({
      type: "custom",
      id: `link-${entries.length + 1}`,
      parentId: null,
      timestamp: new Date().toISOString(),
      customType: "pi-workspace",
      data: metadata,
    })}\n`);
    sessions.entries.set(record.session, metadata);
    entries.push(metadata);
  };
}

async function link(ctx, target = { type: "pr", number: 42 }, append = () => {}) {
  return ctx.service.linkPullRequest(target, { branch: ctx.branch, session: ctx.record.session }, append);
}

test("links multiple PRs to primary and managed workspaces without changing checkout or lease", async (t) => {
  for (const managed of [false, true]) {
    await t.test(managed ? "managed" : "primary", async () => {
      const ctx = await fixture({ managed });
      try {
        const dirtyFile = join(ctx.cwd, "dirty-local-file.txt");
        await writeFile(dirtyFile, "keep dirty files\n");
        const leaseBefore = await readFile(ctx.state.leasePath(ctx.record.session), "utf8");
        const entries = [];
        const appended = appendMetadata(ctx.sessions, ctx.record, entries);
        const result = await link(ctx, { type: "pr", number: 42 }, appended);

        assert.equal(result.branch, ctx.branch);
        assert.deepEqual(result.pr, {
          number: 42,
          url: "https://github.com/owner/repo/pull/42",
          baseRepository: "owner/repo",
          headRepository: "owner/repo",
          headRef: ctx.branch,
          headOid: ctx.head,
        });
        assert.deepEqual(entries, [{
          repository: ctx.state.commonDir,
          branch: ctx.branch,
          cwd: ctx.cwd,
          prs: [result.pr],
        }]);
        const second = await link(ctx, { type: "pr", number: 43 }, appended);
        assert.deepEqual(second, {
          branch: ctx.branch,
          pr: { ...result.pr, number: 43, url: "https://github.com/owner/repo/pull/43" },
        });
        assert.deepEqual(entries[1], { ...entries[0], prs: [result.pr, second.pr] });
        const urls = [result.pr.url, second.pr.url];
        assert.deepEqual(git(ctx.root, "config", "--local", "--get-all", ctx.state.prKey(ctx.branch)).split("\n"), urls);
        assert.equal(git(ctx.cwd, "rev-parse", "HEAD"), ctx.head);
        assert.equal(git(ctx.cwd, "branch", "--show-current"), ctx.branch);
        assert.equal(await readFile(dirtyFile, "utf8"), "keep dirty files\n");
        assert.equal(await readFile(ctx.state.leasePath(ctx.record.session), "utf8"), leaseBefore);
        assert.equal(ctx.runner.calls.some(({ command, args }) => command === "git"
          && ["checkout", "switch", "reset", "push"].includes(args[0])), false);

        const freshService = new WorkspaceService(ctx.cwd, {
          git: new GitRepository(ctx.cwd, ctx.runner),
          sessions: ctx.sessions,
        });
        const persisted = await (await freshService.state()).getWorkspace(ctx.branch);
        assert.deepEqual(persisted.prs, [result.pr, second.pr]);
        assert.deepEqual(persisted.prUrls, urls);
        assert.equal(persisted.session, ctx.record.session);
        assert.equal(persisted.cwd, ctx.cwd);
        assert.equal(persisted.name, "PR workspace");
        assert.equal(persisted.description, "Keep this label");
        assert.equal(persisted.baseBranch, "release");
        assert.equal(persisted.baseOid, ctx.head);
        assert.equal(await (await freshService.state()).getLast(), ctx.branch);
        assert.deepEqual((await readWorkspaceSession(ctx.record.session)).metadata.prs, [result.pr, second.pr]);

        const retried = await link(ctx, { type: "pr", number: 42 }, appended);
        assert.deepEqual(retried, result);
        assert.equal(entries.length, 2);

        git(ctx.cwd, "commit", "--allow-empty", "-m", "Update PR head");
        const newHead = git(ctx.cwd, "rev-parse", "HEAD");
        ctx.prOverrides.set(43, { headRefOid: newHead });
        const refreshed = await link(ctx, { type: "pr", number: 43 }, appended);
        assert.deepEqual(refreshed, { branch: ctx.branch, pr: { ...second.pr, headOid: newHead } });
        assert.deepEqual(entries[2].prs, [result.pr, refreshed.pr]);
        assert.deepEqual((await ctx.state.getWorkspace(ctx.branch)).prs, [result.pr, refreshed.pr]);
        assert.deepEqual(git(ctx.root, "config", "--local", "--get-all", ctx.state.prKey(ctx.branch)).split("\n"), urls);
        assert.deepEqual(await link(ctx, { type: "pr", number: 43 }, appended), refreshed);
        assert.equal(entries.length, 3);
      } finally {
        await removeRepository(ctx.root);
      }
    });
  }
});

test("activates the mapped session by either linked PR but not by an unlinked PR", async () => {
  const ctx = await fixture({ branch: "feature/pr-link" });
  try {
    const appended = appendMetadata(ctx.sessions, ctx.record, []);
    const first = await link(ctx, { type: "pr", number: 42 }, appended);
    const second = await link(ctx, { type: "pr", number: 43 }, appended);
    const prs = [first.pr, second.pr];
    const urls = prs.map(({ url }) => url);
    const switched = [];

    for (const target of [{ type: "pr", number: 43, url: second.pr.url }, { type: "pr", number: 42 }]) {
      await ctx.state.releaseLease(ctx.record);
      git(ctx.root, "checkout", "main");
      const { record, createdSession } = await ctx.service.activate(target, {
        parallel: false,
        switchSession: switcher(switched),
      });
      assert.equal(record.session, ctx.record.session);
      assert.equal(createdSession, false);
      assert.deepEqual(record.prs, prs);
      assert.deepEqual((await ctx.state.getWorkspace(ctx.branch)).prUrls, urls);
      assert.equal(git(ctx.cwd, "branch", "--show-current"), ctx.branch);
    }

    await assert.rejects(ctx.service.activate({ type: "pr", number: 44 }, {
      parallel: false,
      switchSession: switcher(switched),
    }));
    assert.deepEqual(switched, [ctx.record.session, ctx.record.session]);
    assert.equal(ctx.runner.calls.some(({ command, args }) => command === "gh" && args[1] === "checkout"), false);
    assert.deepEqual((await ctx.state.getWorkspace(ctx.branch)).prs, prs);
    assert.equal(git(ctx.cwd, "rev-parse", "HEAD"), ctx.head);
  } finally {
    await removeRepository(ctx.root);
  }
});

test("PR lookups and divergence prompts leave the mutation lock free and recheck the local tip", async (t) => {
  const ctx = await fixture({ branch: "feature" });
  t.after(() => removeRepository(ctx.root));
  const run = ctx.runner.run.bind(ctx.runner);
  ctx.runner.run = async (command, args, options) => {
    if (command === "gh") assert.equal(await ctx.service.git.refOid(ctx.state.mutationLockRef), undefined);
    return run(command, args, options);
  };
  const target = { type: "pr", number: 42 };
  await link(ctx, target, appendMetadata(ctx.sessions, ctx.record, []));
  const calls = [];
  const options = { parallel: false, currentSession: ctx.record.session, switchSession: switcher(calls) };
  await ctx.service.activate(target, options);
  assert.deepEqual(calls, []);
  git(ctx.root, "commit", "--allow-empty", "-m", "local change");
  let changed;
  await assert.rejects(ctx.service.activate(target, {
    ...options,
    resolvePullRequestDivergence: async () => {
      await ctx.state.withMutationLock(async () => {
        git(ctx.root, "commit", "--allow-empty", "-m", "changed during prompt");
        changed = git(ctx.root, "rev-parse", "HEAD");
      });
      return "reset";
    },
  }));
  assert.equal(git(ctx.root, "rev-parse", "HEAD"), changed);
  assert.deepEqual(calls, []);
  await ctx.service.activate(target, { ...options, resolvePullRequestDivergence: async () => "reset" });
  assert.equal(git(ctx.root, "rev-parse", "HEAD"), ctx.head);
  assert.deepEqual(calls, []);
  assert.equal((await ctx.state.readLease(ctx.record.session)).pid, process.pid);
});

test("a failed repository lookup is retryable and an explicit verified link upgrades a saved reference", async (t) => {
  const ctx = await fixture({ branch: "feature" });
  t.after(() => removeRepository(ctx.root));
  const run = ctx.runner.run.bind(ctx.runner);
  let offline = true;
  ctx.runner.run = async (command, args, options) => {
    if (offline && command === "gh" && args[0] === "repo") return { code: 1, stdout: "", stderr: "HTTP 502" };
    return run(command, args, options);
  };
  const target = { type: "pr", number: 42, url: "https://github.com/owner/repo/pull/42" };
  const entries = [];
  const append = appendMetadata(ctx.sessions, ctx.record, entries);
  await assert.rejects(link(ctx, target, append));
  assert.equal((await ctx.state.getWorkspace(ctx.branch)).prs, undefined);
  assert.deepEqual(entries, []);
  offline = false;
  const tracked = await link(ctx, target, append);
  assert.equal(tracked.pr.headRef, ctx.branch);
  ctx.prOverrides.set(43, { headRepository: null });
  const other = { type: "pr", number: 43 };
  assert.equal((await link(ctx, other, append)).pr.referenceOnly, true);
  ctx.prOverrides.clear();
  const upgraded = await link(ctx, other, append);
  assert.equal(upgraded.pr.headRef, ctx.branch);
  assert.deepEqual((await ctx.state.getWorkspace(ctx.branch)).prs, [tracked.pr, upgraded.pr]);
  ctx.prOverrides.set(43, { headRepository: null });
  assert.deepEqual(await link(ctx, other, append), upgraded);
  assert.equal(entries.length, 3);
});

test("links other branches, forks, and unavailable heads as references", async (t) => {
  for (const [name, pr] of [
    ["other head branch", { headRefName: "other-branch" }],
    ["fork with the same branch name", { headRepository: "contributor/repo" }],
    ["deleted fork", { headRepository: null }],
  ]) {
    await t.test(name, async () => {
      const ctx = await fixture({ pr });
      try {
        const entries = [];
        const append = appendMetadata(ctx.sessions, ctx.record, entries);
        const result = await link(ctx, undefined, append);
        assert.deepEqual(result.pr, {
          number: 42,
          url: "https://github.com/owner/repo/pull/42",
          baseRepository: "owner/repo",
          referenceOnly: true,
        });
        assert.deepEqual(await link(ctx, undefined, append), result);
        assert.equal(entries.length, 1);
        assert.deepEqual((await ctx.state.getWorkspace(ctx.branch)).prs, [result.pr]);
        assert.deepEqual((await readWorkspaceSession(ctx.record.session)).metadata.prs, [result.pr]);
        assert.equal(git(ctx.cwd, "rev-parse", "HEAD"), ctx.head);
      } finally {
        await removeRepository(ctx.root);
      }
    });
  }
});

test("cross-repository links require a matching URL and cannot activate or update the workspace", async () => {
  const ctx = await fixture();
  try {
    const url = "https://github.com/other/repo/pull/42";
    ctx.prOverrides.set(42, { url, headRepository: "other/repo" });
    const entries = [];
    const append = appendMetadata(ctx.sessions, ctx.record, entries);
    await assert.rejects(link(ctx, undefined, append));
    await assert.rejects(link(ctx, { type: "pr", number: 42, url: "https://github.com/owner/repo/pull/42" }, append));
    assert.equal(entries.length, 0);
    const target = { type: "pr", number: 42, url };
    const { pr } = await link(ctx, target, append);
    assert.deepEqual(pr, { number: 42, url, baseRepository: "other/repo", referenceOnly: true });
    assert.deepEqual((await ctx.state.getWorkspace(ctx.branch)).prs, [pr]);
    await assert.rejects(ctx.service.activate(target, {
      parallel: false,
      switchSession: async () => assert.fail("A reference must not switch the session"),
      resolvePullRequestDivergence: async () => assert.fail("A reference must not update the branch"),
    }));
    assert.equal(git(ctx.cwd, "rev-parse", "HEAD"), ctx.head);
    assert.equal(ctx.runner.calls.some(({ command, args }) =>
      (command === "gh" && args[1] === "checkout") || (command === "git" && args[0] === "fetch")), false);
  } finally {
    await removeRepository(ctx.root);
  }
});

test("requires the saved current-session binding and its owned live lease", async (t) => {
  for (const scenario of ["branch", "session", "missing lease", "other lease"]) {
    await t.test(scenario, async () => {
      const ctx = await fixture();
      try {
        let binding = { branch: ctx.branch, session: ctx.record.session };
        if (scenario === "branch") binding.branch = "other-branch";
        if (scenario === "session") binding.session = `${ctx.record.session}.other`;
        if (scenario === "missing lease") await ctx.state.releaseLease(ctx.record);
        if (scenario === "other lease") {
          await ctx.state.releaseLease(ctx.record);
          await ctx.state.acquireLease(ctx.record, process.pid + 100_000);
        }
        const entries = [];
        await assert.rejects(ctx.service.linkPullRequest({ type: "pr", number: 42 }, binding,
          appendMetadata(ctx.sessions, ctx.record, entries)));
        assert.equal(entries.length, 0);
        assert.equal(gitSucceeds(ctx.root, "config", "--local", "--get-all", ctx.state.prKey(ctx.branch)), false);
      } finally {
        await removeRepository(ctx.root);
      }
    });
  }
});

test("restores all existing PR links when metadata append or config update fails", async (t) => {
  for (const failure of ["metadata append", "config update"]) {
    await t.test(failure, async () => {
      const ctx = await fixture();
      try {
        const appended = appendMetadata(ctx.sessions, ctx.record, []);
        const first = await link(ctx, { type: "pr", number: 42 }, appended);
        const second = await link(ctx, { type: "pr", number: 43 }, appended);
        const prs = [first.pr, second.pr];
        const prKey = ctx.state.prKey(ctx.branch);
        const sessionBefore = await readFile(ctx.record.session, "utf8");
        const leaseBefore = await readFile(ctx.state.leasePath(ctx.record.session), "utf8");
        if (failure === "metadata append") {
          await assert.rejects(link(ctx, { type: "pr", number: 44 }, () => {
            throw new Error("append failed");
          }), /append failed/);
        } else {
          const run = ctx.runner.run.bind(ctx.runner);
          let failOnce = true;
          ctx.runner.run = async (command, args, options) => {
            const result = await run(command, args, options);
            if (failOnce && command === "git" && args[0] === "config" && args.includes(prKey)
              && args.includes("https://github.com/owner/repo/pull/44")) {
              failOnce = false;
              throw new Error("config write failed");
            }
            return result;
          };
          await assert.rejects(link(ctx, { type: "pr", number: 44 }, () => {
            assert.fail("Metadata must not be appended after a config failure");
          }), /config write failed/);
        }
        assert.deepEqual(git(ctx.root, "config", "--local", "--get-all", prKey).split("\n"), prs.map(({ url }) => url));
        assert.deepEqual((await ctx.state.getWorkspace(ctx.branch)).prs, prs);
        assert.equal(await readFile(ctx.record.session, "utf8"), sessionBefore);
        assert.equal(await readFile(ctx.state.leasePath(ctx.record.session), "utf8"), leaseBefore);
      } finally {
        await removeRepository(ctx.root);
      }
    });
  }
});

test("rechecks branch and session binding after PR lookup", async (t) => {
  for (const drift of ["branch", "session"]) {
    await t.test(drift, async () => {
      let ctx;
      ctx = await fixture({ onPrView: async () => {
        if (drift === "branch") git(ctx.root, "checkout", "-b", "changed-during-lookup");
        else await ctx.state.setConfig(ctx.state.sessionKey(ctx.branch), `${ctx.record.session}.changed`);
      } });
      try {
        const entries = [];
        await assert.rejects(link(ctx, { type: "pr", number: 42 }, appendMetadata(ctx.sessions, ctx.record, entries)));
        assert.equal(entries.length, 0);
        assert.equal(gitSucceeds(ctx.root, "config", "--local", "--get-all", ctx.state.prKey(ctx.branch)), false);
      } finally {
        await removeRepository(ctx.root);
      }
    });
  }
});
