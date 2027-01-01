import test from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { hasUnsuccessfulProcessStatus } from "../../extensions/agent-tools/tool-render.ts";
import { context, factories, processArtifacts, testDirectSignalFailure, withProcess } from "./agent-tools-process-evidence-test-support.mjs";

const {
  ARTIFACT_RETENTION_MS,
  completeProcessArtifact,
  createProcessArtifact,
  pinProcessArtifact,
  removeExpiredArtifacts,
  removeProcessArtifact,
  unpinProcessArtifact,
  writeProcessArtifactMetadata,
} = processArtifacts;

// Keep all 64 MiB capture tests in one worker.
for (const name of Object.keys(factories)) {
  for (const stream of ["stdout", "stderr"]) {
    test(`${name} retains ${stream} evidence at the capture ceiling without a second execution`, async () => {
      await withProcess(name, `
const fs = require("node:fs");
fs.appendFileSync("executions", "once\\n");
fs.writeSync(${stream === "stdout" ? 1 : 2}, "BEFORE_STOP\\n");
const data = Buffer.alloc(65536, 65);
for (let i = 0; i < 1025; i++) fs.writeSync(${stream === "stdout" ? 1 : 2}, data);
`, async ({ cwd, tool, input }) => {
        const result = await tool.execute("limit", input, undefined, undefined, context(cwd));
        assert.equal(result.isError, true);
        assert.equal(result.details.ok, false);
        assert.equal(result.details.error.code, "OUTPUT_LIMIT");
        const process = result.details.process;
        assert.equal(process.stop_reason, "output_limit");
        assert.equal(process.cleanup, "complete");
        assert.equal(process[stream].capture, "incomplete");
        assert.equal(process[stream].captured_raw_bytes, 67_108_864);
        assert.equal((await fs.stat(process[stream].artifact)).size, 67_108_864);
        const file = await fs.open(process[stream].artifact, "r");
        try {
          const prefix = Buffer.alloc(12);
          await file.read(prefix, 0, 12, 0);
          assert.equal(prefix.toString(), "BEFORE_STOP\n");
        } finally { await file.close(); }
        assert.match(result.content[0].text, /BEFORE_STOP/);
        assert.equal(await fs.readFile(join(cwd, "executions"), "utf8"), "once\n");
        assert.equal("ok" in process, false);
        assert.equal("tool" in process, false);
        assert.equal(hasUnsuccessfulProcessStatus(result.details), true);
        assert.ok(Buffer.byteLength(result.content[0].text) <= 8192);
      });
    });
  }
}

testDirectSignalFailure("SIGTERM");

