import {
  test, assert, readFile, writeFile, join, skillDir, run, git, createFixture, commitFile,
  parseOutput, prepare, setExistingPR, mkdir,
} from "./publish-pr-test-support.mjs";

function publish(fixture, state, args, options = {}) {
  return run("bash", [join(skillDir, "publish-pr.sh"), "--state", state, ...args], {
    cwd: fixture.work,
    env: fixture.env,
    ...options,
  });
}

async function existingBranch(t, overrides) {
  const fixture = await createFixture(t);
  git(fixture.work, "checkout", "-b", "feature");
  commitFile(fixture.work, "first.txt", "first\n", "feat: start feature");
  git(fixture.work, "push", "-u", "origin", "feature");
  const pr = await setExistingPR(fixture, overrides);
  return { fixture, pr };
}

test("a summary and one inline group publish only the new commit to an existing PR", async (t) => {
  const { fixture, pr } = await existingBranch(t);
  const checkpoint = commitFile(fixture.work, "next.txt", "next\n", "pi: extend | feature");
  const { output } = prepare(fixture, "--summary", "--mode", "push");
  assert.equal(output.CHECKPOINTS, "1");
  const subject = "feat: extend the feature";
  const body = "Keep a | b and `c` intact.\n\nSecond paragraph.\nA tab:\t✓";
  const published = publish(fixture, output.STATE, ["--push-only", "21", "--commit", "1", `${subject}\n\n${body}`]);
  const { STATE, NEW_COMMITS, RESULT } = parseOutput(published.stdout);
  const cleaned = JSON.parse(await readFile(STATE, "utf8"));
  const result = JSON.parse(await readFile(RESULT, "utf8"));
  assert.equal(git(fixture.work, "rev-parse", cleaned.backup_ref), checkpoint);
  assert.equal(git(fixture.origin, "rev-parse", "feature"), cleaned.head);
  assert.equal(git(fixture.origin, "rev-parse", "feature^"), pr.headRefOid);
  assert.deepEqual(result.commits.map(({ sha }) => sha), [pr.headRefOid, cleaned.head]);
  assert.equal(result.commits[0].body, "");
  assert.equal(result.commits[1].subject, subject);
  assert.equal(result.commits[1].body, body);
  assert.equal(NEW_COMMITS, result.commits[1].markdown);
  assert.doesNotMatch(await readFile(join(fixture.ghData, "gh.log"), "utf8"), /pr create|pr edit/);
});

test("a clean history needs no plan and only the last ten new links go to stdout", async (t) => {
  // The current PR body can exceed the Linux limit for a single command argument.
  const { fixture, pr } = await existingBranch(t, { body: "語".repeat(50000) });
  for (let i = 0; i < 20; i++) git(fixture.work, "commit", "--allow-empty", "-m", `feat: part ${i}`);
  const head = git(fixture.work, "rev-parse", "HEAD");
  const { output, result } = prepare(fixture, "--summary", "--mode", "publish");
  const state = JSON.parse(await readFile(output.STATE, "utf8"));
  assert.equal(output.CHECKPOINTS, "0");
  assert.equal(state.existing_pr.body, pr.body);
  assert.equal(result.stdout, await readFile(join(state.workdir, "context.md"), "utf8"));
  assert.ok(!result.stdout.includes(pr.body));
  const published = publish(fixture, output.STATE, ["--update", "21", "--title", "Updated feature"]);
  const { NEW_COMMITS, RESULT } = parseOutput(published.stdout);
  const { commits } = JSON.parse(await readFile(RESULT, "utf8"));
  assert.equal(commits.length, 21);
  assert.equal(NEW_COMMITS, commits.slice(-10).map(({ markdown }) => markdown).join(" "));
  assert.equal(git(fixture.origin, "rev-parse", "feature"), head);
  assert.equal(await readFile(join(fixture.ghData, "title.txt"), "utf8"), "Updated feature");
});

test("inline groups preserve clean commits and send the exact PR title and stdin body", async (t) => {
  const fixture = await createFixture(t);
  git(fixture.work, "checkout", "-b", "feature");
  commitFile(fixture.work, "a.txt", "a\n", "pi: start feature");
  const remote = commitFile(fixture.work, "b.txt", "b\n", "pi: finish feature");
  git(fixture.work, "push", "-u", "origin", "feature");
  commitFile(fixture.work, "notes.txt", "notes\n", "docs: preserve notes");
  commitFile(fixture.work, "test.txt", "test\n", "pi: add test");
  const tree = git(fixture.work, "rev-parse", "HEAD^{tree}");
  const { output } = prepare(fixture, "--summary", "--mode", "publish");
  assert.equal(output.CHECKPOINTS, "3");
  const title = "feat: handle `a | b`";
  const body = "## Summary\n\nKeep `$HOME` and $(date) as text.\n\n";
  const published = publish(fixture, output.STATE, [
    "--create", "--title", title, "--body-file", "-",
    "--commit", "2", "feat: add feature", "--commit", "1", "test: cover feature",
  ], { input: body });
  assert.equal(await readFile(join(fixture.ghData, "title.txt"), "utf8"), title);
  assert.equal(await readFile(join(fixture.ghData, "body.md"), "utf8"), body);
  assert.equal(git(fixture.origin, "rev-parse", "feature^{tree}"), tree);
  assert.deepEqual(git(fixture.origin, "log", "--reverse", "--format=%s", "main..feature").split("\n"), [
    "feat: add feature", "docs: preserve notes", "test: cover feature",
  ]);
  assert.match(await readFile(fixture.env.GIT_LOG, "utf8"), new RegExp(`--force-with-lease=refs/heads/feature:${remote}`));
  const { NEW_COMMITS, RESULT } = parseOutput(published.stdout);
  const result = JSON.parse(await readFile(RESULT, "utf8"));
  assert.equal(NEW_COMMITS, result.commits.map(({ markdown }) => markdown).join(" "));
});

