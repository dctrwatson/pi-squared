import { readdir } from "node:fs/promises";

import {
  test,
  assert,
  execFileSync,
  spawnSync,
  chmod,
  mkdir,
  mkdtemp,
  tmpdir,
  utimes,
  writeFile,
  readFile,
  realpath,
  rm,
  hostname,
  join,
  resolve,
  WorkspaceService,
  WORKSPACE_LAUNCH_CAPABILITIES,
  GitRepository,
  NodeProcessRunner,
  resolveLaunch,
  parseLauncherArguments,
  validateForwardedPiArguments,
  picker,
  git,
  gitSucceeds,
  repository,
  removeRepository,
  FakeSessions,
  switcher,
  mapWorkspace,
} from "./workspace-test-support.mjs";

test("launcher advertises prepared-launch validation support", () => {
  assert.deepEqual(WORKSPACE_LAUNCH_CAPABILITIES, { beforeActivate: true });
});

test("piw help has separate command forms, defaults, options, and examples", async () => {
  const plan = await resolveLaunch(["--help"], "/nonexistent/piw-help");
  assert.equal(plan.action, "help");
  assert.match(plan.output, /^Usage:\n  piw \[--list\] \[--global \| --local\]\n/);
  assert.match(plan.output, /\n  piw <target> \[launch options\]/);
  assert.match(plan.output, /\n  piw --current \[launch options\]/);
  assert.match(plan.output, /\n  piw new <branch>/);
  assert.match(plan.output, /\n  piw describe \[branch\] <label options>/);
  // The usage line shows the supported command syntax.
  assert.match(plan.output, /^  piw prune \[--dry-run\]$/m);
  assert.match(plan.output, /List workspaces \(does not start Pi\):/);
  assert.match(plan.output, /Inside a Git worktree: list this repository's workspaces/);
  assert.match(plan.output, /Outside a Git worktree: list all known workspaces/);
  assert.match(plan.output, /--profile <name>[\s\S]*does not load configuration/);
  assert.match(plan.output, /explicit local branches only/);
  assert.match(plan.output, /New options \(managed worktree by default\):/);
  assert.match(plan.output, /--no-worktree\s+Create the branch in the primary checkout instead/);
  assert.match(plan.output, /default: local main/);
  assert.match(plan.output, /Set one or both labels/);
  assert.match(plan.output, /empty quoted value \(""\) to clear a label/);
  assert.match(plan.output, /Examples:\n/);
  assert.match(plan.output, /piw '#123'/);
  assert.match(plan.output, /piw --current -- --model/);
  assert.ok(plan.output.trimEnd().split("\n").every((line) => line.length <= 80));
});

test("piw help exits successfully outside a repository without Git, gh, or Pi", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "piw-help-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fakeBin = join(root, "bin");
  await mkdir(fakeBin);
  for (const command of ["git", "gh", "pi"]) {
    await writeFile(join(fakeBin, command), `#!/usr/bin/env bash\necho ${command}-called >&2\nexit 91\n`);
    await chmod(join(fakeBin, command), 0o755);
  }
  let output;
  for (const flag of ["--help", "-h"]) {
    assert.deepEqual(parseLauncherArguments([flag]), { parallel: false, help: true, piArgs: [] });
    const result = spawnSync(resolve(process.cwd(), "bin/piw"), [flag], {
      cwd: root,
      env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}` },
      encoding: "utf8",
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.match(result.stdout, /^Usage:\n/);
    assert.ok(result.stdout.endsWith("\n"));
    if (output !== undefined) assert.equal(result.stdout, output);
    output = result.stdout;
  }
});

test("piw forwards help after -- to Pi", () => {
  for (const flag of ["--help", "-h"]) {
    assert.deepEqual(parseLauncherArguments(["--current", "--", flag]), {
      parallel: false, current: true, piArgs: [flag],
    });
  }
});

test("piw reserves its --dry-run option for prune", () => {
  assert.deepEqual(parseLauncherArguments(["prune"]), { parallel: false, prune: true, piArgs: [] });
  for (const args of [["prune", "--dry-run"], ["--dry-run", "prune"]]) {
    assert.deepEqual(parseLauncherArguments(args), { parallel: false, prune: true, dryRun: true, piArgs: [] });
  }
  for (const args of [[], ["--list"], ["--current"], ["feature"], ["new", "feature"], ["describe", "--name", "Feature"]]) {
    assert.throws(() => parseLauncherArguments([...args, "--dry-run"]), { name: "WorkspaceError" });
  }
  for (const args of [
    ["--dry-run", "--dry-run"], ["--dry-run=true"], ["--worktree"], ["--local"], ["--current"], ["feature"],
    ["--profile", "review"], ["--expect-session", "session.jsonl"], ["--"], ["--", "--dry-run"],
  ]) {
    assert.throws(() => parseLauncherArguments(["prune", ...args]), { name: "WorkspaceError" });
  }
  assert.deepEqual(parseLauncherArguments(["--current", "--", "--dry-run"]), {
    parallel: false, current: true, piArgs: ["--dry-run"],
  });
});

test("piw forwards dry-run and preserves the service result in the prune plan", async (t) => {
  const skipped = [{ branch: "active", reason: "Active lease" }];
  const dryRun = { pruned: [], wouldPrune: ["feature"], skipped };
  const realRun = { pruned: ["feature"], skipped, retainedPm: [{ branch: "feature", path: "/pm/feature" }] };
  const prune = t.mock.method(WorkspaceService.prototype, "prune", async (options) =>
    options?.dryRun ? dryRun : realRun,
  );
  assert.deepEqual(await resolveLaunch(["prune", "--dry-run"]), { action: "prune", ...dryRun });
  assert.deepEqual(await resolveLaunch(["prune"]), { action: "prune", ...realRun });
  assert.deepEqual(prune.mock.calls.map(({ arguments: args }) => args), [[{ dryRun: true }], []]);
});

test("piw --current uses the current branch without gh", async () => {
  const root = await repository();
  try {
    git(root, "checkout", "-b", "current");
    git(root, "branch", "newer");
    const sessions = new FakeSessions(root);
    const service = new WorkspaceService(root, { sessions });
    const current = await mapWorkspace(service, sessions, "current", root);
    const newer = await mapWorkspace(service, sessions, "newer", root);
    const future = new Date(Date.now() + 10_000);
    await utimes(newer.record.session, future, future);
    const fakeBin = join(root, ".git", "fake-bin");
    await mkdir(fakeBin, { recursive: true });
    await writeFile(join(fakeBin, "gh"), "#!/bin/sh\necho gh-called >&2\nexit 91\n");
    await chmod(join(fakeBin, "gh"), 0o755);

    const plan = JSON.parse(execFileSync(process.execPath, [
      "--experimental-strip-types",
      resolve(process.cwd(), "extensions/workspace/launcher.ts"),
      "--current",
    ], {
      cwd: root,
      env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}` },
      encoding: "utf8",
    }));

    assert.equal(plan.session, current.record.session);
    assert.equal(git(root, "branch", "--show-current"), "current");
  } finally {
    await removeRepository(root);
  }
});

