import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { delimiter, dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { PiSessionStore, readWorkspaceSession, workspaceMetadata } from "../../extensions/workspace/sessions.ts";
import { CREATE_WORKSPACE_TOOL, git, removeRepository, repository, workspaceExtension } from "./workspace-test-support.mjs";

const piw = fileURLToPath(new URL("../../bin/piw", import.meta.url));

async function fixture(t) {
  const temporary = await repository();
  t.after(() => removeRepository(temporary));
  const root = await realpath(temporary);
  const agent = join(root, ".git", "agent");
  const bin = join(root, ".git", "bin");
  await mkdir(agent);
  await mkdir(bin);
  await writeFile(join(bin, "pi"), `#!/usr/bin/env node
console.log(JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }));
`, { mode: 0o755 });
  const env = {
    ...process.env,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    PI_CODING_AGENT_DIR: agent,
    PI_CODING_AGENT_SESSION_DIR: "",
  };
  delete env.OSC7577_TOKEN;
  const launch = (args, sessionDir = "", cwd = root) => {
    const child = spawnSync(piw, args, {
      cwd,
      env: { ...env, PI_CODING_AGENT_SESSION_DIR: sessionDir },
      encoding: "utf8",
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stderr, "");
    const result = JSON.parse(child.stdout);
    assert.equal(result.args[0], "--session");
    return { cwd: result.cwd, session: result.args[1], forwarded: result.args.slice(2) };
  };
  return { root, agent, launch };
}

test("piw uses the environment for new sessions and a forwarded override for workspace forks", async (t) => {
  const { agent, launch } = await fixture(t);
  await writeFile(join(agent, "settings.json"), JSON.stringify({ sessionDir: "global-sessions" }));
  const envDir = join(agent, "env-sessions");
  const source = launch(["new", "feature", "--no-worktree"], envDir);
  assert.equal(dirname(source.session), envDir);
  const header = (await readWorkspaceSession(source.session)).header;
  assert.equal(header.cwd, source.cwd);
  const sourceFile = await readFile(source.session, "utf8");

  // Pi reports these argument errors, not piw. The stand-in Pi records the forwarded arguments.
  const forwarded = ["--session-dir", "cli-sessions", "--mode", "invalid", "-z"];
  const fork = launch(["feature", "--worktree", "--", ...forwarded], envDir);
  assert.notEqual(fork.cwd, source.cwd);
  assert.equal(dirname(fork.session), join(fork.cwd, "cli-sessions"));
  assert.deepEqual(fork.forwarded, forwarded);
  const snapshot = await readWorkspaceSession(fork.session);
  assert.equal(snapshot.header.parentSession, source.session);
  assert.equal(snapshot.header.cwd, fork.cwd);
  assert.equal(snapshot.metadata.cwd, fork.cwd);
  assert.equal(await readFile(source.session, "utf8"), sourceFile);

  const resumed = launch(["feature", "--", "--session-dir", "unused"], envDir, fork.cwd);
  assert.equal(resumed.session, fork.session);
});

test("piw uses target checkout settings and keeps Pi's default when no override applies", async (t) => {
  const { root, agent, launch } = await fixture(t);
  const initial = launch(["new", "default"]);
  assert.equal(dirname(dirname(initial.session)), join(agent, "sessions"));

  await writeFile(join(agent, "settings.json"), JSON.stringify({ sessionDir: "global-sessions" }));
  const global = launch(["new", "global", "--", "--", "--session-dir", "not-a-flag"]);
  assert.equal(dirname(global.session), join(global.cwd, "global-sessions"));

  const projectConfig = join(root, ".pi");
  await mkdir(projectConfig);
  await writeFile(join(projectConfig, "settings.json"), JSON.stringify({ sessionDir: "project-sessions" }));
  git(root, "add", "-f", ".pi/settings.json");
  git(root, "commit", "-m", "Configure target session storage");
  const project = launch(["new", "project"]);
  assert.equal(dirname(project.session), join(project.cwd, "project-sessions"));
});

function useAgentDir(t, agent) {
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  });
}

test("/ws creation and promotion use Pi's active session directory override", async (t) => {
  const { root, agent } = await fixture(t);
  useAgentDir(t, agent);
  const commands = new Map();
  const tools = new Map();
  workspaceExtension({
    on() {},
    registerCommand: (name, command) => commands.set(name, command),
    registerTool: (tool) => tools.set(tool.name, tool),
  });
  const ws = commands.get("ws");
  assert.ok(ws);
  const firstDir = join(agent, "create-sessions");
  const forkDir = join(agent, "fork-sessions");
  const ctx = {
    cwd: root,
    mode: "tui",
    sessionManager: SessionManager.create(root, firstDir),
    isIdle: () => true,
    waitForIdle: async () => {},
    ui: { notify: (message, level) => assert.notEqual(level, "error", message) },
    async switchSession(path) {
      this.sessionManager = SessionManager.open(path, this.sessionManager.getCustomSessionDir());
      this.cwd = this.sessionManager.getCwd();
      return { cancelled: false };
    },
  };

  await ws.handler("new feature --no-worktree", ctx);
  const source = ctx.sessionManager.getSessionFile();
  assert.equal(dirname(source), firstDir);
  assert.equal((await readWorkspaceSession(source)).metadata.branch, "feature");

  ctx.sessionManager = SessionManager.open(source, forkDir);
  await ws.handler("--worktree", ctx);
  const fork = ctx.sessionManager.getSessionFile();
  const snapshot = await readWorkspaceSession(fork);
  assert.equal(dirname(fork), forkDir);
  assert.equal(snapshot.header.parentSession, source);
  assert.equal(snapshot.metadata.cwd, ctx.cwd);
  assert.notEqual(ctx.cwd, root);

  const create = tools.get(CREATE_WORKSPACE_TOOL);
  assert.ok(create);
  const { details } = await create.execute("test", { branch: "tool-feature" }, undefined, undefined, ctx);
  assert.equal(dirname(details.session), forkDir);
  assert.equal((await readWorkspaceSession(details.session)).metadata.branch, "tool-feature");
  assert.equal(ctx.sessionManager.getSessionFile(), fork);
});

test("workspace session storage uses the target checkout default when Pi has no override", async (t) => {
  const { root, agent } = await fixture(t);
  useAgentDir(t, agent);
  const oldCwd = join(root, ".git", "old-checkout");
  const newCwd = join(root, ".git", "new-checkout");
  const sourceDir = join(agent, "original-sessions");
  const before = workspaceMetadata(root, "old", oldCwd);
  const after = workspaceMetadata(root, "new", newCwd);
  const source = await new PiSessionStore(sourceDir).create(before);

  const activeDefault = SessionManager.open(source);
  const defaultStore = PiSessionStore.forSession(activeDefault);
  const defaultFork = await defaultStore.fork(source, after);
  const expectedDir = SessionManager.create(newCwd).getSessionDir();
  assert.notEqual(expectedDir, activeDefault.getSessionDir());
  assert.equal(dirname(defaultFork), resolve(expectedDir));
});
