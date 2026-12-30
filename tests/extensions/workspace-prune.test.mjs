import { lstat } from "node:fs/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { WORKSPACE_SESSION_TYPE } from "../../extensions/workspace/sessions.ts";
import {
  assert, chmod, dirname, execFileSync, git, GitRepository, hostname, join, mkdir, NodeProcessRunner, readFile,
  realpath, removeRepository, repository, resolve, rm, stableHash, switcher, test, workspaceMetadata,
  workspaceExtension, WorkspaceService, writeFile,
} from "./workspace-test-support.mjs";

const repo = "owner/repo";
const branch = "feature/work";
const url = `https://github.com/${repo}/pull/42`;
const json = (data) => ({ code: 0, stdout: JSON.stringify(data), stderr: "" });

async function fixture(t, kind = "new") {
  const root = await realpath(await repository());
  t.after(() => removeRepository(root));
  const head = git(root, "rev-parse", "main");
  const github = {
    repository: repo,
    pr: { number: 42, url, state: "MERGED", headRefName: branch, headRefOid: head, headRepository: { nameWithOwner: repo } },
    calls: [],
  };
  const runner = new NodeProcessRunner();
  const run = runner.run.bind(runner);
  runner.run = async (command, args, options) => {
    if (command !== "gh") return run(command, args, options);
    github.calls.push(args);
    if (args[0] === "repo") return json({ nameWithOwner: github.repository });
    if (args[0] !== "pr" || args[1] !== "view") throw new Error("Unexpected network command");
    if (github.view) return github.view(args[2]);
    return json(github.pr);
  };
  const createService = (cwd) => new WorkspaceService(cwd, { git: new GitRepository(cwd, runner) });
  const service = createService(root);
  const state = await service.state();
  let record;
  let pm;
  if (kind === "adopt" || kind === "plain") {
    const cwd = join(state.commonDir, "pi-worktrees", branch);
    git(root, "worktree", "add", "-q", "-b", branch, cwd);
    const linked = createService(cwd);
    if (kind === "adopt") {
      const manager = SessionManager.create(cwd);
      manager.appendMessage({ role: "user", content: "working", timestamp: Date.now() });
      const adopted = await linked.adopt(manager.getSessionFile(), manager.getSessionId(), (metadata) => {
        manager.appendCustomEntry(WORKSPACE_SESSION_TYPE, metadata);
      });
      record = adopted.record;
      pm = adopted.pm.root;
    } else {
      record = (await linked.activate({ type: "current" }, { parallel: false, switchSession: switcher([]) })).record;
      pm = join(dirname(cwd), "pm");
      git(root, "init", "-q", pm);
    }
  } else if (kind === "legacy") {
    const cwd = join(root, ".ws", stableHash(branch), "src");
    git(root, "worktree", "add", "-q", "-b", branch, cwd);
    pm = join(dirname(cwd), "pm");
    await service.git.initializeWorkspacePm(pm);
    const metadata = workspaceMetadata(state.commonDir, branch, cwd);
    record = { ...metadata, version: 2, session: await service.sessions.create(metadata), updatedAt: new Date().toISOString() };
    await state.putWorkspace(record);
    await state.acquireLease(record);
  } else {
    if (kind === "external") {
      pm = join(root, "existing PM");
      git(root, "init", "-q", pm);
    }
    record = (await service.create({ branch, parallel: true, pm }, { parallel: true, switchSession: switcher([]) })).record;
    pm ??= join(dirname(record.cwd), "pm");
  }
  const { session, cwd } = record;
  const manager = SessionManager.open(session);
  const source = createService(cwd);
  const link = async (number) => source.linkPullRequest({ type: "pr", number }, record, (metadata) => {
    manager.appendCustomEntry(WORKSPACE_SESSION_TYPE, metadata);
  });
  if (kind === "reference") github.pr.headRefName = "other";
  await link(42);
  github.calls.length = 0;
  await state.releaseLease(record);
  return { root, state, service, source, github, record, cwd, pm, link, head };
}

async function commitPm(pm) {
  await writeFile(join(pm, "decision.md"), "keep these records\n");
  git(pm, "add", "decision.md");
  git(pm, "-c", "user.name=PM", "-c", "user.email=pm@example.invalid", "commit", "-qm", "decision");
  return git(pm, "rev-parse", "HEAD");
}

