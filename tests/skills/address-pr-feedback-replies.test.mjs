import {
  test,
  assert,
  readFile,
  readdir,
  writeFile,
  join,
  scripts,
  run,
  git,
  commitFile,
  parseOutput,
  createFixture,
  createPreparedFixture,
  prepare,
  replyManifest,
} from "./address-pr-feedback-test-support.mjs";

test("publication refuses to rewrite a commit that appeared on the remote", async (t) => {
  const { fixture, prepared } = await createPreparedFixture(t);
  commitFile(fixture.work, "published.txt", "published\n", "pi: published outside workflow");
  git(fixture.work, "push", "origin", "feature");
  const result = run("bash", [join(scripts, "publish-feedback-commits.sh"), "--state", prepared.output.STATE], { cwd: fixture.work, env: fixture.env, allowFailure: true });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /already published/);
  assert.equal(git(fixture.origin, "log", "-1", "--format=%s", "feature"), "pi: published outside workflow");
});

test("dry-run preparation state previews replies without publication or posting", async (t) => {
  const fixture = await createFixture(t);
  const prepared = prepare(fixture, "--mode", "dry-run");
  const state = JSON.parse(await readFile(prepared.output.STATE, "utf8"));
  assert.equal(state.mode, "dry-run");
  assert.equal(state.published_head, undefined);
  const body = join(fixture.root, "dry-run-reply.md");
  await writeFile(body, "I would add validation.\n");
  const manifest = await replyManifest(fixture.root, state.remote_head_sha, [
    { item_id: "issue-comment:101", body_file: body },
  ]);

  const preview = run("bash", [join(scripts, "post-feedback-replies.sh"), "--state", prepared.output.STATE, "--manifest", manifest, "--dry-run"], { cwd: fixture.work, env: fixture.env });
  assert.match(preview.stdout, /--- BODY issue-comment:101 ---\nI would add validation\.\n\n<!-- pi-feedback:handled issue-comment:101 -->\n--- END BODY issue-comment:101 ---/);
  assert.equal((await readdir(fixture.posts)).length, 0);
  assert.equal(await readFile(join(fixture.root, "git.log"), "utf8"), "");
  assert.doesNotMatch(await readFile(join(fixture.ghData, "gh.log"), "utf8"), /api -X POST/);

  const realPost = run("bash", [join(scripts, "post-feedback-replies.sh"), "--state", prepared.output.STATE, "--manifest", manifest], { cwd: fixture.work, env: fixture.env, allowFailure: true });
  assert.notEqual(realPost.status, 0);
  assert.match(realPost.stderr, /requires published state/);
  assert.equal((await readdir(fixture.posts)).length, 0);
});

function replies(fixture, state, args, options = {}) {
  return run("bash", [join(scripts, "post-feedback-replies.sh"), "--state", state, ...args], {
    cwd: fixture.work, env: fixture.env, ...options,
  });
}

