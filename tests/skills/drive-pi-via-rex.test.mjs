import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { DefaultPackageManager, loadSkillsFromDir, SettingsManager } from "@earendil-works/pi-coding-agent";

const packageRoot = resolve(import.meta.dirname, "../..");
const skillPath = join(packageRoot, "skills", "drive-pi-via-rex", "SKILL.md");

test("the Pi package exposes a loadable /skill:drive-pi-via-rex", async (t) => {
  const agentDir = await mkdtemp(join(tmpdir(), "drive-pi-via-rex-test-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  const manager = new DefaultPackageManager({
    cwd: agentDir,
    agentDir,
    settingsManager: SettingsManager.inMemory(),
  });
  const resources = await manager.resolveExtensionSources([packageRoot]);
  const resource = resources.skills.find(({ path, enabled }) => enabled && path === skillPath);
  assert.ok(resource);

  const { skills, diagnostics } = loadSkillsFromDir({ dir: dirname(resource.path), source: "path" });
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(skills.map(({ name, filePath }) => ({ name, filePath })), [
    { name: "drive-pi-via-rex", filePath: skillPath },
  ]);
  const instructions = await readFile(skillPath, "utf8");
  for (const [, path] of instructions.matchAll(/\]\(([^)]+)\)/g)) await access(resolve(dirname(skillPath), path));
});

const worker = join(dirname(skillPath), "scripts/worker.ts");
const own = "block:00000000-0000-0000-0000-000000000001";
const pane = "block:00000000-0000-0000-0000-000000000002";
const session = "session:00000000-0000-0000-0000-000000000003";
const previous = { app: "pi", state: "done", updated_at: "2026-01-02T03:04:05Z", owner: { pid: 17, name: "node" } };
const fresh = { ...previous, updated_at: "2026-01-02T03:04:06Z" };
const history = "previous turn";
const reply = "new reply";

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "rex worker "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const preload = new URL("./drive-pi-via-rex-fixture.mjs", import.meta.url).href;
  const state = join(dir, "rex.json");
  return (args, overrides = {}, input = "Check this.") => {
    writeFileSync(state, JSON.stringify({ pane, calls: [], root: previous, polls: [fresh], history, reply, ...overrides }));
    const result = spawnSync(process.execPath, ["--import", preload, worker, ...args], {
      cwd: dir,
      env: { REX_BLOCK: own },
      input,
      encoding: "utf8",
      timeout: 5000,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    const saved = JSON.parse(readFileSync(state, "utf8"));
    const writes = saved.calls.filter(([command]) => command === "send" || command === "send-key");
    return { ...result, ...saved, writes };
  };
}

// The header provides the command arguments for the next shell call.
function nextAsk(result) {
  assert.equal(result.status, 0, result.stderr);
  const match = result.stdout.match(/^\w+ \| (ask [^\n]+)/m);
  assert.ok(match, result.stdout);
  const args = match[1].split(" ");
  assert.equal(args[1], pane);
  assert.equal(args.length, 3);
  return args;
}

test("launch preserves argv, directory, session and focus; a fast reply yields a new check", async (t) => {
  const run = await fixture(t);
  const launcher = ["pi", "--tui-mode", "regular", "--name", "one $argument; two"];
  const root = { ...previous, state: "idle" };
  const start = run(["start", packageRoot, session, "--", ...launcher], { root, startup: ["loading"] });
  const ask = nextAsk(start);
  const launch = start.calls.filter(([cmd]) => cmd === "run");
  assert.equal(launch.length, 1);
  assert.equal(launch[0][launch[0].indexOf("-s") + 1], session);
  assert.equal(launch[0][launch[0].indexOf("-c") + 1], packageRoot);
  assert.ok(launch[0].includes("--focus=false"));
  assert.deepEqual(launch[0].slice(launch[0].indexOf("--") + 1), launcher);
  assert.deepEqual(start.writes, []);

  const prompt = `Check '$HOME' and $(pwd) literally.\n${"Keep this line. ".repeat(48)}\nEnd with \\`;
  const result = run(ask, { root, polls: [root, fresh], padding: 3 }, `${prompt}\n`);
  assert.notDeepEqual(nextAsk(result), ask);
  assert.equal(result.submitted, prompt);
  assert.deepEqual(result.writes, [["send", "-s", pane, "-b", pane], ["send-key", "-s", pane, "-b", pane, "enter"]]);
  assert.deepEqual(result.polls, []);
  assert.ok(result.stdout.includes(reply));
  assert.ok(!result.stdout.includes(history));
});

test("a new turn can start after a settled error and uses Pi's tab expansion", async (t) => {
  const run = await fixture(t);
  const root = { ...previous, state: "error" };
  const ask = nextAsk(run(["inspect", pane], { root }));
  const result = run(ask, { root, polls: [root, fresh], padding: 1 }, "Check\tthis.");
  nextAsk(result);
  assert.equal(result.submitted, "Check    this.");
});

test("inspect binds a turn to one empty editor; stale or unsafe requests send no input", async (t) => {
  const run = await fixture(t);
  const ask = nextAsk(run(["inspect", pane]));
  for (const args of [
    ["inspect", own],
    ["ask", own, ask[2]],
    ["ask", pane.slice(-5), ask[2]],
    ["start", "missing", "--", "pi"],
  ]) {
    const result = run(args);
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.calls, []);
  }
  for (const input of ["   ", "\n /quit", " !echo test", "test\x1b[201~", "test\rnext"]) {
    const result = run(ask, {}, input);
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.writes, []);
  }
  for (const overrides of [
    { root: null },
    { root: fresh },
    { root: { ...previous, state: "working" } },
    { root: { ...previous, app: "other" } },
    { history: "different" },
    { draft: "draft" },
    { foreground: { pid: 18, name: "sh" } },
    { disablePaste: true },
  ]) {
    const result = run(ask, overrides);
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.writes, []);
  }
});