for (const kind of ["new", "adopt", "external", "legacy"]) {
  test(`prune checks GitHub and keeps the session, branch, and PM history (${kind})`, async (t) => {
    const { root, state, service, github, record, cwd, pm, head } = await fixture(t, kind);
    const pmCommit = await commitPm(pm);
    const transcript = await readFile(record.session);
    const config = await readFile(join(state.commonDir, "config"));
    const before = git(root, "worktree", "list", "--porcelain");
    const sibling = join(dirname(cwd), "unrelated");
    await writeFile(sibling, "keep");
    const dry = await service.prune({ dryRun: true });
    assert.deepEqual(dry, { pruned: [], wouldPrune: [branch], skipped: [] });
    assert.equal(git(root, "worktree", "list", "--porcelain"), before);
    assert.deepEqual(await readFile(join(state.commonDir, "config")), config);
    assert.equal(git(pm, "rev-parse", "HEAD"), pmCommit);
    const result = await service.prune();
    assert.deepEqual(result.skipped, []);
    assert.deepEqual(result.pruned, [branch]);
    const retained = result.retainedPm[0].path;
    if (kind === "external" || kind === "adopt") assert.equal(retained, pm);
    if (kind === "external") await assert.rejects(lstat(join(dirname(cwd), "pm")), { code: "ENOENT" });
    assert.equal(git(retained, "rev-parse", "HEAD"), pmCommit);
    assert.equal(await readFile(join(retained, "decision.md"), "utf8"), "keep these records\n");
    assert.deepEqual(await readFile(record.session), transcript);
    assert.equal(git(root, "rev-parse", branch), head);
    assert.equal(await state.getWorkspace(branch), undefined);
    assert.equal(await state.getLast(), undefined);
    assert.equal(await state.getConfig(state.worktreeIdKey(branch)), undefined);
    assert.equal(await readFile(sibling, "utf8"), "keep");
    await assert.rejects(lstat(cwd), { code: "ENOENT" });
    assert.equal(await service.git.findWorktree(branch), undefined);
    assert.deepEqual((await service.prune()).pruned, []);
    const views = github.calls.filter(([op]) => op === "pr");
    assert.equal(views.length, 2);
    assert.ok(views.every((args) => args[2] === url && args.at(-1).split(",").includes("state")));
  });
}

test("piw prune --dry-run and piw prune use the same GitHub check from the primary checkout", async (t) => {
  const { root, record, state, github, cwd, pm } = await fixture(t, "adopt");
  const bin = join(root, "bin");
  await mkdir(bin);
  const gh = join(bin, "gh");
  await writeFile(gh, `#!/usr/bin/env node
const [command, action, target] = process.argv.slice(2);
if (command === "repo" && action === "view") console.log(JSON.stringify({ nameWithOwner: "${repo}" }));
else if (command === "pr" && action === "view" && target === "${url}") console.log(${JSON.stringify(JSON.stringify(github.pr))});
else process.exit(1);
`);
  await chmod(gh, 0o755);
  const prune = (...args) => execFileSync(resolve("bin/piw"), ["prune", ...args], {
    cwd: root, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  });
  assert.ok(prune("--dry-run").includes(branch));
  assert.equal((await state.getWorkspace(branch)).session, record.session);
  assert.equal(git(cwd, "branch", "--show-current"), branch);
  assert.ok(prune().includes(pm));
  await assert.rejects(lstat(cwd), { code: "ENOENT" });
  assert.equal(await state.getWorkspace(branch), undefined);
});

test("no PR state, open, closed, invalid, changed, and unverifiable PRs do not authorize removal", async (t) => {
  const { service, github, state, record, cwd } = await fixture(t);
  const merged = github.pr;
  for (const override of [
    { state: undefined }, { state: "OPEN" }, { state: "CLOSED" }, { number: 41 }, { url: `${url}1` },
    { headRefName: "other" }, { headRepository: null }, { headRepository: { nameWithOwner: "fork/repo" } },
    { headRefOid: undefined }, { headRefOid: "f".repeat(40) },
  ]) {
    github.pr = { ...merged, ...override };
    const result = await service.prune();
    assert.deepEqual(result.pruned, []);
    assert.equal(result.skipped[0].branch, branch);
  }
  github.pr = merged;
  github.repository = "other/repo";
  assert.deepEqual((await service.prune()).pruned, []);
  github.repository = repo;
  for (const response of [{ code: 0, stdout: "{", stderr: "" }, { code: 1, stdout: "", stderr: "network error" }]) {
    github.view = () => response;
    assert.deepEqual((await service.prune()).pruned, []);
  }
  github.view = undefined;
  git(cwd, "commit", "--allow-empty", "-qm", "local work after merge");
  assert.deepEqual((await service.prune()).pruned, []);
  assert.equal((await state.getWorkspace(branch)).session, record.session);
  assert.equal(git(cwd, "branch", "--show-current"), branch);
});