test("inline replies save exact bodies for a retry after a partial failure", async (t) => {
  const { fixture, prepared } = await createPreparedFixture(t);
  const published = run("bash", [join(scripts, "publish-feedback-commits.sh"), "--state", prepared.output.STATE], {
    cwd: fixture.work, env: fixture.env,
  });
  const { STATE, PUBLISHED_HEAD, PENDING_STATE } = parseOutput(published.stdout);
  const thread = "I checked `a | b`.\n\nThis isn't expanded: $(date)\n";
  const review = "The regression test covers this case.";
  const args = [
    "--expected-head", PUBLISHED_HEAD,
    "--reply", "thread:PRRT_301", "-",
    "--reply", "issue-comment:103", "Already handled",
    "--reply", "thread:PRRT_501", "Waiting for a reviewer",
    "--reply", "review:202", review,
  ];
  const blocked = replies(fixture, PENDING_STATE, args, { input: thread, allowFailure: true });
  assert.notEqual(blocked.status, 0);
  assert.deepEqual(await readdir(fixture.posts), []);
  await writeFile(join(fixture.ghData, "fail-once"), "/issues/17/comments");
  const partial = replies(fixture, STATE, args, { input: thread, allowFailure: true });
  assert.notEqual(partial.status, 0);
  const { MANIFEST } = parseOutput(partial.stdout);
  const manifest = JSON.parse(await readFile(MANIFEST, "utf8"));
  assert.equal(manifest.expected_head, PUBLISHED_HEAD);
  const retry = replies(fixture, STATE, ["--manifest", MANIFEST]);
  const results = JSON.parse(await readFile(parseOutput(retry.stdout).RESULTS, "utf8"));
  assert.deepEqual(results.posted.map(({ item_id }) => item_id), ["thread:PRRT_301", "review:202"]);
  const files = (await readdir(fixture.posts)).filter((name) => name.endsWith(".json")).sort();
  const sent = await Promise.all(files.map(async (file) => JSON.parse(await readFile(join(fixture.posts, file), "utf8")).body));
  const marked = `${review}\n<!-- pi-feedback:handled review:202 -->\n`;
  assert.deepEqual(sent, [thread, marked, marked]);
  assert.equal((await readFile(join(fixture.posts, `${files[0]}.endpoint`), "utf8")).trim(),
    "repos/octo/example/pulls/17/comments/301/replies");
  assert.equal(await readFile(fixture.env.GIT_LOG, "utf8"), "");
});

test("inline preview requires the selected head and cannot authorize real replies", async (t) => {
  const fixture = await createFixture(t);
  const { output } = prepare(fixture, "--summary", "--mode", "dry-run");
  const args = ["--expected-head", output.REMOTE_HEAD, "--reply", "issue-comment:101", "I would fix this."];
  const preview = replies(fixture, output.STATE, ["--dry-run", ...args]);
  assert.ok(preview.stdout.includes("I would fix this.\n<!-- pi-feedback:handled issue-comment:101 -->\n"));
  const manifest = parseOutput(preview.stdout).MANIFEST;
  for (const attempt of [args, ["--manifest", manifest], ["--dry-run", "--expected-head", "stale", ...args.slice(2)]]) {
    assert.notEqual(replies(fixture, output.STATE, attempt, { allowFailure: true }).status, 0);
  }
  assert.deepEqual(await readdir(fixture.posts), []);
});

test("a preparation preview cannot pin later replies to the old head", async (t) => {
  const { fixture, prepared } = await createPreparedFixture(t);
  const before = git(fixture.work, "rev-parse", "HEAD");
  const args = ["--reply", "issue-comment:101", "--strict rejects empty names."];
  const preview = replies(fixture, prepared.output.STATE, ["--dry-run", "--expected-head", before, ...args]);
  commitFile(fixture.work, "name.txt", "name\n", "pi: reject empty names");
  const publication = run("bash", [join(scripts, "publish-feedback-commits.sh"), "--state", prepared.output.STATE], {
    cwd: fixture.work, env: fixture.env,
  });
  const { STATE, PUBLISHED_HEAD } = parseOutput(publication.stdout);
  const old = ["--manifest", parseOutput(preview.stdout).MANIFEST];
  assert.notEqual(replies(fixture, STATE, old, { allowFailure: true }).status, 0);
  const current = replies(fixture, STATE, ["--dry-run", "--expected-head", PUBLISHED_HEAD, ...args]);
  assert.deepEqual(await readdir(fixture.posts), []);
  const post = replies(fixture, STATE, ["--manifest", parseOutput(current.stdout).MANIFEST]);
  const results = JSON.parse(await readFile(parseOutput(post.stdout).RESULTS, "utf8"));
  assert.equal(results.expected_head, PUBLISHED_HEAD);
  assert.equal(results.posted.length, 1);
});

