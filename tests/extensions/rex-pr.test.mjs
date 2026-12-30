import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import rexPr from "../../extensions/rex-pr.ts";

function setEnv(t, key, value) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

async function setup(t, block = "block:test") {
  const home = await mkdtemp(join(tmpdir(), "pi-rex-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  setEnv(t, "HOME", home);
  setEnv(t, "REX_BLOCK", block || undefined);
  const directory = join(home, ".local", "state", "rex-pr");
  const record = join(directory, `${process.pid}.json`);
  return {
    home, block, directory, record,
    readRecord: async () => JSON.parse(await readFile(record, "utf8")),
    openSession: (path) => SessionManager.open(path, home),
    newSession: () => SessionManager.create(home, home),
  };
}

function start(sessionManager, reason = "startup") {
  const tools = new Map();
  const handlers = new Map();
  const notices = [];
  const ctx = { sessionManager, hasUI: true, ui: { notify: (...args) => notices.push(args) } };
  rexPr({
    registerTool: (tool) => tools.set(tool.name, tool),
    on: (event, handler) => handlers.set(event, handler),
    appendEntry: (type, data) => sessionManager.appendCustomEntry(type, data),
  });
  handlers.get("session_start")({ reason }, ctx);
  const invoke = (tool, params, signal) => tools.get(tool).execute("call", params, signal, undefined, ctx);
  return {
    notices,
    change: (action, pr) => invoke("rex_pr_ownership", { action, pr }),
    lookup: async (params, signal) => JSON.parse((await invoke("rex_find_window", params, signal)).content[0].text),
    shutdown: (reason = "quit") => handlers.get("session_shutdown")({ reason }, ctx),
  };
}

test("PR ownership is a session-wide set, not a review or branch state", async (t) => {
  const fixture = await setup(t);
  const session = fixture.newSession();
  const review = session.appendMessage({ role: "user", content: "Review https://github.com/org/repo/pull/10", timestamp: 1 });
  const first = start(session);
  // The discovery protocol uses a PID-named JSON file and full PR IDs.
  assert.deepEqual(await fixture.readRecord(), { pid: process.pid, block: fixture.block, prs: [] });
  await assert.rejects(first.change("claim", "repo#10"));
  await assert.rejects(first.change("claim", "https://github.com/org/repo/issues/10"));
  await first.change("claim", "https://github.com/Org/Repo/pull/11");
  const entryCount = session.getEntryCount();
  await first.change("claim", "ORG/REPO#11");
  await first.change("disown", "org/repo#10");
  assert.equal(session.getEntryCount(), entryCount);
  session.branch(review);
  await first.change("claim", "org/other.repo#12");
  assert.deepEqual(await fixture.readRecord(), { pid: process.pid, block: fixture.block, prs: ["org/repo#11", "org/other.repo#12"] });
  assert.deepEqual(await readdir(fixture.directory), [`${process.pid}.json`]);

  first.shutdown("new");
  assert.deepEqual(await readdir(fixture.directory), []);
  const second = start(fixture.newSession(), "new");
  assert.deepEqual((await fixture.readRecord()).prs, []);
  second.shutdown("resume");
  const resumed = start(fixture.openSession(session.getSessionFile()), "resume");
  assert.deepEqual((await fixture.readRecord()).prs, ["org/repo#11", "org/other.repo#12"]);
  await resumed.change("disown", "org/repo#11");
  assert.deepEqual((await fixture.readRecord()).prs, ["org/other.repo#12"]);
  resumed.shutdown("fork");
  const fork = SessionManager.forkFrom(session.getSessionFile(), fixture.home, fixture.home);
  const forked = start(fork, "fork");
  assert.deepEqual((await fixture.readRecord()).prs, []);
  forked.shutdown("resume");
  const reopened = start(fixture.openSession(session.getSessionFile()));
  assert.deepEqual((await fixture.readRecord()).prs, ["org/other.repo#12"]);
  reopened.shutdown();
  reopened.shutdown();
  assert.deepEqual(await readdir(fixture.directory), []);
});

test("claims persist when Rex is absent or the registry is unavailable", async (t) => {
  const fixture = await setup(t, "");
  const session = fixture.newSession();
  session.appendMessage({ role: "user", content: "Claim org/repo#1", timestamp: 1 });
  const outside = start(session);
  await outside.change("claim", "org/repo#1");
  outside.shutdown();
  await assert.rejects(readdir(fixture.directory), { code: "ENOENT" });
  assert.deepEqual(outside.notices, []);

  process.env.REX_BLOCK = "block:inside";
  await mkdir(join(fixture.home, ".local", "state"), { recursive: true });
  await writeFile(fixture.directory, "Not a directory");
  const inside = start(fixture.openSession(session.getSessionFile()));
  assert.equal(inside.notices[0]?.[1], "warning");
  await inside.change("claim", "org/repo#2");
  inside.shutdown();
  await rm(fixture.directory);
  const recovered = start(fixture.openSession(session.getSessionFile()));
  assert.deepEqual((await fixture.readRecord()).prs, ["org/repo#1", "org/repo#2"]);
  recovered.shutdown();
});

test("window lookup uses JSON arguments, never starts Rex, and returns its matches", async (t) => {
  const { home, newSession } = await setup(t, "");
  setEnv(t, "PATH", home);
  setEnv(t, "REX_TEST_HOME", home);
  await writeFile(join(home, "rex"), `#!/bin/sh
printf '%s\\n' "$@" > "$REX_TEST_HOME/argv"
/bin/cat "$REX_TEST_HOME/response"
`, { mode: 0o700 });
  const client = start(newSession());
  const query = `--eval x $(echo hi) ' "\nrepo#12`;
  const match = { session_id: "session:test", window_id: "window:test", label: "Title", session: "test", prs: ["org/repo#12"] };
  for (const [response, focus] of [
    [{ status: "focused", matches: [match] }, undefined],
    [{ status: "found", matches: [match] }, false],
    [{ status: "ambiguous", matches: [match, { ...match, window_id: "window:other" }] }, undefined],
    [{ status: "not_found" }, false],
  ]) {
    await writeFile(join(home, "response"), JSON.stringify(response));
    assert.deepEqual(await client.lookup({ query, focus }), response);
    const argv = (await readFile(join(home, "argv"), "utf8")).trimEnd().split("\n");
    // These are CLI protocol arguments. In particular, the query cannot supply any flags.
    assert.deepEqual(argv, ["do", "find_window", "--args", JSON.stringify({ query, focus: focus ?? true }), "--json", "--autostart=false"]);
  }
  await assert.rejects(client.lookup({ query: "   " }));
  await writeFile(join(home, "response"), "not JSON");
  await assert.rejects(client.lookup({ query }));
  await writeFile(join(home, "response"), '{"status":"unexpected"}');
  await assert.rejects(client.lookup({ query }));
  await writeFile(join(home, "rex"), "#!/bin/sh\necho 'test server unavailable' >&2\nexit 1\n");
  await assert.rejects(client.lookup({ query }), /test server unavailable/);
});