test("all tracked PRs must be merged; references neither authorize nor block removal", async (t) => {
  const { service, state, github, record, link } = await fixture(t);
  const second = { ...github.pr, number: 43, url: `${url.slice(0, -1)}3`, state: "OPEN" };
  const reference = { ...second, number: 44, url: `${url.slice(0, -1)}4`, headRefName: "other" };
  github.view = (target) => json([github.pr, second, reference].find((pr) => target === pr.url || target === String(pr.number)));
  await state.acquireLease(record);
  await link(43);
  await link(44);
  await state.releaseLease(record);
  const saved = await state.getWorkspace(branch);
  assert.equal(saved.prs.at(-1).referenceOnly, true);
  assert.deepEqual((await service.prune()).pruned, []);
  second.state = "MERGED";
  assert.deepEqual((await service.prune()).pruned, [branch]);
  assert.equal(github.calls.some((args) => args[2] === reference.url), false);
});

test("a reference alone never authorizes removal", async (t) => {
  const { github, state, service } = await fixture(t, "reference");
  assert.equal((await state.getWorkspace(branch)).prs[0].referenceOnly, true);
  github.pr.headRefName = branch;
  assert.deepEqual((await service.prune()).pruned, []);
  assert.deepEqual(github.calls, []);
});

test("prune cannot break another workspace's link to a sibling PM repository", async (t) => {
  const { pm, service, cwd } = await fixture(t);
  const other = await service.create({ branch: "another", parallel: true, pm }, {
    parallel: true, switchSession: switcher([]),
  });
  assert.deepEqual((await service.prune()).pruned, []);
  assert.equal(await realpath(join(dirname(other.record.cwd), "pm")), pm);
  assert.equal(git(cwd, "branch", "--show-current"), branch);
});

test("prune leaves unfinished merge recovery data for manual inspection", async (t) => {
  const { state, service, record } = await fixture(t, "legacy");
  const key = `branch.${branch}.pi-workspace-merge-cleanup`;
  await state.setConfig(key, "incomplete");
  assert.deepEqual((await service.prune()).pruned, []);
  assert.equal((await state.getWorkspace(branch)).session, record.session);
  assert.equal(await state.getConfig(key), "incomplete");
});

test("a bound but unadopted worktree is not a prune candidate, even with matching PR and sibling PM", async (t) => {
  const { cwd, github, service, state, record } = await fixture(t, "plain");
  assert.deepEqual((await service.prune({ dryRun: true })).wouldPrune, []);
  assert.deepEqual((await service.prune()).pruned, []);
  assert.deepEqual(github.calls, []);
  assert.equal(git(cwd, "branch", "--show-current"), branch);
  assert.equal((await state.getWorkspace(branch)).session, record.session);
});

for (const kind of ["adopt", "new"]) {
  test(`replacing the worktree at the same path cannot transfer permission to prune (${kind})`, async (t) => {
    const { root, cwd, service, record, state } = await fixture(t, kind);
    git(root, "worktree", "remove", cwd);
    git(root, "worktree", "add", "-q", cwd, branch);
    assert.deepEqual((await service.prune()).pruned, []);
    assert.equal(git(cwd, "branch", "--show-current"), branch);
    assert.equal((await state.getWorkspace(branch)).session, record.session);
  });
}