test("invalid inline inputs do not rewrite, push, or edit", async (t) => {
  const { fixture, pr } = await existingBranch(t);
  commitFile(fixture.work, "a.txt", "a\n", "pi: first");
  commitFile(fixture.work, "notes.txt", "notes\n", "docs: preserve notes");
  const before = commitFile(fixture.work, "b.txt", "b\n", "pi: second");
  const { output } = prepare(fixture, "--summary", "--mode", "publish");
  const state = JSON.parse(await readFile(output.STATE, "utf8"));
  assert.equal(JSON.parse(await readFile(state.artifacts.existing_pr, "utf8")).body, pr.body);
  const validGroups = ["--commit", "1", "feat: first", "--commit", "1", "feat: second"];
  for (const args of [
    ["--push-only", "21", "--commit", "0", "empty", ...validGroups],
    ["--push-only", "21", "--commit", "1", "incomplete"],
    ["--push-only", "21", "--commit", "2", "crosses clean commit"],
    ["--push-only", "21", "--commit", "1", "first", "--commit", "1", "pi: second"],
    ["--push-only", "21", "--title", "not allowed", ...validGroups],
    ["--push-only", "22", ...validGroups],
    ["--update", "21", "--title", "two\nlines", ...validGroups],
    ["--update", "21", "--body-file", "-", ...validGroups],
  ]) {
    const result = publish(fixture, output.STATE, args, { input: "", allowFailure: true });
    assert.notEqual(result.status, 0, args.join(" "));
    assert.equal(git(fixture.work, "rev-parse", "HEAD"), before);
  }
  assert.equal(await readFile(fixture.env.GIT_LOG, "utf8"), "");
  assert.doesNotMatch(await readFile(join(fixture.ghData, "gh.log"), "utf8"), /pr create|pr edit/);
});

test("a stale remote base stops inline cleanup before the local rewrite", async (t) => {
  const { fixture, pr } = await existingBranch(t);
  const checkpoint = commitFile(fixture.work, "new.txt", "new\n", "pi: new");
  const { output } = prepare(fixture, "--summary", "--mode", "push");
  git(fixture.origin, "update-ref", "refs/heads/main", pr.headRefOid);
  const args = ["--push-only", "21", "--commit", "1", "feat: new"];
  assert.notEqual(publish(fixture, output.STATE, args, { allowFailure: true }).status, 0);
  assert.equal(git(fixture.work, "rev-parse", "HEAD"), checkpoint);
  assert.equal(await readFile(fixture.env.GIT_LOG, "utf8"), "");
});

for (const [target, command] of [
  ["tree", "echo changed > new.txt && git add new.txt"],
  ["remote base", 'git --git-dir="$TEST_ORIGIN" update-ref refs/heads/main refs/heads/feature'],
]) {
  test(`a change to the ${target} during inline cleanup stops the push`, async (t) => {
    const { fixture, pr } = await existingBranch(t);
    commitFile(fixture.work, "new.txt", "new\n", "pi: new");
    const { output } = prepare(fixture, "--summary", "--mode", "push");
    const hooks = join(fixture.root, "hooks");
    await mkdir(hooks);
    git(fixture.work, "config", "core.hooksPath", hooks);
    fixture.env.TEST_ORIGIN = fixture.origin;
    await writeFile(join(hooks, "pre-commit"), `#!/usr/bin/env bash\n${command}\n`, { mode: 0o755 });
    const args = ["--push-only", "21", "--commit", "1", "feat: new"];
    assert.notEqual(publish(fixture, output.STATE, args, { allowFailure: true }).status, 0);
    assert.equal(git(fixture.work, "log", "-1", "--format=%s"), "feat: new");
    if (target === "tree") assert.equal(git(fixture.work, "show", "HEAD:new.txt"), "changed");
    else assert.equal(git(fixture.origin, "rev-parse", "main"), pr.headRefOid);
    assert.equal(git(fixture.origin, "rev-parse", "feature"), pr.headRefOid);
    assert.equal(await readFile(fixture.env.GIT_LOG, "utf8"), "");
  });
}
