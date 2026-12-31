import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Check } from "typebox/value";
import githubReadModule, { createGitHubReadTool, createGitHubRevisionTool } from "../../extensions/github-read/index.ts";

const issueUrl = "https://github.com/acme/widgets/issues/7";
const pullUrl = "https://github.com/acme/widgets/pull/8";
const createdAt = "2026-02-03T04:05:06Z";
const updatedAt = "2026-02-04T04:05:06Z";
const tool = createGitHubReadTool();

async function fakeGh(t) {
  const root = await mkdtemp(join(tmpdir(), "pi-github-read-"));
  const state = join(root, "responses.json");
  const log = join(root, "calls.jsonl");
  const home = join(root, "home");
  await mkdir(home);
  await symlink(process.execPath, join(root, "node"));
  const names = ["PATH", "HOME", "GH_HOST", "GITHUB_READ_FAKE_STATE", "GITHUB_READ_FAKE_LOG"];
  const original = new Map(names.map((name) => [name, process.env[name]]));
  await writeFile(join(root, "gh"), `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const cliEndpoint = args[0] === "api" ? args[1] : "";
const endpoint = cliEndpoint === "graphql" ? "/graphql" : cliEndpoint;
const method = args[args.indexOf("--method") + 1];
const fields = {};
for (let i = 0; i < args.length; i++) {
  if (args[i] === "-F" || args[i] === "-f") { const field = args[++i]; const at = field.indexOf("="); fields[field.slice(0, at)] = field.slice(at + 1); }
}
fs.appendFileSync(process.env.GITHUB_READ_FAKE_LOG, JSON.stringify({args,cliEndpoint,endpoint,method,fields}) + "\\n");
if (cliEndpoint === "/graphql" && method === "POST") { process.stderr.write("gh GraphQL endpoint must be graphql"); process.exit(78); }
if (endpoint === "/graphql") {
  const declaration = /^query\\s*\\(([^)]*)\\)/.exec(fields.query || "")?.[1] || "";
  const required = [...declaration.matchAll(/\\$([A-Za-z_][A-Za-z0-9_]*)\\s*:\\s*[^,)]*!/g)].map((match) => match[1]);
  if (cliEndpoint !== "graphql" || method !== "POST" || args.includes("-f") !== (fields.sha !== undefined) || !fields.query?.startsWith("query") || required.some((name) => fields[name] === undefined)) { process.stderr.write("Invalid GraphQL variable envelope"); process.exit(79); }
}
const rules = JSON.parse(fs.readFileSync(process.env.GITHUB_READ_FAKE_STATE, "utf8"));
const priorCalls = fs.readFileSync(process.env.GITHUB_READ_FAKE_LOG, "utf8").split("\\n").filter(Boolean).map(line => JSON.parse(line));
const occurrence = priorCalls.filter(call => call.endpoint === endpoint && call.method === method).length;
const matching = rules.filter(rule => rule.endpoint === endpoint && (rule.method || "GET") === method && Object.entries(rule.fields || {}).every(([key,value]) => fields[key] === value));
const selected = matching.find(rule => rule.occurrence === occurrence) || matching.find(rule => rule.occurrence === undefined);
if (!selected) { process.stderr.write("No fake response for " + method + " " + endpoint); process.exit(77); }
function respond() {
  if (selected.raw !== undefined) process.stdout.write(selected.raw);
  else {
    const headers = Object.entries(selected.headers || {}).map(([key,value]) => key + ": " + value + "\\r\\n").join("");
    process.stdout.write("HTTP/2.0 " + (selected.status || 200) + " Fake status\\r\\n" + headers + "\\r\\n" + (selected.json === undefined ? "" : JSON.stringify(selected.json)));
  }
  if (selected.exit) { process.stderr.write(selected.error || "Synthetic gh failure"); process.exit(selected.exit); }
}
if (selected.delay) setTimeout(respond, selected.delay); else respond();
`);
  await chmod(join(root, "gh"), 0o755);
  process.env.PATH = root;
  process.env.HOME = home;
  process.env.GH_HOST = "unsafe.example.invalid";
  process.env.GITHUB_READ_FAKE_STATE = state;
  process.env.GITHUB_READ_FAKE_LOG = log;
  t.after(async () => {
    for (const [name, value] of original) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    await rm(root, { recursive: true, force: true });
  });
  return {
    async set(rules) { await writeFile(state, JSON.stringify(rules)); await writeFile(log, ""); },
    async calls() { return (await readFile(log, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line)); },
    async wait(count) {
      for (let attempt = 0; attempt < 100; attempt++) {
        if ((await this.calls()).length >= count) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error("Fake gh did not receive the expected request");
    },
  };
}

function response(endpoint, json, extra = {}) { return { endpoint, json, ...extra }; }
function changedFile(filename, extra = {}) {
  return { filename, status: "modified", additions: 2, deletions: 1, changes: 3, ...extra };
}
function pullMetadata(changedFiles = 1) {
  return { number: 8, base: { sha: "a".repeat(40) }, head: { sha: "b".repeat(40) }, changed_files: changedFiles };
}
function item(kind, number, body, extra = {}) {
  return {
    html_url: kind === "pr" ? pullUrl : issueUrl,
    url: `https://api.github.com/repos/acme/widgets/${kind === "pr" ? "pulls" : "issues"}/${number}`,
    number,
    title: kind === "pr" ? "Pull request title" : "Issue title",
    state: "open",
    updated_at: updatedAt,
    user: { login: "alice" },
    assignees: [{ login: "bob" }],
    body,
    ...extra,
  };
}
function comment(id, body, route = issueUrl) {
  return { id, html_url: `${route}#issuecomment-${id}`, user: { login: "alice" }, created_at: createdAt, updated_at: updatedAt, body };
}
function review(id, body) {
  return { id, html_url: `${pullUrl}#pullrequestreview-${id}`, user: { login: "reviewer" }, submitted_at: createdAt, state: "APPROVED", body };
}
function graphComment(id, databaseId, body) {
  return { id, databaseId, url: `${pullUrl}#discussion_r${databaseId}`, author: { login: "reviewer" }, createdAt, updatedAt, body };
}
function content(result) {
  const entry = result.content.find((part) => part.type === "text");
  assert.ok(entry);
  return entry.text;
}
function invoke(input, signal) { return tool.execute("test-call", input, signal, undefined, {}); }
function assertStructured(result) {
  assert.deepEqual(result.details, result.structuredContent);
  assert.deepEqual(JSON.parse(content(result)), result.structuredContent);
  assert.ok(Buffer.byteLength(content(result), "utf8") <= 64 * 1024);
}

await test("github_read exposes structured read-only input and bounded issue/PR body windows", async (t) => {
  const gh = await fakeGh(t);
  assert.equal(tool.name, "github_read");
  assert.ok(tool.outputSchema);
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.annotations.destructiveHint, false);
  let automaticallyRegistered = false;
  githubReadModule({ registerTool() { automaticallyRegistered = true; } });
  assert.equal(automaticallyRegistered, false);

  const issueBody = `A😀"\\\n${"🙂".repeat(8_005)}`;
  await gh.set([
    response("/repos/acme/widgets/issues/7", item("issue", 7, issueBody, { state_reason: "completed" })),
    response("/repos/acme/widgets/pulls/8", item("pr", 8, "PR body", { draft: true, merged: false, mergeable: null, mergeable_state: "unknown" })),
  ]);

  const issueResult = await invoke({ action: "read", url: `${issueUrl}?tab=comments#top`, bodyOffset: 1, bodyLimit: 4 });
  assertStructured(issueResult);
  const issue = issueResult.structuredContent.data;
  assert.equal(issue.url, issueUrl);
  assert.equal(issue.kind, "issue");
  assert.equal(issue.title, "Issue title");
  assert.equal(issue.body, "😀\"\\\n");
  assert.equal(issue.bodyOffset, 1);
  assert.equal(issue.bodyLength, 8_000);
  assert.equal(issue.bodyTruncated, true);
  assert.equal(issue.bodyWindowTruncated, true);
  assert.match(issue.sourceTruncationNotice, /at most 8,000 Unicode code points/);
  assert.equal(issue.stateReason, "completed");
  assert.equal(new Date(issue.observedAt).toISOString(), issue.observedAt);

  const prResult = await invoke({ action: "read", url: pullUrl });
  assertStructured(prResult);
  const pr = prResult.structuredContent.data;
  assert.equal(pr.kind, "pr");
  assert.equal(pr.draft, true);
  assert.equal(pr.merged, false);
  assert.equal(pr.mergeable, null);
  assert.equal(pr.mergeState, "unknown");
  assert.equal(pr.body, "PR body");
  assert.equal(pr.bodyWindowTruncated, false);

  const calls = await gh.calls();
  assert.deepEqual(calls.map((call) => call.endpoint), ["/repos/acme/widgets/issues/7", "/repos/acme/widgets/pulls/8"]);
  assert.ok(calls.every((call) => call.method === "GET" && call.args.includes("--hostname") && call.args[call.args.indexOf("--hostname") + 1] === "github.com"));
  assert.ok(calls.every((call) => call.args[0] === "api" && call.args[2] === "--hostname"));
  assert.ok(calls.every((call) => !call.args.includes("--paginate")));
  const itemProjection = calls[0].args[calls[0].args.indexOf("--jq") + 1];
  assert.match(itemProjection, /body\[0:8001\]/);
});