test("piw --list reports local workspace status without starting Pi", async () => {
  const root = await repository();
  try {
    git(root, "checkout", "-b", "feature/list");
    const sessions = new FakeSessions(root);
    const service = new WorkspaceService(root, { sessions });
    const mapped = await mapWorkspace(service, sessions, "feature/list", root, [{
      number: 42,
      url: "https://github.com/a/b/pull/42",
      baseRepository: "a/b",
      headRepository: "a/b",
      headRef: "feature/list",
    }]);
    await mapped.state.acquireLease(mapped.record);

    const plan = await resolveLaunch(["--list"], root);
    assert.equal(plan.action, "list");
    assert.match(plan.output, /^BRANCH\s+PR\s+PLACEMENT\s+STATE\s+RECENT\s+PATH/m);
    assert.match(plan.output, /feature\/list\s+#42\s+primary\s+active \(PID \d+\)\s+now/);
    assert.ok(plan.output.includes(root));

    const output = execFileSync(resolve(process.cwd(), "bin/piw"), ["--list"], { cwd: root, encoding: "utf8" });
    assert.match(output, /feature\/list\s+#42\s+primary\s+active \(PID \d+\)\s+now/);
    assert.ok(output.includes(root));
    assert.equal(git(root, "branch", "--show-current"), "feature/list");
  } finally {
    await removeRepository(root);
  }
});

test("bare piw lists an active workspace without starting Pi", async () => {
  const root = await repository();
  try {
    git(root, "checkout", "-b", "first");
    const sessions = new FakeSessions(root);
    const service = new WorkspaceService(root, { sessions });
    const first = await mapWorkspace(service, sessions, "first", root);
    await first.state.acquireLease(first.record);

    const result = spawnSync(process.execPath, [
      "--experimental-strip-types",
      resolve(process.cwd(), "extensions/workspace/launcher.ts"),
    ], { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0);
    const plan = JSON.parse(result.stdout);
    assert.equal(plan.action, "list");
    assert.ok(plan.output.includes(`active (PID ${process.pid})`));
    assert.ok(plan.output.includes(first.record.cwd));
    assert.equal((await first.state.readLease(first.record.session))?.pid, process.pid);
    assert.equal(git(root, "branch", "--show-current"), "first");
  } finally {
    await removeRepository(root);
  }
});

test("an explicit piw branch opens a dormant serial mapping", async () => {
  const root = await repository();
  try {
    git(root, "branch", "a");
    git(root, "checkout", "-b", "b");
    const sessions = new FakeSessions(root);
    const service = new WorkspaceService(root, { sessions });
    const { record } = await mapWorkspace(service, sessions, "a", root);

    assert.equal((await service.list()).find((status) => status.record.branch === "a")?.stale, false);
    const plan = await resolveLaunch(["a"], root);
    assert.equal(plan.session, record.session);
    assert.equal(git(root, "branch", "--show-current"), "a");
  } finally {
    await removeRepository(root);
  }
});

test("a profile forwards explicit Pi resources with the workspace session", async () => {
  const root = await repository();
  try {
    git(root, "branch", "feature");
    const sessions = new FakeSessions(root);
    const service = new WorkspaceService(root, { sessions });
    const { state, record } = await mapWorkspace(service, sessions, "feature", root);

    const plan = await resolveLaunch([
      "--profile", "custom", "feature", "--", "--no-extensions", "-e", "/opt/custom/extension",
      "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files",
    ], root);

    assert.equal(plan.action, "launch");
    assert.equal(plan.session, record.session);
    assert.deepEqual(plan.args, [
      "--no-extensions", "-e", "/opt/custom/extension", "--no-skills",
      "--no-prompt-templates", "--no-themes", "--no-context-files",
    ]);
    assert.equal((await state.readLease(record.session))?.pid, process.pid);
    await state.releaseLease(record);
  } finally {
    await removeRepository(root);
  }
});

test("piw allows --agent-dir as a literal prompt after Pi's end-of-options marker", () => {
  assert.doesNotThrow(() => validateForwardedPiArguments(["--", "--agent-dir"]));
});

test("piw rejects agent directory flags and relative profile paths before activation", async () => {
  const root = await repository();
  try {
    const piw = resolve(process.cwd(), "bin/piw");
    for (const profile of [[], ["--profile", "review"]]) {
      for (const args of [["--agent-dir", "relative"], [`--agent-dir=${root}`]]) {
        const result = spawnSync(piw, [...profile, "new", "feature", "--", ...args], {
          cwd: root,
          encoding: "utf8",
        });
        assert.ifError(result.error);
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /PI_CODING_AGENT_DIR/);
      }
    }
    const result = spawnSync(piw, ["new", "feature"], {
      cwd: root,
      env: { ...process.env, PI_CODING_AGENT_DIR: "relative" },
      encoding: "utf8",
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /absolute path/);
    assert.equal(gitSucceeds(root, "rev-parse", "--verify", "feature"), false);
    assert.equal(git(root, "branch", "--show-current"), "main");
  } finally {
    await removeRepository(root);
  }
});

test("piw resumes the exact managed session with its lease, agent directory, and original Pi arguments", async () => {
  const root = await repository();
  try {
    const piw = resolve(process.cwd(), "bin/piw");
    const fakeBin = join(root, ".git", "fake-bin");
    const agentDir = join(root, ".git", "agent profile");
    await mkdir(fakeBin);
    await writeFile(join(fakeBin, "pi"), `#!/usr/bin/env node
console.log(JSON.stringify({
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  agentDir: process.env.PI_CODING_AGENT_DIR,
  pid: process.pid,
  hasResumeToken: Object.hasOwn(process.env, "OSC7577_TOKEN"),
}));
`, { mode: 0o755 });
    const env = {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      PI_CODING_AGENT_DIR: agentDir,
      OSC7577_TOKEN: "test-terminal-token",
      PIW_LEASE_PID: String(process.pid), // The CLI must not claim its parent's lease.
    };
    const piArgs = [
      "--no-extensions", "-e", "./review extension.ts", "-t", "read,grep", "--no-approve",
      "--", "", "line 1\nline 2", "literal $HOME * ' `quote`",
    ];
    const launch = (args, cwd = root) => spawnSync(piw, ["--profile", "review", ...args, "--", ...piArgs], {
      cwd,
      env,
      encoding: "utf8",
    });
    const initial = launch(["new", "feature"]);
    assert.ifError(initial.error);
    assert.equal(initial.status, 0, initial.stderr);
    const firstPi = JSON.parse(initial.stdout);
    const service = new WorkspaceService(root);
    const state = await service.state();
    const record = await state.getWorkspace("feature");
    assert.ok(record.session.startsWith(`${agentDir}/sessions/`));
    assert.equal((await readdir(join(agentDir, "workspace-repositories"))).length, 1);
    assert.equal(firstPi.cwd, record.cwd);
    assert.equal(firstPi.agentDir, agentDir);
    assert.equal(firstPi.hasResumeToken, false);
    const originalSession = await readFile(record.session, "utf8");

    const resumeArgs = ["--expect-session", record.session, "branch:feature"];
    await state.acquireLease(record);
    const busy = launch(resumeArgs, record.cwd);
    assert.ifError(busy.error);
    assert.equal(busy.status, 1, busy.stderr);
    assert.match(busy.stderr, /active in another Pi session/);
    assert.equal(busy.stdout, "");
    assert.equal((await state.readLease(record.session))?.pid, process.pid);
    await state.releaseLease(record);

    const resumed = launch(resumeArgs, record.cwd);
    assert.ifError(resumed.error);
    assert.equal(resumed.status, 0, resumed.stderr);
    const resumedPi = JSON.parse(resumed.stdout);
    // The launcher must pass the Pi argument vector through without changes.
    assert.deepEqual(resumedPi.argv, ["--session", record.session, ...piArgs]);
    assert.equal(resumedPi.cwd, record.cwd);
    assert.equal(resumedPi.agentDir, agentDir);
    assert.equal(resumedPi.hasResumeToken, false);
    assert.equal((await state.readLease(record.session))?.pid, resumedPi.pid);
    assert.equal(await readFile(record.session, "utf8"), originalSession);
    assert.equal((await state.getWorkspace("feature"))?.session, record.session);
  } finally {
    await removeRepository(root);
  }
});

test("piw strict resume refuses to relocate a saved session", async () => {
  const root = await repository();
  try {
    git(root, "checkout", "-b", "feature");
    const sessions = new FakeSessions(root);
    const service = new WorkspaceService(root, { sessions });
    const { state, record } = await mapWorkspace(service, sessions, "feature", root);
    const worktrees = git(root, "worktree", "list", "--porcelain");
    await assert.rejects(
      resolveLaunch(["--worktree", "--expect-session", record.session, "feature"], root),
      /requires the saved checkout/,
    );
    assert.equal(git(root, "worktree", "list", "--porcelain"), worktrees);
    assert.equal(git(root, "branch", "--show-current"), "feature");
    assert.equal((await state.getWorkspace("feature"))?.session, record.session);
    assert.equal(await state.readLease(record.session), undefined);
  } finally {
    await removeRepository(root);
  }
});

test("beforeActivate receives the prepared binding and rejects before workspace mutation", async () => {
  const root = await repository();
  try {
    const prepared = join(root, "prepared");
    git(root, "branch", "feature");
    git(root, "worktree", "add", prepared, "feature");
    const sessions = new FakeSessions(root);
    const service = new WorkspaceService(prepared, { sessions });
    const { state, record } = await mapWorkspace(service, sessions, "feature", prepared);
    const preparedCwd = await realpath(prepared);

    await assert.rejects(resolveLaunch(["--profile", "custom", "feature"], prepared, {
      beforeActivate: async (candidate) => {
        assert.deepEqual(candidate, { branch: "feature", cwd: preparedCwd, session: record.session });
        throw new Error("Profile rejected the candidate");
      },
    }), /Profile rejected the candidate/);

    assert.equal(git(root, "branch", "--show-current"), "main");
    assert.equal(git(prepared, "branch", "--show-current"), "feature");
    assert.equal(git(root, "config", "--local", "--get", state.sessionKey("feature")), record.session);
    assert.equal(await state.readLease(record.session), undefined);
  } finally {
    await removeRepository(root);
  }
});

test("beforeActivate rejects an unbound prepared branch without creating workspace state", async () => {
  const root = await repository();
  try {
    git(root, "checkout", "-b", "feature");
    const service = new WorkspaceService(root, { sessions: new FakeSessions(root) });
    const state = await service.state();
    const preparedCwd = await realpath(root);

    await assert.rejects(resolveLaunch(["feature"], root, {
      beforeActivate: async (candidate) => {
        assert.deepEqual(candidate, { branch: "feature", cwd: preparedCwd });
        throw new Error("Profile rejected an unbound candidate");
      },
    }), /Profile rejected an unbound candidate/);

    assert.equal(await state.getWorkspace("feature"), undefined);
    assert.equal(gitSucceeds(root, "config", "--local", "--get", state.sessionKey("feature")), false);
    await assert.rejects(resolveLaunch([], root, { beforeActivate: async () => {} }), /explicit existing local branch target/);

    git(root, "checkout", "main");
    let called = false;
    await assert.rejects(resolveLaunch(["feature"], root, {
      beforeActivate: async () => { called = true; },
    }), /Prepared checkout is not on local branch feature/);
    assert.equal(called, false);
  } finally {
    await removeRepository(root);
  }
});

test("beforeActivate refuses an uncertain binding without repairing it", async () => {
  const root = await repository();
  try {
    git(root, "checkout", "-b", "feature");
    const sessions = new FakeSessions(root);
    const service = new WorkspaceService(root, { sessions });
    const { state, record } = await mapWorkspace(service, sessions, "feature", root);
    await rm(record.session, { force: true });
    let called = false;

    await assert.rejects(resolveLaunch(["feature"], root, {
      beforeActivate: async () => { called = true; },
    }), /Prepared workspace binding is not valid/);

    assert.equal(called, false);
    assert.equal(git(root, "config", "--local", "--get", state.sessionKey("feature")), record.session);
    assert.equal(await state.readLease(record.session), undefined);
  } finally {
    await removeRepository(root);
  }
});

async function divergenceFixture(localAhead) {
  const root = await repository();
  const base = git(root, "rev-parse", "main");
  git(root, "checkout", "-b", "pr-branch");
  if (localAhead) {
    await writeFile(join(root, "local.txt"), "local\n");
    git(root, "add", "local.txt");
    git(root, "commit", "-m", "local");
  }
  const localOid = git(root, "rev-parse", "HEAD");
  git(root, "checkout", "-b", "remote-head", "main");
  await writeFile(join(root, "remote.txt"), "remote\n");
  git(root, "add", "remote.txt");
  git(root, "commit", "-m", "remote");
  const remoteOid = git(root, "rev-parse", "HEAD");
  git(root, "checkout", "pr-branch");
  const sessions = new FakeSessions(root);
  const baseService = new WorkspaceService(root, { sessions });
  const pr = {
    number: 42,
    url: "https://github.com/a/b/pull/42",
    baseRepository: "a/b",
    headRepository: "forker/project",
    headRef: "pr-branch",
    headOid: base,
  };
  await mapWorkspace(baseService, sessions, "pr-branch", root, [pr]);
  const calls = [];
  const nodeRunner = new NodeProcessRunner();
  const runner = {
    async run(command, args, options) {
      if (command !== "gh") return nodeRunner.run(command, args, options);
      calls.push(args);
      if (args[0] === "repo") return { code: 0, stdout: JSON.stringify({ nameWithOwner: "a/b" }), stderr: "" };
      if (args[0] === "pr" && args[1] === "view") {
        return {
          code: 0,
          stdout: JSON.stringify({
            number: 42,
            url: "https://github.com/a/b/pull/42",
            headRefName: "pr-branch",
            headRefOid: remoteOid,
            headRepository: { nameWithOwner: "forker/project" },
          }),
          stderr: "",
        };
      }
      throw new Error("PR divergence must not use gh checkout");
    },
  };
  return { root, localOid, remoteOid, calls, service: new WorkspaceService(root, { git: new GitRepository(root, runner), sessions }) };
}

test("trusted PR divergence keeps local commits, fast-forwards, resets with recovery, or cancels", async () => {
  const keep = await divergenceFixture(true);
  try {
    await keep.service.activate({ type: "pr", number: 42 }, {
      parallel: false,
      resolvePullRequestDivergence: async (divergence) => {
        assert.equal(divergence.canFastForward, false);
        return "keep-local";
      },
      switchSession: switcher([]),
    });
    assert.equal(git(keep.root, "rev-parse", "HEAD"), keep.localOid);
  } finally {
    await removeRepository(keep.root);
  }

  const fastForward = await divergenceFixture(false);
  try {
    await fastForward.service.activate({ type: "pr", number: 42 }, {
      parallel: false,
      resolvePullRequestDivergence: async (divergence) => {
        assert.equal(divergence.canFastForward, true);
        return "fast-forward";
      },
      switchSession: switcher([]),
    });
    assert.equal(git(fastForward.root, "rev-parse", "HEAD"), fastForward.remoteOid);
  } finally {
    await removeRepository(fastForward.root);
  }

  const reset = await divergenceFixture(true);
  try {
    await reset.service.activate({ type: "pr", number: 42 }, {
      parallel: false,
      resolvePullRequestDivergence: async () => "reset",
      switchSession: switcher([]),
    });
    assert.equal(git(reset.root, "rev-parse", "HEAD"), reset.remoteOid);
    const recovery = git(reset.root, "for-each-ref", "--format=%(refname)", "refs/pi-workspace/recovery").trim();
    assert.match(recovery, /^refs\/pi-workspace\/recovery\//);
    assert.equal(git(reset.root, "rev-parse", recovery), reset.localOid);
  } finally {
    await removeRepository(reset.root);
  }

  const cancel = await divergenceFixture(false);
  try {
    await assert.rejects(cancel.service.activate({ type: "pr", number: 42 }, {
      parallel: false,
      resolvePullRequestDivergence: async () => "cancel",
      switchSession: switcher([]),
    }), /activation was cancelled/);
    assert.equal(git(cancel.root, "rev-parse", "HEAD"), cancel.localOid);
  } finally {
    await removeRepository(cancel.root);
  }
});

test("PR reset requires a clean checkout and leaves no recovery ref on refusal", async () => {
  const fixture = await divergenceFixture(true);
  try {
    await writeFile(join(fixture.root, "dirty.txt"), "dirty\n");
    await assert.rejects(fixture.service.activate({ type: "pr", number: 42 }, {
      parallel: false,
      resolvePullRequestDivergence: async () => "reset",
      switchSession: switcher([]),
    }), /Refusing to change a checkout/);
    assert.equal(git(fixture.root, "rev-parse", "HEAD"), fixture.localOid);
    assert.equal(git(fixture.root, "for-each-ref", "--format=%(refname)", "refs/pi-workspace/recovery"), "");
  } finally {
    await removeRepository(fixture.root);
  }
});

test("noninteractive piw PR activation refuses a divergence without resetting", async () => {
  const fixture = await divergenceFixture(true);
  try {
    const fakeBin = join(fixture.root, ".git", "fake-bin");
    await mkdir(fakeBin, { recursive: true });
    await writeFile(join(fakeBin, "gh"), `#!/bin/sh
if [ "$1" = repo ]; then
  printf '%s\\n' '{"nameWithOwner":"a/b"}'
else
  printf '%s\\n' '{"number":42,"url":"https://github.com/a/b/pull/42","headRefName":"pr-branch","headRefOid":"${fixture.remoteOid}","headRepository":{"nameWithOwner":"forker/project"}}'
fi
`);
    await chmod(join(fakeBin, "gh"), 0o755);
    const result = spawnSync(process.execPath, [
      "--experimental-strip-types",
      resolve(process.cwd(), "extensions/workspace/launcher.ts"),
      "42",
    ], {
      cwd: fixture.root,
      env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}` },
      encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Run \/ws #42 in Pi to choose an update/);
    assert.equal(git(fixture.root, "rev-parse", "HEAD"), fixture.localOid);
  } finally {
    await removeRepository(fixture.root);
  }
});

test("a live primary lease blocks foreign explicit and bare serial activation", async () => {
  const root = await repository();
  try {
    git(root, "branch", "a");
    git(root, "checkout", "-b", "b");
    const sessions = new FakeSessions(root);
    const service = new WorkspaceService(root, { sessions });
    const b = await mapWorkspace(service, sessions, "b", root);
    await mapWorkspace(service, sessions, "a", root);
    await b.state.acquireLease(b.record);
    const foreignPid = process.pid + 100_000;

    await assert.rejects(service.activate({ type: "branch", branch: "a" }, {
      parallel: false,
      leasePid: foreignPid,
      switchSession: switcher([]),
    }), /Workspace b is active in another Pi session/);
    assert.equal(git(root, "branch", "--show-current"), "b");

    for (const args of [["--current"], ["a"]]) {
      const result = spawnSync(process.execPath, [
        "--experimental-strip-types",
        resolve(process.cwd(), "extensions/workspace/launcher.ts"),
        ...args,
      ], {
        cwd: root,
        env: { ...process.env, PIW_LEASE_PID: String(foreignPid) },
        encoding: "utf8",
      });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Workspace b is active in another Pi session|No inactive workspace\. Active: b/);
      assert.equal(git(root, "branch", "--show-current"), "b");
    }

    await assert.rejects(service.create({ branch: "serial-new", parallel: false }, {
      parallel: false,
      leasePid: foreignPid,
      switchSession: switcher([]),
    }), /Workspace b is active in another Pi session/);
    assert.equal(gitSucceeds(root, "rev-parse", "--verify", "serial-new"), false);
  } finally {
    await removeRepository(root);
  }
});

test("the primary lease owner can switch its serial workspace", async () => {
  const root = await repository();
  try {
    git(root, "branch", "a");
    git(root, "checkout", "-b", "b");
    const sessions = new FakeSessions(root);
    const service = new WorkspaceService(root, { sessions });
    const b = await mapWorkspace(service, sessions, "b", root);
    const a = await mapWorkspace(service, sessions, "a", root);
    await b.state.acquireLease(b.record);

    const result = await service.activate({ type: "branch", branch: "a" }, {
      parallel: false,
      leasePid: process.pid,
      switchSession: switcher([]),
    });
    assert.equal(result.record.session, a.record.session);
    assert.equal(git(root, "branch", "--show-current"), "a");
  } finally {
    await removeRepository(root);
  }
});

test("piw --worktree creates a worktree without changing a live primary checkout", async () => {
  const root = await repository();
  try {
    git(root, "branch", "a");
    git(root, "checkout", "-b", "b");
    const sessions = new FakeSessions(root);
    const service = new WorkspaceService(root, { sessions });
    const b = await mapWorkspace(service, sessions, "b", root);
    const a = await mapWorkspace(service, sessions, "a", root);
    await b.state.acquireLease(b.record);
    const foreignPid = process.pid + 100_000;

    const result = spawnSync(process.execPath, [
      "--experimental-strip-types",
      resolve(process.cwd(), "extensions/workspace/launcher.ts"),
      "--worktree",
      "a",
    ], {
      cwd: root,
      env: { ...process.env, PIW_LEASE_PID: String(foreignPid) },
      encoding: "utf8",
    });
    assert.equal(result.status, 0);
    assert.notEqual(JSON.parse(result.stdout).session, a.record.session);
    assert.equal(git(root, "branch", "--show-current"), "b");
  } finally {
    await removeRepository(root);
  }
});

test("a live lease remains active after its branch is renamed", async () => {
  const root = await repository();
  try {
    git(root, "checkout", "-b", "feature");
    const sessions = new FakeSessions(root);
    const service = new WorkspaceService(root, { sessions });
    const { state, record } = await mapWorkspace(service, sessions, "feature", root);
    await state.acquireLease(record);
    git(root, "branch", "-m", "feature", "renamed");

    const status = (await service.list()).find((candidate) => candidate.record.branch === "renamed");
    assert.equal(status?.active, true);
    await assert.rejects(service.activate({ type: "branch", branch: "renamed" }, {
      parallel: false,
      leasePid: process.pid + 100_000,
      switchSession: switcher([]),
    }), /Workspace renamed is active in another Pi session/);
  } finally {
    await removeRepository(root);
  }
});

test("parallel activation relocates a dormant serial workspace by forking its session", async () => {
  const root = await repository();
  try {
    git(root, "branch", "a");
    git(root, "checkout", "-b", "b");
    const sessions = new FakeSessions(root);
    const service = new WorkspaceService(root, { sessions });
    const a = await mapWorkspace(service, sessions, "a", root);

    const result = await service.activate({ type: "branch", branch: "a" }, {
      parallel: true,
      switchSession: switcher([]),
    });
    assert.equal(git(root, "branch", "--show-current"), "b");
    assert.notEqual(result.record.session, a.record.session);
    assert.equal(sessions.forks.length, 1);
    assert.equal(sessions.forks[0].source, a.record.session);
    assert.equal(git(root, "-C", result.record.cwd, "branch", "--show-current"), "a");
  } finally {
    await removeRepository(root);
  }
});

test("dirty files after a cancelled PR reset prevent rollback from resetting again", async () => {
  const fixture = await divergenceFixture(true);
  try {
    await assert.rejects(fixture.service.activate({ type: "pr", number: 42 }, {
      parallel: false,
      resolvePullRequestDivergence: async () => "reset",
      switchSession: async () => {
        await writeFile(join(fixture.root, "README.md"), "concurrent change\n");
        return { cancelled: true };
      },
    }), /switch was cancelled/);
    assert.equal(git(fixture.root, "rev-parse", "HEAD"), fixture.remoteOid);
    assert.match(git(fixture.root, "status", "--porcelain"), /README.md/);
    const recovery = git(fixture.root, "for-each-ref", "--format=%(refname)", "refs/pi-workspace/recovery").trim();
    assert.equal(git(fixture.root, "rev-parse", recovery), fixture.localOid);
  } finally {
    await removeRepository(fixture.root);
  }
});

test("the local picker omits an inactive serial workspace blocked by another owner", async () => {
  const root = await repository();
  try {
    git(root, "branch", "a");
    git(root, "checkout", "-b", "b");
    const sessions = new FakeSessions(root);
    const service = new WorkspaceService(root, { sessions });
    const b = await mapWorkspace(service, sessions, "b", root);
    await mapWorkspace(service, sessions, "a", root);
    await mkdir(b.state.leasesRoot, { recursive: true });
    await writeFile(b.state.leasePath(b.record.session), JSON.stringify({
      version: 1,
      repository: b.record.repository,
      branch: "b",
      session: b.record.session,
      pid: 12345,
      hostname: "other-host",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }));
    const notifications = [];
    let choices = [];
    await picker(service, {
      mode: "tui",
      cwd: root,
      ui: {
        select: async (_title, values) => {
          choices = values;
          return undefined;
        },
        notify: (...args) => notifications.push(args),
      },
    });

    assert.equal(choices.some((choice) => choice.startsWith("a")), false);
    assert.match(notifications[0][0], /b \(PID 12345/);
  } finally {
    await removeRepository(root);
  }
});