test("artifact expiry starts at completion and does not remove live pins", async (t) => {
  const root = await fs.mkdtemp(join(tmpdir(), "pi-artifact-expiry-test-"));
  const artifact = await createProcessArtifact(root);
  pinProcessArtifact(artifact.directory);
  const creationExpiry = artifact.expires_at;
  try {
    const now = Date.now() + 1000;
    const old = new Date(now - ARTIFACT_RETENTION_MS - 1000);
    await fs.utimes(artifact.directory, old, old);
    await removeExpiredArtifacts(now, root);
    await fs.stat(artifact.directory);
    const completed = await completeProcessArtifact(artifact, now, { test: true });
    assert.notEqual(completed, artifact);
    assert.equal(artifact.expires_at, creationExpiry);
    assert.ok(completed.expires_at > creationExpiry);
    assert.equal(completed.expires_at, now + 604_800_000);
    assert.equal(JSON.parse(await fs.readFile(completed.metadata_path, "utf8")).expires_at, completed.expires_at);
    assert.ok(Math.abs((await fs.stat(artifact.directory)).mtimeMs - now) < 1);
    await removeExpiredArtifacts(completed.expires_at - 1, root);
    await fs.stat(artifact.directory);
    const stat = fs.stat;
    t.mock.method(fs, "stat", async (...args) => {
      const info = await stat(...args);
      if (args[0] === artifact.directory) pinProcessArtifact(artifact.directory);
      return info;
    });
    syncBuiltinESMExports();
    await removeExpiredArtifacts(completed.expires_at + 1, root);
    await stat(artifact.directory);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    unpinProcessArtifact(artifact.directory);
    await removeExpiredArtifacts(completed.expires_at + 1, root);
    await assert.rejects(fs.stat(artifact.directory), { code: "ENOENT" });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    unpinProcessArtifact(artifact.directory);
    await removeProcessArtifact(artifact.directory);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("artifact completion failure keeps its directory pinned", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "pi-artifact-expiry-test-"));
  const artifact = await createProcessArtifact(root);
  try {
    await fs.mkdir(artifact.metadata_path);
    const now = Date.now();
    await assert.rejects(completeProcessArtifact(artifact, now, {}));
    const old = new Date(now - ARTIFACT_RETENTION_MS - 1000);
    await fs.utimes(artifact.directory, old, old);
    await removeExpiredArtifacts(now, root);
    await fs.stat(artifact.directory);
    assert.equal(dirname(artifact.stdout_path), artifact.directory);
  } finally {
    unpinProcessArtifact(artifact.directory);
    await removeProcessArtifact(artifact.directory);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("generic artifacts keep creation-based expiry and expire without a process pin", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "pi-generic-artifact-test-"));
  const before = Date.now();
  const artifact = await createProcessArtifact(root);
  try {
    const after = Date.now();
    assert.ok(artifact.expires_at >= before + ARTIFACT_RETENTION_MS);
    assert.ok(artifact.expires_at <= after + ARTIFACT_RETENTION_MS);
    await fs.writeFile(artifact.stdout_path, "generic evidence\n");
    await writeProcessArtifactMetadata(artifact, { expires_at: artifact.expires_at });
    assert.equal(await fs.readFile(artifact.stdout_path, "utf8"), "generic evidence\n");
    assert.equal(JSON.parse(await fs.readFile(artifact.metadata_path, "utf8")).expires_at, artifact.expires_at);
    await removeExpiredArtifacts(before + ARTIFACT_RETENTION_MS - 1, root);
    await fs.stat(artifact.directory);
    await removeExpiredArtifacts(after + ARTIFACT_RETENTION_MS + 1000, root);
    await assert.rejects(fs.stat(artifact.directory), { code: "ENOENT" });
  } finally {
    await removeProcessArtifact(artifact.directory);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("artifact removal releases its pin only after removal succeeds", async (t) => {
  const root = await fs.mkdtemp(join(tmpdir(), "pi-artifact-removal-test-"));
  const artifact = await createProcessArtifact(root);
  pinProcessArtifact(artifact.directory);
  try {
    t.mock.method(fs, "rm", async () => { throw new Error("injected removal failure"); });
    syncBuiltinESMExports();
    assert.equal(await removeProcessArtifact(artifact.directory), false);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    const now = Date.now();
    const old = new Date(now - ARTIFACT_RETENTION_MS - 1000);
    await fs.utimes(artifact.directory, old, old);
    await removeExpiredArtifacts(now, root);
    await fs.stat(artifact.directory);
    assert.equal(await removeProcessArtifact(artifact.directory), true);
    await fs.mkdir(artifact.directory);
    await fs.utimes(artifact.directory, old, old);
    await removeExpiredArtifacts(now, root);
    await assert.rejects(fs.stat(artifact.directory), { code: "ENOENT" });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await removeProcessArtifact(artifact.directory);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("stream verification does not wait for a FIFO writer", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "pi-artifact-fifo-test-"));
  const fifo = join(root, "stdout");
  try {
    const created = childProcess.spawnSync("mkfifo", [fifo], { encoding: "utf8", timeout: 2000 });
    assert.equal(created.status, 0, created.stderr || created.error?.message);
    const moduleUrl = new URL("../../extensions/agent-tools/process-artifacts.ts", import.meta.url).href;
    const script = `
      import assert from "node:assert/strict";
      const { verifiedProcessStreamBytes } = await import(${JSON.stringify(moduleUrl)});
      assert.equal(await verifiedProcessStreamBytes(${JSON.stringify(fifo)}), undefined);
    `;
    const result = childProcess.spawnSync(process.execPath,
      ["--experimental-strip-types", "--input-type=module", "--eval", script],
      { encoding: "utf8", timeout: 2000 });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    assert.equal(result.error, undefined);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