test("invalid inline batches stop before the first POST", async (t) => {
  const { fixture, prepared } = await createPreparedFixture(t);
  const publication = run("bash", [join(scripts, "publish-feedback-commits.sh"), "--state", prepared.output.STATE], {
    cwd: fixture.work, env: fixture.env,
  });
  const { STATE, PUBLISHED_HEAD } = parseOutput(publication.stdout);
  const first = ["--reply", "thread:PRRT_301", "First reply"];
  const valid = ["--expected-head", PUBLISHED_HEAD, ...first];
  for (const args of [
    first,
    ["--expected-head", "stale", ...first],
    [...valid, ...first],
    [...valid, "--reply", "review:999", "Unknown item"],
    [...valid, "--reply", "review:202", "  "],
    [...valid, "--reply", "review:202", "--dry-run"],
    [...valid, "--results", "--dry-run"],
    [...valid, "--manifest", prepared.output.STATE],
  ]) {
    assert.notEqual(replies(fixture, STATE, args, { allowFailure: true }).status, 0, args.join(" "));
  }
  assert.deepEqual(await readdir(fixture.posts), []);
});

test("reply batches preview exact bodies, verify heads, and retry without duplicates", async (t) => {
  const { fixture, prepared } = await createPreparedFixture(t);
  const publication = run("bash", [join(scripts, "publish-feedback-commits.sh"), "--state", prepared.output.STATE], { cwd: fixture.work, env: fixture.env });
  const publishedState = parseOutput(publication.stdout).STATE;
  const publishedHead = git(fixture.work, "rev-parse", "HEAD");
  const threadBody = join(fixture.root, "thread.md");
  const generalBody = join(fixture.root, "general.md");
  await writeFile(threadBody, "I fixed the nil handling.\n");
  await writeFile(generalBody, "I added validation.\n");
  const manifest = await replyManifest(fixture.root, publishedHead, [
    { item_id: "thread:PRRT_301", body_file: threadBody },
    { item_id: "issue-comment:101", body_file: generalBody },
  ]);
  const results = join(fixture.root, "reply-results.json");
  const preview = run("bash", [join(scripts, "post-feedback-replies.sh"), "--state", publishedState, "--manifest", manifest, "--results", results, "--dry-run"], { cwd: fixture.work, env: fixture.env });
  assert.match(preview.stdout, /I fixed the nil handling/);
  assert.match(preview.stdout, /<!-- pi-feedback:handled issue-comment:101 -->/);
  assert.equal((await readdir(fixture.posts)).length, 0);

  await writeFile(join(fixture.ghData, "fail-once"), "/issues/17/comments");
  const partial = run("bash", [join(scripts, "post-feedback-replies.sh"), "--state", publishedState, "--manifest", manifest, "--results", results], { cwd: fixture.work, env: fixture.env, allowFailure: true });
  assert.notEqual(partial.status, 0);
  assert.deepEqual(JSON.parse(await readFile(results, "utf8")).posted.map((item) => item.item_id), ["thread:PRRT_301"]);
  const retry = run("bash", [join(scripts, "post-feedback-replies.sh"), "--state", publishedState, "--manifest", manifest, "--results", results], { cwd: fixture.work, env: fixture.env });
  assert.match(retry.stdout, /SKIP_POSTED=thread:PRRT_301/);
  assert.equal(JSON.parse(await readFile(results, "utf8")).posted.length, 2);
  const postFilesBefore = (await readdir(fixture.posts)).filter((name) => name.endsWith(".json")).length;
  run("bash", [join(scripts, "post-feedback-replies.sh"), "--state", publishedState, "--manifest", manifest, "--results", results], { cwd: fixture.work, env: fixture.env });
  const postFilesAfter = (await readdir(fixture.posts)).filter((name) => name.endsWith(".json")).length;
  assert.equal(postFilesAfter, postFilesBefore);

  await writeFile(join(fixture.ghData, "head-override"), "0000000000000000000000000000000000000000\n");
  const staleResults = join(fixture.root, "stale-results.json");
  const stale = run("bash", [join(scripts, "post-feedback-replies.sh"), "--state", publishedState, "--manifest", manifest, "--results", staleResults], { cwd: fixture.work, env: fixture.env, allowFailure: true });
  assert.notEqual(stale.status, 0);
  assert.match(stale.stderr, /PR head changed/);
});