test("current, live, locked, dirty, and uncertain workspaces stay intact after PR merge", async (t) => {
  const { service, source, root, cwd, pm, record, state } = await fixture(t, "adopt");
  const skip = async (target = service) => {
    const result = await target.prune();
    assert.deepEqual(result.pruned, []);
    assert.equal(result.skipped[0].branch, branch);
    assert.equal(git(cwd, "branch", "--show-current"), branch);
    assert.equal((await state.getWorkspace(branch)).session, record.session);
  };
  await skip(source);
  await state.acquireLease(record);
  await skip();
  await state.releaseLease(record);
  const leasePath = state.leasePath(record.session);
  await writeFile(leasePath, "{broken");
  await skip();
  assert.equal(await readFile(leasePath, "utf8"), "{broken");
  await rm(leasePath);
  git(root, "worktree", "lock", cwd);
  await skip();
  git(root, "worktree", "unlock", cwd);
  for (const dir of [cwd, pm]) {
    const file = join(dir, "untracked.txt");
    await writeFile(file, "uncommitted work");
    await skip();
    assert.equal(await readFile(file, "utf8"), "uncommitted work");
    await rm(file);
  }
  const old = { ...await state.acquireLease(record), hostname: hostname(), pid: 2147483647 };
  await writeFile(leasePath, JSON.stringify(old));
  assert.deepEqual((await service.prune({ dryRun: true })).wouldPrune, [branch]);
  assert.deepEqual(await state.readLease(record.session), old);
  assert.deepEqual((await service.prune()).pruned, [branch]);
  assert.equal(await state.readLease(record.session), undefined);
});

test("plain Pi in an adopted checkout blocks prune without owning a workspace or changing the binding", async (t) => {
  const { cwd, state, record, service } = await fixture(t, "adopt");
  const handlers = new Map();
  workspaceExtension({
    registerCommand() {},
    on(event, handler) { handlers.set(event, handler); },
  });
  const ctx = {
    cwd,
    sessionManager: SessionManager.open(record.session),
    ui: { notify() {} },
    shutdown() { assert.fail("A plain Pi session must stay open"); },
  };
  await handlers.get("session_start")({}, ctx);
  assert.equal(await state.readLease(record.session), undefined);
  assert.deepEqual(handlers.get("resources_discover")(), { skillPaths: [] });
  assert.deepEqual((await service.prune()).pruned, []);
  assert.equal((await state.getWorkspace(branch)).session, record.session);
  await handlers.get("session_shutdown")({ reason: "quit" }, ctx);
  assert.deepEqual((await service.prune()).pruned, [branch]);
});

test("prune does not delete ignored local files even if Git reports a clean checkout", async (t) => {
  const { cwd, state, service } = await fixture(t, "adopt");
  const local = join(cwd, ".env");
  await writeFile(join(state.commonDir, "info", "exclude"), "\n.env\n", { flag: "a" });
  await writeFile(local, "local settings");
  assert.equal(git(cwd, "status", "--porcelain"), "");
  assert.deepEqual((await service.prune({ dryRun: true })).wouldPrune, []);
  assert.deepEqual((await service.prune()).pruned, []);
  assert.equal(await readFile(local, "utf8"), "local settings");
});

test("prune rechecks leases and branch tips after GitHub replies", async (t) => {
  const { github, cwd, service, state, record } = await fixture(t);
  github.view = async () => {
    await state.acquireLease(record);
    return json(github.pr);
  };
  assert.deepEqual((await service.prune()).pruned, []);
  assert.equal((await state.readLease(record.session)).pid, process.pid);
  await state.releaseLease(record);
  github.view = () => {
    git(cwd, "commit", "--allow-empty", "-qm", "new local work");
    return json(github.pr);
  };
  assert.deepEqual((await service.prune()).pruned, []);
  assert.notEqual(git(cwd, "rev-parse", "HEAD"), github.pr.headRefOid);
});

test("a failed git worktree remove preserves the binding, PM, labels and PRs for a retry", async (t) => {
  const { service, state, cwd, pm } = await fixture(t);
  await service.describe({ branch, name: "saved name" });
  const previous = await state.getWorkspace(branch);
  const remove = service.git.removeWorktree;
  let bindingAtRemoval;
  service.git.removeWorktree = async () => {
    bindingAtRemoval = await state.getWorkspace(branch);
    throw new Error("worktree removal failed");
  };
  assert.deepEqual((await service.prune()).pruned, []);
  assert.equal(await state.getLast(), branch);
  assert.equal(bindingAtRemoval.session, previous.session);
  const restored = await state.getWorkspace(branch);
  assert.deepEqual({ ...restored, updatedAt: previous.updatedAt }, previous);
  assert.equal(await realpath(cwd), cwd);
  assert.equal(await realpath(pm), pm);
  service.git.removeWorktree = remove;
  assert.deepEqual((await service.prune()).pruned, [branch]);
});