await test("github_read pages discussion comments and windows only the selected entry", async (t) => {
  const gh = await fakeGh(t);
  await gh.set([response("/repos/acme/widgets/issues/7/comments", [
    comment(101, "first " + "x".repeat(500)),
    comment(102, "A😀\"\\\n" + "🙂".repeat(8_005)),
  ], { fields: { page: "2", per_page: "2" } })]);

  const result = await invoke({ action: "comments", url: issueUrl, page: 2, perPage: 2, entryId: "102", bodyOffset: 1, bodyLimit: 4 });
  assertStructured(result);
  const discussion = result.structuredContent.data;
  assert.equal(discussion.source, "comments");
  assert.equal(discussion.kind, "issue");
  assert.equal(discussion.page, 2);
  assert.equal(discussion.perPage, 2);
  assert.equal(discussion.nextPage, 3);
  assert.equal(discussion.eof, false);
  assert.equal(discussion.coverage, "page");
  assert.equal(discussion.items[0].bodyExcerpt, true);
  assert.equal(discussion.items[0].body.length, 400);
  assert.equal(discussion.items[1].body, "😀\"\\\n");
  assert.equal(discussion.items[1].bodyOffset, 1);
  assert.equal(discussion.items[1].bodyLength, 8_000);
  assert.equal(discussion.items[1].bodyTruncated, true);
  assert.equal(discussion.items[1].bodyWindowTruncated, true);
  assert.match(discussion.sourceTruncationNotice, /at most 8,000 Unicode code points/);
  assert.equal((await gh.calls())[0].endpoint, "/repos/acme/widgets/issues/7/comments");
});

