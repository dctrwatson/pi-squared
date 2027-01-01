import { once } from "node:events";
import { lstat, readdir } from "node:fs/promises";
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { assertNoPlainSession, claimWorktree, protectPlainCheckout } from "../../extensions/workspace/pm.ts";
import { WorkspaceState } from "../../extensions/workspace/state.ts";
import {
  assert, git, GitRepository, hostname, join, mkdir, mkdtemp, NodeProcessRunner, readFile, realpath,
  removeRepository, repository, resolveLaunch, spawn, test, tmpdir, writeFile,
} from "./workspace-test-support.mjs";

async function stateAt(cwd) {
  const repo = new GitRepository(cwd);
  const paths = await repo.paths();
  return new WorkspaceState(repo, paths.commonDir, paths.primaryCwd, paths.currentCwd);
}

for (const layout of ["submodule", "separate Git directory"]) {
  test(`Git identifies the primary source in a ${layout}`, async (t) => {
    const root = await realpath(await repository());
    t.after(() => removeRepository(root));
    const source = join(root, "checkout space");
    if (layout === "submodule") {
      const origin = await repository();
      t.after(() => removeRepository(origin));
      git(root, "-c", "protocol.file.allow=always", "submodule", "add", "--", origin, source);
    } else {
      git(root, "init", "-q", "-b", "main", "--separate-git-dir", join(root, "admin"), source);
      git(source, "-c", "user.name=Tests", "-c", "user.email=tests@example.invalid", "commit", "--allow-empty", "-qm", "init");
    }
    const nested = join(source, "nested");
    await mkdir(nested);
    const state = await stateAt(nested);
    assert.equal(state.primaryCwd, source);
    assert.equal(state.currentCwd, source);
    assert.notEqual(state.commonDir, source);
    assert.equal((await state.git.worktrees())[0].cwd, source);
    assert.equal(await protectPlainCheckout(state), undefined);
    await assert.rejects(lstat(state.root), { code: "ENOENT" });

    const plan = await resolveLaunch(["--current"], nested);
    assert.equal(plan.cwd, source);
    assert.equal((await state.readLease(plan.session)).pid, process.pid);
    const linked = join(root, "linked");
    git(source, "worktree", "add", "-qb", "other", linked);
    if (layout === "separate Git directory") {
      // Git does not store a link back from an unconfigured separate directory.
      const independent = await resolveLaunch(["--current"], linked);
      assert.equal(independent.cwd, linked);
      await assert.rejects(resolveLaunch(["main"], linked), (error) => error.message.includes(state.commonDir));
      await assert.rejects(resolveLaunch(["new", "unavailable", "--no-worktree"], linked));
      assert.equal(git(source, "branch", "--show-current"), "main");
      git(source, "config", "core.worktree", "../checkout space");
    }
    const linkedState = await stateAt(linked);
    assert.equal(linkedState.primaryCwd, source);
    assert.equal(linkedState.currentCwd, linked);
  });
}

test("an unmarked linked checkout blocks removal after a peer claims it", async (t) => {
  const root = await realpath(await repository());
  t.after(() => removeRepository(root));
  const checkout = join(root, "ordinary\ncheckout ");
  git(root, "worktree", "add", "-qb", "other", checkout);
  const state = await stateAt(checkout);
  const peer = await stateAt(root);
  const configPath = join(state.commonDir, "config");
  const previousConfig = await readFile(configPath);
  const release = await protectPlainCheckout(state);
  assert.equal(typeof release, "function");
  t.after(release);
  assert.deepEqual(await readFile(configPath), previousConfig);
  assert.deepEqual(await readdir(checkout), [".git", "README.md"]);
  await assert.rejects(lstat(state.root), { code: "ENOENT" });
  const { marker } = await peer.withMutationLock(() => claimWorktree(peer, checkout));
  assert.ok(await readFile(marker, "utf8"));
  await assert.rejects(peer.withMutationLock(() => assertNoPlainSession(peer, checkout)));
  await release();
  await peer.withMutationLock(() => assertNoPlainSession(peer, checkout));
});

test("a normal worktree refresh uses one Git process", async (t) => {
  const root = await repository();
  t.after(() => removeRepository(root));
  const runner = new NodeProcessRunner();
  const run = t.mock.method(runner, "run");
  const repo = new GitRepository(root, runner);
  await repo.paths();
  assert.equal(run.mock.callCount(), 3);
  run.mock.resetCalls();
  await repo.worktrees();
  assert.equal(run.mock.callCount(), 1);
});