test("Enter requires a verified paste and unchanged status and is never repeated", async (t) => {
  const run = await fixture(t);
  const ask = nextAsk(run(["inspect", pane]));
  for (const overrides of [
    { received: "\x1b[200~partial\x1b[201~" },
    { menu: true },
    { afterPaste: { ...fresh, state: "blocked" } },
    { fail: "send" },
  ]) {
    const result = run(ask, overrides);
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.writes.map(([name]) => name), ["send"]);
  }
  const result = run(ask, { fail: "send-key" });
  assert.notEqual(result.status, 0);
  assert.deepEqual(result.writes.map(([name]) => name), ["send", "send-key"]);
});

test("a deadline returns reusable wait arguments without a second submission", async (t) => {
  const run = await fixture(t);
  const ask = nextAsk(run(["inspect", pane]));
  const result = run(ask, { polls: [{ ...fresh, state: "working" }] });
  assert.notEqual(result.status, 0);
  assert.equal(result.writes.length, 2);
  assert.ok(result.elapsed >= 90_000 && result.elapsed < 93_000);
  // Only the wait arguments form the continuation protocol.
  const wait = ["wait", pane, previous.updated_at];
  assert.ok(result.stderr.includes(wait.join(" ")));
  const resumed = run(wait, { root: fresh });
  nextAsk(resumed);
  assert.deepEqual(resumed.writes, []);
});

test("wait is read-only and rejects cancellation, failure, a missing root, and blocked turns", async (t) => {
  const run = await fixture(t);
  const args = ["wait", pane, previous.updated_at];
  for (const state of ["idle", "blocked", "error", null]) {
    const result = run(args, { root: state && { ...fresh, state } });
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.writes, []);
  }
  const result = run(args, {
    submitted: "Check this.",
    // Compaction can briefly restore the old resting state before work starts.
    polls: [previous, fresh, { ...fresh, state: "working" }, { ...fresh, updated_at: "2026-01-02T03:04:07Z" }],
    history: "π".repeat(12_000),
  });
  nextAsk(result);
  assert.deepEqual(result.polls, []);
  assert.deepEqual(result.writes, []);
  assert.ok(result.stdout.includes(reply));
  assert.ok(Buffer.byteLength(result.stdout) < 8192);
});