await test("github_read supports PR reviews, review threads, and thread comment cursors", async (t) => {
  const gh = await fakeGh(t);
  const threadId = "PRRT_Thread123";
  const cursor = "Y3Vyc29yLTI=";
  await gh.set([
    response("/repos/acme/widgets/pulls/8/reviews", [review(21, "Approved")]),
    response("/graphql", {
      errors: [],
      data: { repository: { pullRequest: { url: pullUrl, reviewThreads: {
        nodes: [{ id: threadId, isResolved: false, isOutdated: true, path: "src/file.ts", comments: { totalCount: 2, nodes: [graphComment("PRRC_Comment1", 31, "Thread preview")], pageInfo: { hasNextPage: true, endCursor: cursor } } }],
        pageInfo: { hasNextPage: true, endCursor: "dGhyZWFkLTI=" },
      } } } },
    }, { method: "POST", fields: { number: "8" } }),
    response("/graphql", {
      errors: [],
      data: { node: { id: threadId, pullRequest: { url: pullUrl }, comments: { nodes: [graphComment("PRRC_Comment2", 32, "Thread reply")], pageInfo: { hasNextPage: false, endCursor: cursor } } } },
    }, { method: "POST", fields: { threadId, after: cursor } }),
  ]);

  const reviewResult = await invoke({ action: "comments", url: pullUrl, source: "reviews" });
  assertStructured(reviewResult);
  assert.equal(reviewResult.structuredContent.data.items[0].state, "APPROVED");
  assert.equal(reviewResult.structuredContent.data.items[0].body, "Approved");
  assert.equal(reviewResult.structuredContent.data.coverage, "source_complete");

  const threadsResult = await invoke({ action: "comments", url: pullUrl, source: "threads", entryId: threadId });
  assertStructured(threadsResult);
  const threads = threadsResult.structuredContent.data;
  assert.equal(threads.items[0].id, threadId);
  assert.equal(threads.items[0].path, "src/file.ts");
  assert.equal(threads.items[0].resolved, false);
  assert.equal(threads.items[0].hasMoreComments, true);
  assert.equal(threads.items[0].body, "Thread preview");
  assert.equal(threads.nextCursor, "dGhyZWFkLTI=");
  assert.equal(threads.coverage, "page");

  const commentsResult = await invoke({ action: "comments", url: pullUrl, source: "thread_comments", threadId, cursor, perPage: 2 });
  assertStructured(commentsResult);
  assert.equal(commentsResult.structuredContent.ok, true, JSON.stringify(commentsResult.structuredContent));
  assert.equal(commentsResult.structuredContent.data.threadId, threadId);
  assert.equal(commentsResult.structuredContent.data.cursor, cursor);
  assert.equal(commentsResult.structuredContent.data.items[0].body, "Thread reply");
  assert.equal(commentsResult.structuredContent.data.eof, true);
  assert.equal(commentsResult.structuredContent.data.coverage, "page");
  const calls = await gh.calls();
  assert.equal(calls[0].endpoint, "/repos/acme/widgets/pulls/8/reviews");
  assert.equal(calls[1].method, "POST");
  assert.equal(calls[1].cliEndpoint, "graphql");
  assert.deepEqual({ owner: calls[1].fields.owner, name: calls[1].fields.name, number: calls[1].fields.number, first: calls[1].fields.first }, { owner: "acme", name: "widgets", number: "8", first: "5" });
  assert.match(calls[1].fields.query, /^query\(\$owner:String!,\$name:String!,\$number:Int!,\$first:Int!/);
  assert.equal(calls.length, 3, JSON.stringify(commentsResult.structuredContent));
  assert.equal(calls[2].cliEndpoint, "graphql");
  assert.equal(calls[2].fields.threadId, threadId);
  assert.equal(calls[2].fields.after, cursor);
});

await test("github_read returns changed paths independently of long bot comments", async (t) => {
  const gh = await fakeGh(t);
  await gh.set([
    response("/repos/acme/widgets/pulls/8", pullMetadata(2)),
    response("/repos/acme/widgets/pulls/8/files", [changedFile("infra/first.yaml", { patch: "-old\n+new" }), changedFile("infra/second.yaml", { status: "renamed", previous_filename: "infra/old-second.yaml" })], { fields: { page: "1", per_page: "100" } }),
    response("/repos/acme/widgets/issues/8/comments", [{ ...comment(901, "noise".repeat(8_000), pullUrl), user: { login: "github-actions[bot]" } }]),
  ]);

  const result = await invoke({ action: "files", url: pullUrl });
  assertStructured(result);
  assert.equal(result.structuredContent.action, "files");
  const files = result.structuredContent.data;
  assert.equal(files.baseSha, "a".repeat(40));
  assert.equal(files.headSha, "b".repeat(40));
  assert.equal(files.totalChangedFiles, 2);
  assert.deepEqual(files.items.map((entry) => entry.path), ["infra/first.yaml", "infra/second.yaml"]);
  assert.equal(files.items[1].previousPath, "infra/old-second.yaml");
  assert.equal(files.items[1].previousPathTruncated, false);
  assert.equal(files.coverage, "source_complete");
  assert.equal(files.eof, true);
  assert.equal(files.patchLimit, 512);
  assert.equal(files.snapshotStable, true);
  assert.equal(files.items[0].patchAvailable, true);
  assert.equal(files.items[0].patch, "-old\n+new");
  assert.equal(files.items[0].patchTruncated, false);
  const calls = await gh.calls();
  assert.deepEqual(calls.map((call) => call.endpoint), ["/repos/acme/widgets/pulls/8", "/repos/acme/widgets/pulls/8/files", "/repos/acme/widgets/pulls/8"]);
  assert.ok(calls.every((call) => call.method === "GET"));
  assert.match(calls[1].args[calls[1].args.indexOf("--jq") + 1], /filename.*patch/);

  const noPatchText = await invoke({ action: "files", url: pullUrl, patchLimit: 0 });
  assertStructured(noPatchText);
  assert.equal(noPatchText.structuredContent.data.items[0].patch, "");
  assert.equal(noPatchText.structuredContent.data.items[0].patchAvailable, true);
  assert.equal(noPatchText.structuredContent.data.items[0].patchTruncated, true);
});

await test("github_read reads 100 compact files in one API page with three gh requests", async (t) => {
  const gh = await fakeGh(t);
  const files = Array.from({ length: 100 }, (_, index) => changedFile(`src/file-${String(index).padStart(3, "0")}.ts`));
  await gh.set([
    response("/repos/acme/widgets/pulls/8", pullMetadata(100)),
    response("/repos/acme/widgets/pulls/8/files", files, { fields: { page: "1", per_page: "100" } }),
  ]);

  const result = await invoke({ action: "files", url: pullUrl });
  assertStructured(result);
  const data = result.structuredContent.data;
  assert.equal(data.perPage, 100);
  assert.equal(data.itemOffset, 0);
  assert.equal(data.items.length, 100);
  assert.deepEqual(data.items.map((entry) => entry.path), files.map((entry) => entry.filename));
  assert.equal(data.eof, true);
  assert.equal(data.coverage, "source_complete");
  const calls = await gh.calls();
  assert.deepEqual(calls.map((call) => call.endpoint), ["/repos/acme/widgets/pulls/8", "/repos/acme/widgets/pulls/8/files", "/repos/acme/widgets/pulls/8"]);
  assert.equal(calls[1].fields.per_page, "100");
});

await test("github_read windows large escaped file pages exactly once within the output limit", async (t) => {
  const gh = await fakeGh(t);
  const files = Array.from({ length: 100 }, (_, index) => {
    const tag = String(index).padStart(3, "0");
    return changedFile(`${tag}😀${"\0".repeat(508)}`, {
      status: "renamed",
      previous_filename: `old${tag}😀${"\0".repeat(505)}`,
      patch: `😀${"\0".repeat(511)}`,
    });
  });
  const captureBytes = Buffer.byteLength(JSON.stringify(files), "utf8");
  assert.ok(captureBytes > 256 * 1024 && captureBytes < 1024 * 1024);
  const expectedPaths = files.map((entry) => entry.filename);
  const expectedPreviousPaths = files.map((entry) => entry.previous_filename);
  const seenPaths = [];
  const seenPreviousPaths = [];
  let itemOffset = 0;

  while (true) {
    await gh.set([
      response("/repos/acme/widgets/pulls/8", pullMetadata(100)),
      response("/repos/acme/widgets/pulls/8/files", files, { fields: { page: "1", per_page: "100" } }),
    ]);
    const originalStringify = JSON.stringify;
    let fileItemSerializations = 0;
    JSON.stringify = function (...args) {
      const value = args[0];
      if (value && typeof value === "object" && !Array.isArray(value) && typeof value.path === "string" && typeof value.patch === "string" && typeof value.patchAvailable === "boolean") fileItemSerializations += 1;
      return Reflect.apply(originalStringify, JSON, args);
    };
    let result;
    try {
      result = await invoke({ action: "files", url: pullUrl, perPage: 100, itemOffset });
    } finally {
      JSON.stringify = originalStringify;
    }
    assert.equal(fileItemSerializations, files.length);
    assertStructured(result);
    const data = result.structuredContent.data;
    assert.equal(data.page, 1);
    assert.equal(data.perPage, 100);
    assert.equal(data.itemOffset, itemOffset);
    assert.ok(data.items.length > 0);
    seenPaths.push(...data.items.map((entry) => entry.path));
    seenPreviousPaths.push(...data.items.map((entry) => entry.previousPath));
    assert.equal(data.snapshotStable, true);
    if (data.nextItemOffset === undefined) {
      assert.equal(data.eof, true);
      assert.equal(data.coverage, "page");
      assert.equal(Object.hasOwn(data, "nextPage"), false);
      break;
    }
    assert.ok(data.nextItemOffset > itemOffset);
    assert.equal(data.eof, false);
    assert.equal(data.coverage, "page");
    assert.equal(Object.hasOwn(data, "nextPage"), false);
    itemOffset = data.nextItemOffset;
  }

  assert.ok(itemOffset > 0);
  assert.deepEqual(seenPaths, expectedPaths);
  assert.deepEqual(seenPreviousPaths, expectedPreviousPaths);
  assert.equal(new Set(seenPaths).size, 100);
  assert.equal(new Set(seenPreviousPaths).size, 100);
  assert.equal((await gh.calls()).length, 3);
});

await test("github_read reads merged PR revisions and rejects missing or malformed base/head SHAs", async (t) => {
  const gh = await fakeGh(t);
  const pullEndpoint = "/repos/acme/widgets/pulls/8";
  const filesEndpoint = `${pullEndpoint}/files`;
  const mergedMetadata = {
    number: 8,
    merged: true,
    merged_at: "2026-02-05T04:05:06Z",
    base: { sha: "a".repeat(40) },
    head: { sha: "b".repeat(40) },
    changed_files: 1,
  };
  await gh.set([
    response(pullEndpoint, mergedMetadata),
    response(filesEndpoint, [changedFile("src/merged.ts")], { fields: { page: "1", per_page: "100" } }),
  ]);

  const merged = await invoke({ action: "files", url: pullUrl });
  assertStructured(merged);
  assert.equal(merged.structuredContent.ok, true, JSON.stringify(merged.structuredContent));
  assert.equal(merged.structuredContent.data.baseSha, "a".repeat(40));
  assert.equal(merged.structuredContent.data.headSha, "b".repeat(40));
  assert.equal(merged.structuredContent.data.coverage, "source_complete");
  assert.equal(merged.structuredContent.data.snapshotStable, true);
  const metadataCall = (await gh.calls())[0];
  assert.equal(metadataCall.args[metadataCall.args.indexOf("--jq") + 1], "{number,base:{sha:.base.sha},head:{sha:.head.sha},changed_files}");

  const invalidRevisions = [
    { revision: "base", metadata: { ...mergedMetadata, base: null } },
    { revision: "base", metadata: { ...mergedMetadata, base: {} } },
    { revision: "base", metadata: { ...mergedMetadata, base: { sha: "a".repeat(39) } } },
    { revision: "head", metadata: { ...mergedMetadata, head: null } },
    { revision: "head", metadata: { ...mergedMetadata, head: {} } },
    { revision: "head", metadata: { ...mergedMetadata, head: { sha: "g".repeat(40) } } },
  ];
  for (const scenario of invalidRevisions) {
    await gh.set([response(pullEndpoint, scenario.metadata)]);
    const result = await invoke({ action: "files", url: pullUrl });
    assertStructured(result);
    assert.equal(result.structuredContent.ok, false);
    assert.equal(result.structuredContent.error.code, "invalid_pull_request_revision");
    assert.match(result.structuredContent.error.message, new RegExp(`valid ${scenario.revision} SHA`));
    assert.match(result.structuredContent.error.message, /Exact changed-file coverage cannot be reported/);
    assert.equal(Object.hasOwn(result.structuredContent, "data"), false);
    assert.deepEqual((await gh.calls()).map((call) => call.endpoint), [pullEndpoint]);
  }
});

await test("github_read does not return files when confirmation metadata has an invalid base/head SHA", async (t) => {
  const gh = await fakeGh(t);
  const pullEndpoint = "/repos/acme/widgets/pulls/8";
  const filesEndpoint = `${pullEndpoint}/files`;
  const initialMetadata = pullMetadata(1);
  const invalidConfirmations = [
    { revision: "base", metadata: { ...initialMetadata, base: {} } },
    { revision: "base", metadata: { ...initialMetadata, base: { sha: "a".repeat(39) } } },
    { revision: "head", metadata: { ...initialMetadata, head: {} } },
    { revision: "head", metadata: { ...initialMetadata, head: { sha: "g".repeat(40) } } },
  ];

  for (const scenario of invalidConfirmations) {
    await gh.set([
      response(pullEndpoint, initialMetadata),
      response(filesEndpoint, [changedFile("src/confirmed.ts")], { fields: { page: "1", per_page: "100" } }),
      response(pullEndpoint, scenario.metadata, { occurrence: 2 }),
    ]);
    const result = await invoke({ action: "files", url: pullUrl });
    assertStructured(result);
    assert.equal(result.structuredContent.ok, false);
    assert.equal(result.structuredContent.error.code, "invalid_pull_request_revision");
    assert.match(result.structuredContent.error.message, new RegExp(`valid ${scenario.revision} SHA`));
    assert.match(result.structuredContent.error.message, /Exact changed-file coverage cannot be reported/);
    assert.equal(Object.hasOwn(result.structuredContent, "data"), false);
    assert.deepEqual((await gh.calls()).map((call) => call.endpoint), [pullEndpoint, filesEndpoint, pullEndpoint]);
  }
});

await test("github_read pages changed files, bounds patches, and reports API coverage gaps", async (t) => {
  const gh = await fakeGh(t);
  const firstMetadata = pullMetadata(3);
  await gh.set([
    response("/repos/acme/widgets/pulls/8", firstMetadata),
    response("/repos/acme/widgets/pulls/8/files", [
      changedFile("src/first.ts", { patch: "abcdef" }),
      changedFile("src/second.ts", { status: "renamed", previous_filename: "src/old-second.ts", patch: "-old\n+new" }),
    ], { fields: { page: "1", per_page: "2" } }),
    response("/repos/acme/widgets/pulls/8", firstMetadata),
    response("/repos/acme/widgets/pulls/8/files", [changedFile("src/third.ts", { patch: "" })], { fields: { page: "2", per_page: "2" } }),
    response("/repos/acme/widgets/pulls/8", pullMetadata(3_001)),
    response("/repos/acme/widgets/pulls/8/files", [changedFile("src/first.ts")], { fields: { page: "1", per_page: "1" } }),
  ]);

  const first = await invoke({ action: "files", url: pullUrl, perPage: 2, patchLimit: 2 });
  assertStructured(first);
  const firstPage = first.structuredContent.data;
  assert.equal(firstPage.coverage, "page");
  assert.equal(firstPage.nextPage, 2);
  assert.equal(firstPage.items[0].patch, "ab");
  assert.equal(firstPage.items[0].patchTruncated, true);
  assert.equal(firstPage.items[1].patch, "-o");
  assert.equal(firstPage.items[1].patchTruncated, true);
  assert.equal(firstPage.items[1].previousPath, "src/old-second.ts");
  assert.equal(firstPage.items[1].previousPathTruncated, false);

  const second = await invoke({ action: "files", url: pullUrl, page: 2, perPage: 2, patchLimit: 2 });
  assertStructured(second);
  assert.equal(second.structuredContent.data.eof, true);
  assert.equal(second.structuredContent.data.coverage, "page");
  assert.equal(second.structuredContent.data.items[0].patchAvailable, true);
  assert.equal(second.structuredContent.data.items[0].patchTruncated, false);

  await gh.set([
    response("/repos/acme/widgets/pulls/8", pullMetadata(3_001)),
    response("/repos/acme/widgets/pulls/8/files", [changedFile("src/first.ts")], { fields: { page: "1", per_page: "1" } }),
  ]);
  const gap = await invoke({ action: "files", url: pullUrl, perPage: 1 });
  assertStructured(gap);
  assert.equal(gap.structuredContent.data.coverage, "gap");
  assert.ok(gap.structuredContent.data.gapReasons.includes("github_file_limit"));
  assert.equal(gap.structuredContent.data.totalChangedFiles, 3_001);
});

await test("github_read reports PR changes during a changed-files read as a gap", async (t) => {
  const gh = await fakeGh(t);
  await gh.set([
    response("/repos/acme/widgets/pulls/8", pullMetadata(1), { occurrence: 1 }),
    response("/repos/acme/widgets/pulls/8/files", [changedFile("src/file.ts")], { fields: { page: "1", per_page: "100" } }),
    response("/repos/acme/widgets/pulls/8", { ...pullMetadata(1), head: { sha: "c".repeat(40) } }, { occurrence: 2 }),
  ]);
  const result = await invoke({ action: "files", url: pullUrl });
  assertStructured(result);
  assert.equal(result.structuredContent.data.snapshotStable, false);
  assert.equal(result.structuredContent.data.coverage, "gap");
  assert.ok(result.structuredContent.data.gapReasons.includes("metadata_mismatch"));
});

await test("github_read marks truncated changed paths as a coverage gap and validates files inputs", async (t) => {
  const gh = await fakeGh(t);
  await gh.set([
    response("/repos/acme/widgets/pulls/8", pullMetadata(1)),
    response("/repos/acme/widgets/pulls/8/files", [changedFile("x".repeat(513))], { fields: { page: "1", per_page: "100" } }),
  ]);
  const pathResult = await invoke({ action: "files", url: pullUrl });
  assertStructured(pathResult);
  assert.equal(pathResult.structuredContent.data.coverage, "gap");
  assert.ok(pathResult.structuredContent.data.gapReasons.includes("path_truncated"));
  assert.equal(pathResult.structuredContent.data.items[0].path.length, 512);
  assert.equal(pathResult.structuredContent.data.items[0].pathTruncated, true);

  await gh.set([]);
  for (const input of [
    { action: "files", url: issueUrl },
    { action: "files", url: pullUrl, perPage: 101 },
    { action: "files", url: pullUrl, itemOffset: 100 },
    { action: "files", url: pullUrl, perPage: 2, itemOffset: 2 },
    { action: "files", url: pullUrl, patchLimit: 513 },
    { action: "files", url: pullUrl, bodyOffset: 1 },
    { action: "comments", url: pullUrl, patchLimit: 1 },
  ]) await assert.rejects(invoke(input), /Invalid|pull request/);
  assert.deepEqual(await gh.calls(), []);
});

await test("github_read rejects an in-range item offset beyond the fetched API page", async (t) => {
  const gh = await fakeGh(t);
  await gh.set([
    response("/repos/acme/widgets/pulls/8", pullMetadata(1)),
    response("/repos/acme/widgets/pulls/8/files", [changedFile("src/only.ts")], { fields: { page: "1", per_page: "100" } }),
  ]);

  const result = await invoke({ action: "files", url: pullUrl, itemOffset: 1 });
  assertStructured(result);
  assert.equal(result.structuredContent.ok, false);
  assert.equal(result.structuredContent.error.code, "github_read_failed");
  assert.match(result.structuredContent.error.message, /item offset/);
  assert.deepEqual((await gh.calls()).map((call) => call.endpoint), ["/repos/acme/widgets/pulls/8", "/repos/acme/widgets/pulls/8/files", "/repos/acme/widgets/pulls/8"]);
});

await test("github_read reports missing or truncated old rename paths as coverage gaps", async (t) => {
  const gh = await fakeGh(t);
  for (const scenario of [
    { file: changedFile("new/path.ts", { status: "renamed" }), reason: "previous_path_missing" },
    { file: changedFile("new/path.ts", { status: "renamed", previous_filename: "old/" + "x".repeat(510) }), reason: "previous_path_truncated" },
  ]) {
    await gh.set([
      response("/repos/acme/widgets/pulls/8", pullMetadata(1)),
      response("/repos/acme/widgets/pulls/8/files", [scenario.file], { fields: { page: "1", per_page: "100" } }),
    ]);
    const result = await invoke({ action: "files", url: pullUrl });
    assertStructured(result);
    const data = result.structuredContent.data;
    const renamed = data.items[0];
    assert.equal(data.coverage, "gap");
    assert.ok(data.gapReasons.includes(scenario.reason));
    assert.equal(renamed.path, "new/path.ts");
    if (scenario.reason === "previous_path_missing") {
      assert.equal(Object.hasOwn(renamed, "previousPath"), false);
      assert.equal(renamed.previousPathTruncated, false);
    } else {
      assert.equal(renamed.previousPath.length, 512);
      assert.equal(renamed.previousPathTruncated, true);
    }
  }
});

await test("github_read rejects writes, unsafe URLs, unknown fields, and invalid pagination before gh", async (t) => {
  const gh = await fakeGh(t);
  await gh.set([]);
  for (const input of [
    { action: "write", url: issueUrl },
    { action: "read", url: issueUrl, args: ["issue", "close", "7"] },
    { action: "read", url: issueUrl, endpoint: "/repos/acme/widgets/issues/7" },
    { action: "read", url: issueUrl, projection: ".body" },
    { action: "read", url: issueUrl, query: "mutation { closeIssue }" },
    { action: "read", url: "https://evil.invalid/acme/widgets/issues/7" },
    { action: "read", url: issueUrl, bodyOffset: 8_001 },
    { action: "read", url: issueUrl, source: "comments" },
    { action: "comments", url: issueUrl, source: "unknown" },
    { action: "comments", url: issueUrl, perPage: 6 },
    { action: "comments", url: issueUrl, page: 1_001 },
    { action: "comments", url: issueUrl, bodyLimit: 20 },
    { action: "comments", url: issueUrl, source: "reviews" },
    { action: "comments", url: pullUrl, source: "thread_comments" },
  ]) await assert.rejects(invoke(input), /Invalid|Use an https/);
  assert.deepEqual(await gh.calls(), []);
});

await test("github_read returns structured authentication failures and preserves aborts", async (t) => {
  const gh = await fakeGh(t);
  await gh.set([response("/repos/acme/widgets/issues/7", undefined, { status: 401, exit: 1, error: "HTTP 401 authentication failed" })]);
  const auth = await invoke({ action: "read", url: issueUrl });
  assert.equal(auth.isError, true);
  assertStructured(auth);
  assert.equal(auth.structuredContent.error.code, "authentication");
  assert.match(auth.structuredContent.error.message, /authentication failed/);

  const before = new AbortController();
  before.abort();
  await assert.rejects(invoke({ action: "read", url: issueUrl }, before.signal), { name: "AbortError" });
  assert.equal((await gh.calls()).length, 1);

  await gh.set([response("/repos/acme/widgets/issues/7", item("issue", 7, "later"), { delay: 1_000 })]);
  const controller = new AbortController();
  const pending = invoke({ action: "read", url: issueUrl }, controller.signal);
  const rejected = assert.rejects(pending, { name: "AbortError" });
  await gh.wait(1);
  controller.abort();
  await rejected;
  assert.equal((await gh.calls()).length, 1);
});

const owners = ["Acme"];
const revisions = createGitHubRevisionTool({ owners });
owners.push("other");
const repository = "acme/widgets";
const sha = "b".repeat(40);
const baseSha = "a".repeat(40);
const path = "config/values.yaml";
const fileInput = { action: "file", repository, sha, path };
const diffInput = { ...fileInput, action: "diff", baseSha };
const pathsInput = { action: "paths", repository, baseSha, sha };
const compare = `/repos/${repository}/compare/${baseSha}...${sha}`;

function commit(oid, text, name = path) {
  const byteSize = Buffer.byteLength(text);
  const blob = createHash("sha1").update(`blob ${byteSize}\0`).update(text).digest("hex");
  return { __typename: "Commit", oid, file: { path: name, mode: 0o100644, oid: blob,
    object: { __typename: "Blob", oid: blob, byteSize, isBinary: false, isTruncated: false, text } } };
}
function snapshot(target, base) {
  return { data: { repository: { nameWithOwner: "Acme/Widgets", target, base } } };
}
function graph(value, extra = {}) { return response("/graphql", value, { method: "POST", ...extra }); }
function comparison(files, extra = {}) {
  return response(compare, { url: `https://api.github.com${compare}`, base_commit: { sha: baseSha },
    merge_base_commit: { sha: baseSha }, files, ...extra }, { fields: { page: "1", per_page: "1" } });
}
async function revision(input, signal) {
  const result = await revisions.execute("revision", input, signal, undefined, {});
  assertStructured(result);
  assert.ok(Buffer.byteLength(content(result)) <= 16 * 1024);
  const output = result.structuredContent;
  assert.equal(Check(revisions.outputSchema, output), true);
  assert.equal(output.ok, !result.isError);
  assert.equal(output.repository, input.repository.toLowerCase());
  assert.equal(output.sha, input.sha.toLowerCase());
  assert.equal(output.baseSha, input.baseSha?.toLowerCase());
  assert.equal(new Date(output.observedAt).toISOString(), output.observedAt);
  if (!output.ok) assert.equal(output.data, undefined);
  return output;
}

test("revision access requires explicit owners, exact commits and closed action inputs before dispatch", async t => {
  const gh = await fakeGh(t);
  await gh.set([]);
  for (const owners of [[], [""], ["*"], ["name/child"], ["foo.bar"]]) {
    assert.throws(() => createGitHubRevisionTool({ owners }));
  }
  assert.equal(revisions.exposure, "deferred");
  assert.equal(revisions.annotations.readOnlyHint, true);
  assert.equal(revisions.annotations.destructiveHint, false);
  for (const input of [
    ...["acme2/widgets", "other/widgets", "acme/..", "acme/.", "acme/hi.git", "acme/a/b", "acme/../other/repo",
      "acme/foo?ref=main", "acme/foo%2fbar", "acme/{repo}", "acme/foo\n"].map(repository => ({ ...fileInput, repository })),
    ...["abc123", "main", "a".repeat(39), "z".repeat(40), sha + "^", sha + "\n", `@${path}`].flatMap(value =>
      [{ ...fileInput, sha: value }, { ...pathsInput, baseSha: value }]),
    ...[null, "", "/etc/x", "../x", "dir//y", "./x", "sub/.GIT/HEAD", "x\\y", "x\ty", "\ud800", "x".repeat(513)].flatMap(path =>
      [{ ...fileInput, path }, { ...diffInput, path }]),
    { ...fileInput, baseSha }, { ...fileInput, offset: 0, startLine: 1 }, { ...fileInput, basePath: path },
    { ...fileInput, action: "diff" }, { ...diffInput, startLine: 1 }, { ...diffInput, basePath: "../hidden" },
    { ...pathsInput, limit: 101 }, { ...pathsInput, path }, { ...pathsInput, basePath: path },
    ...[{ query: "query" }, { method: "PUT" }, { projection: "body" }, { endpoint: "/user" }, { host: "other" },
      { owner: "other" }, { action: "write" }, { limit: 2001 }, { offset: -1 }, { offset: "0" }].map(extra => ({ ...fileInput, ...extra })),
  ]) {
    assert.throws(() => revisions.prepareArguments(input), TypeError, JSON.stringify(input));
    await assert.rejects(revision(input), TypeError, JSON.stringify(input));
  }
  await assert.rejects(invoke(fileInput));
  await assert.rejects(revision(fileInput, AbortSignal.abort()), { name: "AbortError" });
  assert.deepEqual(await gh.calls(), []);
});

test("file windows preserve Git bytes, line anchors and literal GraphQL paths without typed gh expansion", async t => {
  const gh = await fakeGh(t);
  const name = '@dir/{owner}/$path " #.yaml';
  const text = "α😀\r\nline 😀!\n";
  const target = commit(sha, text, name);
  await gh.set([graph(snapshot(target), { fields: { owner: "acme", name: "widgets", sha, path: name } })]);
  const input = { ...fileInput, repository: "ACME/Widgets", sha: sha.toUpperCase(), path: name };
  const first = await revision({ ...input, startLine: 2, limit: 6, baseSha: null, offset: null });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.deepEqual(first.data, { offset: 4, nextOffset: 10, total: 12, coverage: "page", path: name,
    file: { blobSha: target.file.oid, bytes: Buffer.byteLength(text), mode: "100644" },
    text: "line 😀", startLine: 2, startsMidLine: false });
  const last = await revision({ ...input, offset: first.data.nextOffset });
  assert.equal(last.data.coverage, "page");
  assert.equal(last.data.nextOffset, null);
  assert.equal(last.data.startsMidLine, true);
  assert.equal(last.data.text, "!\n");
  const full = await revision(input);
  assert.equal(full.data.text, text);
  assert.equal(full.data.coverage, "complete");
  assert.equal((await revision({ ...input, offset: 13 })).error.code, "offset_out_of_range");
  assert.equal((await revision({ ...input, startLine: 4 })).error.code, "line_out_of_range");
  const calls = await gh.calls();
  assert.equal(calls.length, 5);
  for (const { args, fields } of calls) {
    assert.deepEqual(args.slice(0, 7), ["api", "graphql", "--hostname", "github.com", "--method", "POST", "--include"]);
    for (const key of ["path", "name", "owner", "sha"]) assert.equal(args[args.indexOf(`${key}=${fields[key]}`) - 1], "-f");
    assert.ok(!fields.query.includes(name));
    assert.match(fields.query, /followRenames: false/);
    assert.match(fields.query, /object\(oid: \$sha\)/);
    assert.match(fields.query, /file\(path: \$path\)/);
    assert.equal(Object.hasOwn(fields, "baseSha"), false);
  }
});

test("revision pages advance at the encoded limit and never return an over-budget capture", async t => {
  const gh = await fakeGh(t);
  const name = "🙂".repeat(512);
  const text = "\u0001".repeat(3000) + "\n";
  await gh.set([graph(snapshot(commit(sha, text, name), commit(baseSha, "earlier\n", name)))]);
  const request = { ...diffInput, path: name };
  const start = await revision(request);
  assert.equal(start.ok, true, JSON.stringify(start));
  let value = start.data.text;
  let offset = start.data.nextOffset;
  while (offset !== null) {
    const { data } = await revision({ ...request, offset });
    assert.equal(data.offset, [...value].length);
    assert.ok(data.text.length > 0);
    value += data.text;
    offset = data.nextOffset;
  }
  assert.ok(value.endsWith(`-earlier\n+${text}`));
  await gh.set([graph({ ...snapshot(commit(sha, "must not be returned")), padding: "x".repeat(1024 * 1024) })]);
  const over = await revision(fileInput);
  assert.equal(over.ok, false);
  assert.equal(over.data, undefined);
  assert.equal((await gh.calls()).length, 1);
});

test("partial, missing, binary, substituted and oversized objects cannot supply file or diff evidence", async t => {
  const gh = await fakeGh(t);
  const cases = [
    [r => { r.errors = [{ message: "private" }]; }, "incomplete_graphql_response"],
    [r => { r.data.repository.nameWithOwner = "other/widgets"; }, "repository_mismatch"],
    [(_, repo) => { repo.target = null; }, "commit_unavailable"],
    [(_, repo) => { repo.target.oid = baseSha; }, "commit_unavailable"],
    [(_, repo) => { repo.target.__typename = "Tag"; }, "commit_unavailable"],
    [(_, repo) => { repo.base = null; }, "commit_unavailable", "base"],
    [(_, repo) => { repo.base.file.path = "different"; }, "path_unavailable", "base"],
    [(_, repo) => { repo.target.file = null; }, "path_unavailable"],
    [(_, repo) => { repo.target.file.mode = 0o120000; }, "not_regular_file"],
    [(_, repo) => { repo.target.file.object.__typename = "Tree"; }, "not_regular_file"],
    [(_, repo) => { repo.base.file.object.isTruncated = true; }, "incomplete_or_oversized_blob", "base"],
    [(_, repo) => { repo.target = commit(sha, "x".repeat(256 * 1024 + 1)); }, "incomplete_or_oversized_blob"],
    [(_, repo) => { repo.target.file.object.isBinary = null; }, "non_text_blob"],
    [(_, repo) => { repo.target.file.object.isBinary = true; }, "non_text_blob"],
    [(_, repo) => { repo.target.file.object.text = null; }, "non_text_blob"],
    [(_, repo) => { repo.target.file.object.text = "PRIVATE"; }, "blob_mismatch"],
    [(_, repo) => { repo.target.file.object.byteSize++; }, "blob_mismatch"],
    [(_, repo) => { repo.base.file.oid = sha; }, "blob_mismatch", "base"],
    [(_, repo) => { repo.base = commit(baseSha, "x\n".repeat(2050)); }, "diff_span_limit"],
  ];
  await gh.set(cases.map(([change], i) => {
    const value = snapshot(commit(sha, "private"), commit(baseSha, "before"));
    change(value, value.data.repository);
    return graph(value, { occurrence: i + 1 });
  }));
  for (const [, code, side] of cases) {
    const result = await revision(diffInput);
    assert.equal(result.error?.code, code, JSON.stringify(result));
    if (side) assert.equal(result.error.side, side);
    assert.ok(!JSON.stringify(result).includes("private"));
  }
  assert.equal((await gh.calls()).length, cases.length);
});

test("GraphQL errors never deliver partial data and retain only a known cause and side across gh exits", async t => {
  const gh = await fakeGh(t);
  const missingBase = { type: "NOT_FOUND", path: ["repository", "base", "file"], message: "private" };
  const forbidden = { type: "FORBIDDEN", path: ["repository", "target"], message: "private" };
  const cases = [
    [[missingBase], { code: "path_unavailable", side: "base" }],
    [[forbidden], { code: "permission", side: "target" }],
    [[{ type: "NOT_FOUND", path: ["repository"] }], { code: "source_unavailable" }],
    [[{ type: "NOT_FOUND", path: ["repository", "target"] }], { code: "commit_unavailable", side: "target" }],
    [[missingBase, forbidden], { code: "incomplete_graphql_response" }],
    [[{ type: "private", path: ["private"] }], { code: "incomplete_graphql_response" }],
  ];
  for (const exit of [1, 0]) {
    for (const [errors, expected] of cases) {
      const value = { ...snapshot(commit(sha, "private"), commit(baseSha, "before")), errors };
      if (errors[0].path[1] === "base") value.data.repository.base.file = null;
      await gh.set([graph(value, { exit, error: "private" })]);
      const result = await revision(diffInput);
      assert.deepEqual(result.error, expected);
      assert.ok(!JSON.stringify(result).includes("private"));
      assert.equal((await gh.calls()).length, 1);
    }
  }
  // An unsuccessful command cannot produce evidence even with an apparently valid complete response.
  await gh.set([graph(snapshot(commit(sha, "private")), { exit: 1, error: "private" })]);
  assert.deepEqual((await revision(fileInput)).error, { code: "github_read_failed" });
});

test("a paged selected diff uses both complete blobs, not a producer patch, and preserves rename and mode evidence", async t => {
  const gh = await fakeGh(t);
  const basePath = "before/$&.yaml";
  const before = commit(baseSha, "retryBudget: 7\n", basePath);
  const after = commit(sha, "retryBudget: 3 😀\n");
  after.file.mode = 0o100755;
  await gh.set([graph(snapshot(after, before), { fields: { basePath, baseSha, sha, path } })]);
  let text = "";
  let offset = 0;
  let count = 0;
  do {
    const { data } = await revision({ ...diffInput, basePath, offset, limit: 27 });
    assert.equal(data.coverage, "page");
    assert.equal(data.baseFile.blobSha, before.file.oid);
    assert.equal(data.file.blobSha, after.file.oid);
    assert.equal(data.file.mode, "100755");
    assert.equal(data.basePath, basePath);
    assert.equal(data.path, path);
    assert.equal(data.offset, [...text].length);
    text += data.text;
    offset = data.nextOffset;
    assert.ok(++count < 10);
  } while (offset !== null);
  assert.equal((await gh.calls()).length, count);
  assert.ok(text.startsWith(`--- ${basePath}\n+++ ${path}\n`));
  assert.ok(text.endsWith("-retryBudget: 7\n+retryBudget: 3 😀\n"));
  const identical = commit(baseSha, after.file.object.text);
  await gh.set([graph(snapshot(after, identical))]);
  const modeOnly = await revision(diffInput);
  assert.equal(modeOnly.data.text, "");
  assert.equal(modeOnly.data.coverage, "complete");
  assert.notEqual(modeOnly.data.file.mode, modeOnly.data.baseFile.mode);
});

test("changed paths preserve both rename sides, byte windows and cap gaps independently of text patches", async t => {
  const gh = await fakeGh(t);
  const rows = Array.from({ length: 30 }, (_, i) => ({ filename: `${i}/` + "😀".repeat(400),
    previous_filename: `prev${i}/` + "😀".repeat(400), status: "renamed", patch: "private" }));
  await gh.set([comparison(rows)]);
  const actual = [];
  let digest;
  let pages = 0;
  let offset = 0;
  do {
    const { data } = await revision({ ...pathsInput, offset });
    assert.equal(data.coverage, "page");
    assert.equal(data.total, rows.length);
    assert.equal(data.offset, actual.length);
    digest ??= data.pathListSha256;
    assert.equal(data.pathListSha256, digest);
    assert.ok(data.items.length > 0);
    actual.push(...data.items);
    offset = data.nextOffset;
    assert.ok(++pages < 30);
  } while (offset !== null);
  assert.deepEqual(actual, rows.map(({ filename, previous_filename, status }) => ({ path: filename, previousPath: previous_filename, status })));
  const calls = await gh.calls();
  assert.equal(calls.length, pages);
  assert.ok(calls.every(call => call.endpoint === compare && call.method === "GET" && !call.args.includes("--paginate")));
  await gh.set([comparison(rows.slice(0, 1))]);
  const short = await revision(pathsInput);
  assert.equal(short.data.coverage, "complete");
  assert.notEqual(short.data.pathListSha256, digest);
  const capped = Array.from({ length: 300 }, (_, i) => ({ filename: `src/${i}`, status: i ? "modified" : "renamed" }));
  await gh.set([comparison(capped)]);
  const last = await revision({ ...pathsInput, offset: 295 });
  assert.equal(last.data.nextOffset, null);
  assert.equal(last.data.coverage, "gap");
  assert.deepEqual(last.data.gapReasons, ["compare_file_limit", "previous_path_unavailable"]);
});

test("wrong compare identities, substituted merge bases and missing responses are gaps, not empty path lists", async t => {
  const gh = await fakeGh(t);
  const row = { filename: path, status: "modified" };
  for (const [reply, code] of [
    [comparison([], { url: `https://api.github.com${compare.replace("acme", "other")}` }), "comparison_mismatch"],
    [comparison([], { url: `https://api.github.com${compare.replace(sha, baseSha)}` }), "comparison_mismatch"],
    [comparison([], { base_commit: { sha } }), "comparison_mismatch"],
    [comparison([], { merge_base_commit: { sha } }), "merge_base_mismatch"],
    [comparison(null), "invalid_path_list"], [comparison({}), "invalid_path_list"],
    [comparison([row, row]), "invalid_path_list"],
    [comparison([{ ...row, filename: "bad/../path" }]), "invalid_path_list"],
    [response(compare, null, { status: 404, exit: 1, error: "private" }), "source_unavailable"],
    [response(compare, null, { status: 401, exit: 1, error: "private" }), "authentication"],
    [response(compare, null, { status: 403, exit: 1, error: "private" }), "permission"],
    [response(compare, null, { exit: 1, error: "private" }), "github_read_failed"],
  ]) {
    await gh.set([reply]);
    const result = await revision(pathsInput);
    assert.equal(result.error?.code, code, JSON.stringify(result));
    assert.ok(!JSON.stringify(result).includes("private"));
    assert.equal((await gh.calls()).length, 1);
  }
});