test("another Pi process waits for a short Git mutation", { timeout: 10_000 }, async (t) => {
  const root = await repository();
  t.after(() => removeRepository(root));
  const state = await stateAt(root);
  const gitModule = new URL("../../extensions/workspace/git.ts", import.meta.url).href;
  const stateModule = new URL("../../extensions/workspace/state.ts", import.meta.url).href;
  const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
    import { GitRepository } from ${JSON.stringify(gitModule)};
    import { WorkspaceState } from ${JSON.stringify(stateModule)};
    const git = new GitRepository(process.argv[1]);
    const paths = await git.paths();
    const state = new WorkspaceState(git, paths.commonDir, paths.primaryCwd);
    await state.withMutationLock(async () => {
      process.stdout.write("locked\\n");
      process.stdin.resume();
      await new Promise((done) => process.stdin.once("end", done));
    });
  `, root]);
  const closed = once(child, "close");
  t.after(async () => {
    child.stdin.end();
    await closed;
  });
  const [ready] = await Promise.race([
    once(child.stdout, "data"),
    closed.then((outcome) => { throw new Error(`Holder exited: ${outcome}`); }),
  ]);
  assert.equal(String(ready), "locked\n");
  // Keep this protocol test independent of Git process delays on a loaded host.
  let clock = 0;
  t.mock.method(performance, "now", () => (clock += 25));
  const refOid = state.git.refOid.bind(state.git);
  let released = false;
  t.mock.method(state.git, "refOid", async (ref) => {
    const oid = await refOid(ref);
    if (oid && !released) {
      released = true;
      await delay(20);
      child.stdin.end();
    }
    return oid;
  });
  await state.withMutationLock(async () => assert.ok(released));
  assert.deepEqual(await closed, [0, null]);
  assert.equal(await state.git.refOid(state.mutationLockRef), undefined);
});

test("a nested mutation does not wait for its own PID", async (t) => {
  const root = await repository();
  t.after(() => removeRepository(root));
  const state = await stateAt(root);
  const refOid = t.mock.method(state.git, "refOid");
  await state.withMutationLock(async () => {
    await assert.rejects(state.withMutationLock(async () => assert.fail("Unexpected lock acquisition")));
    assert.equal(refOid.mock.callCount(), 1);
  });
});

test("a malformed or foreign Git lock is not removed", async (t) => {
  const root = await repository();
  t.after(() => removeRepository(root));
  const state = await stateAt(root);
  for (const owner of [{}, { version: 1, pid: 2147483647, hostname: `${hostname()}-other`, token: "foreign", startedAt: new Date().toISOString() }]) {
    const oid = await state.git.writeBlob(JSON.stringify(owner));
    assert.ok(await state.git.updateRef(state.mutationLockRef, oid, "0".repeat(oid.length)));
    await assert.rejects(state.withMutationLock(async () => assert.fail("Unexpected lock acquisition")));
    assert.equal(await state.git.refOid(state.mutationLockRef), oid);
    assert.ok(await state.git.updateRef(state.mutationLockRef, undefined, oid));
  }
});

test("lease publication preserves the previous file until refresh and rejects an invalid lease", async (t) => {
  const root = await repository();
  t.after(() => removeRepository(root));
  const state = await stateAt(root);
  const record = { repository: state.commonDir, branch: "main", session: join(root, "session.jsonl") };
  const path = state.leasePath(record.session);
  await mkdir(state.leasesRoot, { recursive: true });
  for (const content of ["", JSON.stringify({ version: 1, repository: state.commonDir, session: "elsewhere", pid: 2147483647 })]) {
    await writeFile(path, content);
    await assert.rejects(state.acquireLease(record), (error) => error.message.includes(path));
    assert.equal(await readFile(path, "utf8"), content);
  }
  const cleanRecord = { ...record, session: join(root, "other.jsonl") };
  const lease = await state.acquireLease(cleanRecord);
  const cleanPath = state.leasePath(cleanRecord.session);
  const oldInode = (await lstat(cleanPath)).ino;
  const refreshed = await state.acquireLease({ ...cleanRecord, branch: "next" });
  assert.notEqual((await lstat(cleanPath)).ino, oldInode, "refresh replaces the inode instead of truncating it");
  assert.equal(refreshed.startedAt, lease.startedAt);
  assert.equal(refreshed.branch, "next");
  assert.deepEqual(await state.readLease(cleanRecord.session), refreshed);
  await writeFile(cleanPath, JSON.stringify({ ...refreshed, pid: 2147483647 }));
  const reclaimed = await state.acquireLease(cleanRecord);
  assert.equal(reclaimed.pid, process.pid);
  assert.deepEqual((await readdir(state.leasesRoot)).sort(), [path, cleanPath].map((item) => basename(item)).sort());
});
