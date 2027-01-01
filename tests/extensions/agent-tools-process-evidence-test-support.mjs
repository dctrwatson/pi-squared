import test, { after } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

// The artifact module sets its default root at import time. Give each worker its own root.
const temporaryRoot = await fs.mkdtemp(join(tmpdir(), "pi-evidence-root-"));
after(() => fs.rm(temporaryRoot, { recursive: true, force: true }));
const oldTmpdir = process.env.TMPDIR;
process.env.TMPDIR = temporaryRoot;
const [{ createAgentBashTool }, { createAgentGitTool }, { createAgentGhTool }, processArtifacts] = await Promise.all([
  import("../../extensions/agent-tools/bash.ts"),
  import("../../extensions/agent-tools/git.ts"),
  import("../../extensions/agent-tools/gh.ts"),
  import("../../extensions/agent-tools/process-artifacts.ts"),
]).finally(() => {
  if (oldTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = oldTmpdir;
});
export { processArtifacts };
const { removeProcessArtifact, unpinProcessArtifact } = processArtifacts;

export const factories = { bash: createAgentBashTool, git: createAgentGitTool, gh: createAgentGhTool };
export const context = (cwd) => ({
  cwd,
  sessionManager: { getSessionId: () => "evidence", getSessionFile: () => undefined },
});

export async function withProcess(name, source, callback, cleanupLimitMs = 500) {
  const cwd = await fs.mkdtemp(join(tmpdir(), "pi-process-evidence-"));
  const script = join(cwd, "command.cjs");
  const oldPath = process.env.PATH;
  let artifact;
  try {
    await fs.writeFile(script, source);
    if (name !== "bash") {
      await fs.writeFile(join(cwd, name), `#!${process.execPath}\n${source}`);
      await fs.chmod(join(cwd, name), 0o755);
      process.env.PATH = `${cwd}${delimiter}${oldPath ?? ""}`;
    }
    const tool = factories[name]({ onArtifactCreated: (created) => { artifact = created; }, cleanupLimitMs });
    const input = name === "bash" ? { command: `"${process.execPath}" "${script}"` } : { args: ["evidence"] };
    await callback({ cwd, tool, input, artifact: () => artifact });
  } finally {
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    if (artifact) {
      unpinProcessArtifact(artifact.directory);
      await removeProcessArtifact(artifact.directory);
    }
    await fs.rm(cwd, { recursive: true, force: true });
  }
}

const progressSource = `
require("node:fs").appendFileSync("executions", "once\\n");
process.stdout.write("READY\\n");
setInterval(() => {}, 1000);
`;

async function reapGroup(group) {
  try { process.kill(-group, "SIGKILL"); } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
  const deadline = Date.now() + 1000;
  while (true) {
    try { process.kill(-group, 0); } catch (error) {
      if (error.code === "ESRCH") return;
      if (error.code !== "EPERM") throw error;
    }
    assert.ok(Date.now() < deadline, "Fixture process group did not exit");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export async function withObservedProcess(t, name, callback, { source = progressSource, cleanupLimitMs } = {}) {
  await withProcess(name, source, async (fixture) => {
    const spawn = childProcess.spawn;
    let group;
    t.mock.method(childProcess, "spawn", (...args) => {
      const child = spawn(...args);
      child.once("spawn", () => { group = child.pid; });
      return child;
    });
    syncBuiltinESMExports();
    const kill = process.kill;
    try {
      await callback({ ...fixture, group: () => group, kill });
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      if (group) await reapGroup(group);
    }
  }, cleanupLimitMs);
}

function directSignalSource(stopReason) {
  return `
const fs = require("node:fs");
fs.appendFileSync("executions", "once\\n");
process.on("SIGTERM", () => {});
fs.writeSync(1, "BEFORE_STOP\\n");
${stopReason === "output_limit" ? 'const data = Buffer.alloc(65536, 65); for (let i = 0; i < 1025; i++) fs.writeSync(1, data);' : ""}
setInterval(() => { if (fs.existsSync("release")) process.exit(0); }, 5);
`;
}

export function testDirectSignalFailure(signal) {
  for (const name of ["git", "gh"]) {
    for (const persistent of [false, true]) {
      test(`${name} verifies ${persistent ? "persistent" : "departing"} groups after ${signal} EPERM`, async (t) => {
        const stopReason = signal === "SIGTERM" ? "output_limit" : "cancelled";
        const originalCode = stopReason === "output_limit" ? "OUTPUT_LIMIT" : "CANCELLED";
        const cleanupLimitMs = signal === "SIGKILL" ? 3_000 : 500;
        await withObservedProcess(t, name, async ({ cwd, tool, input, group, kill }) => {
          const now = Date.now;
          let elapsedMs = 0;
          // Keep real timers so the child can exit and Node can drain its pipes.
          t.mock.method(Date, "now", () => now() + elapsedMs);
          let injected = 0;
          let checkedAfterError = 0;
          t.mock.method(process, "kill", (pid, requestedSignal) => {
            if (pid === -group() && requestedSignal === signal) {
              assert.doesNotThrow(() => kill(pid, 0));
              injected += 1;
              if (!persistent) writeFileSync(join(cwd, "release"), "yes");
              throw Object.assign(new Error(`injected ${signal} permission failure`), { code: "EPERM" });
            }
            if (injected > 0 && pid === -group() && requestedSignal === 0) {
              checkedAfterError += 1;
              // Let the tool retry before the persistent group reaches its deadline.
              if (persistent && checkedAfterError === 2) elapsedMs += cleanupLimitMs;
            }
            const result = kill(pid, requestedSignal);
            if (signal === "SIGKILL" && pid === -group() && requestedSignal === "SIGTERM") {
              // Advance past the TERM grace period after sending the real signal.
              elapsedMs += 2_000;
            }
            return result;
          });
          const abort = new AbortController();
          const result = await tool.execute("signal-race", input, abort.signal, (update) => {
            if (stopReason === "cancelled" && update.content[0].text.includes("BEFORE_STOP")) abort.abort();
          }, context(cwd));
          assert.equal(injected, 1);
          assert.ok(checkedAfterError > 0);
          assert.equal(result.isError, true);
          assert.equal(result.details.error.code, persistent ? "PROCESS_CONTROL_FAILED" : originalCode);
          assert.equal(result.details.process.stop_reason, stopReason);
          assert.equal(result.details.process.cleanup, persistent ? "failed" : "complete");
          if (persistent) {
            // The failure reports the injected cause and the original stop code.
            assert.ok(result.details.error.message.includes(`injected ${signal} permission failure`));
            assert.ok(result.details.error.message.includes(originalCode));
            assert.equal(result.details.process.exit_code, null);
            assert.equal(result.details.process.artifact, undefined);
            assert.doesNotThrow(() => kill(-group(), 0));
          } else {
            assert.equal(result.details.process.exit_code, 0);
            assert.throws(() => kill(-group(), 0), { code: "ESRCH" });
          }
          const saved = await fs.open(result.details.process.stdout.artifact, "r");
          try {
            const prefix = Buffer.alloc(12);
            await saved.read(prefix, 0, prefix.length, 0);
            assert.equal(prefix.toString(), "BEFORE_STOP\n");
          } finally { await saved.close(); }
          assert.equal(await fs.readFile(join(cwd, "executions"), "utf8"), "once\n");
          assert.ok(Buffer.byteLength(result.content[0].text) <= 8192);
        }, { source: directSignalSource(stopReason), cleanupLimitMs });
      });
    }
  }
}
