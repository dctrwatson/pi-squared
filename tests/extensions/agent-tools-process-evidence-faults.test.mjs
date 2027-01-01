import test from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { WriteStream, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { context, factories, processArtifacts, withObservedProcess, withProcess } from "./agent-tools-process-evidence-test-support.mjs";

const { ARTIFACT_RETENTION_MS, removeExpiredArtifacts } = processArtifacts;

const writeFailureSource = `
const { existsSync, writeSync } = require("node:fs");
writeSync(1, "BEFORE_WRITE\\n");
const release = setInterval(() => {
  if (!existsSync("release")) return;
  clearInterval(release);
  writeSync(1, "X".repeat(20000));
}, 5);
`;

function mockOutputWriteFailure(t, cwd, fail) {
  const write = WriteStream.prototype.write;
  t.mock.method(WriteStream.prototype, "write", function (data, ...args) {
    if (!String(this.path).endsWith("/stdout")) return write.call(this, data, ...args);
    if (data.includes(88)) fail(this);
    const result = write.call(this, data, ...args);
    // Release the next write only after the first bytes reach the artifact stream.
    if (data.includes("\n")) writeFileSync(join(cwd, "release"), "");
    return result;
  });
}

for (const name of Object.keys(factories)) {
  test(`${name} reports saved-byte mismatch after a file-write failure`, async (t) => {
    await withProcess(name, writeFailureSource, async ({ cwd, tool, input }) => {
      mockOutputWriteFailure(t, cwd, () => { throw new Error("injected file-write failure"); });
      const result = await tool.execute("write", { ...input, timeout_seconds: 10 }, undefined, undefined, context(cwd));
      assert.equal(result.isError, true);
      assert.equal(result.details.error?.code, "ARTIFACT_FAILED");
      const process = result.details.process;
      assert.equal(process.stop_reason, "artifact_failed");
      assert.equal(process.cleanup, "complete");
      assert.equal(process.stdout.capture, "incomplete");
      assert.equal(process.stdout.saved_raw_bytes, 13);
      assert.ok(process.stdout.captured_raw_bytes > process.stdout.saved_raw_bytes);
      assert.equal(await fs.readFile(process.stdout.artifact, "utf8"), "BEFORE_WRITE\n");
      assert.match(result.content[0].text, /saved_raw_bytes=13/);
      assert.match(result.content[0].text, /BEFORE_WRITE/);
    });
  });

  test(`${name} omits an unreadable file path but keeps its memory preview`, async (t) => {
    await withProcess(name, writeFailureSource, async ({ cwd, tool, input }) => {
      mockOutputWriteFailure(t, cwd, (stream) => {
        stream.destroy();
        throw new Error("injected file loss");
      });
      const open = fs.open;
      t.mock.method(fs, "open", (path, ...args) => {
        if (String(path).endsWith("/stdout")) throw new Error("injected unreadable file");
        return open(path, ...args);
      });
      syncBuiltinESMExports();
      let result;
      try {
        result = await tool.execute("unreadable", { ...input, timeout_seconds: 10 }, undefined, undefined, context(cwd));
      } finally {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      }
      assert.equal(result.details.error.code, "ARTIFACT_FAILED");
      assert.equal(result.details.process.cleanup, "complete");
      assert.equal(result.details.process.stdout.artifact, undefined);
      assert.equal(result.details.process.stdout.saved_raw_bytes, undefined);
      assert.equal(result.details.process.stdout.capture, "incomplete");
      assert.equal(result.details.process.artifact, undefined);
      assert.match(result.content[0].text, /BEFORE_WRITE/);
    });
  });

  test(`${name} retains readable paths and complete capture after metadata failure`, async (t) => {
    await withProcess(name, 'process.stdout.write("M".repeat(20000));', async ({ cwd, tool, input, artifact }) => {
      const writeFile = fs.writeFile;
      t.mock.method(fs, "writeFile", (path, ...args) => {
        if (String(path).endsWith("/metadata.json")) throw new Error("injected metadata-write failure");
        return writeFile(path, ...args);
      });
      syncBuiltinESMExports();
      let result;
      try {
        result = await tool.execute("metadata", input, undefined, undefined, context(cwd));
      } finally {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      }
      assert.equal(result.isError, true);
      assert.equal(result.details.error.code, "ARTIFACT_FAILED");
      const process = result.details.process;
      assert.equal(process.cleanup, "complete");
      assert.equal(process.stdout.capture, "complete");
      assert.equal(process.artifact, undefined);
      assert.equal((await fs.stat(process.stdout.artifact)).size, 20000);
      const stat = fs.stat;
      const directory = artifact().directory;
      const oldMtime = Date.now() - ARTIFACT_RETENTION_MS - 1000;
      let oldStatReads = 0;
      t.mock.method(fs, "stat", async (path, ...args) => {
        const info = await stat(path, ...args);
        if (path === directory) {
          oldStatReads += 1;
          info.mtimeMs = oldMtime;
        }
        return info;
      });
      syncBuiltinESMExports();
      try {
        assert.equal((await fs.stat(directory)).mtimeMs, oldMtime);
        await removeExpiredArtifacts();
        assert.equal(oldStatReads, 1);
        await stat(process.stdout.artifact);
        assert.ok((await stat(directory)).mtimeMs > oldMtime);
      } finally {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      }
    });
  });

  test(`${name} retains capture evidence after a pipe failure`, async (t) => {
    const spawn = childProcess.spawn;
    t.mock.method(childProcess, "spawn", (...args) => {
      const child = spawn(...args);
      child.stdout.once("data", () => child.stdout.emit("error", new Error("injected capture failure")));
      return child;
    });
    syncBuiltinESMExports();
    try {
      await withProcess(name, 'process.stdout.write("BEFORE_CAPTURE\\n"); setInterval(() => {}, 1000);', async ({ cwd, tool, input }) => {
        const result = await tool.execute("capture", input, undefined, undefined, context(cwd));
        assert.equal(result.details.error.code, "CAPTURE_FAILED");
        assert.equal(result.details.process.stop_reason, "capture_failed");
        assert.equal(result.details.process.cleanup, "complete");
        assert.equal(result.details.process.stdout.capture, "incomplete");
        assert.match(result.content[0].text, /BEFORE_CAPTURE/);
        assert.equal(await fs.readFile(result.details.process.stdout.artifact, "utf8"), "BEFORE_CAPTURE\n");
      });
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });

  for (const mode of ["throw", "reject"]) {
    test(`${name} stops and retains evidence when its progress callback ${mode}s after READY`, async (t) => {
      await withObservedProcess(t, name, async ({ cwd, tool, input, group }) => {
        let failedUpdates = 0;
        const result = await tool.execute("observer", input, undefined, (update) => {
          if (!update.content[0].text.includes("READY")) return;
          assert.doesNotThrow(() => process.kill(-group(), 0));
          failedUpdates += 1;
          const error = new Error(`injected progress ${mode}`);
          if (mode === "reject") return Promise.reject(error);
          throw error;
        }, context(cwd));
        assert.equal(failedUpdates, 1);
        assert.equal(result.isError, true);
        assert.equal(result.details.error.code, "CAPTURE_FAILED");
        assert.ok(result.details.error.message.includes(`injected progress ${mode}`));
        assert.equal(result.details.process.stop_reason, "capture_failed");
        assert.equal(result.details.process.cleanup, "complete");
        assert.equal(result.details.process.stdout.capture, "incomplete");
        assert.equal(await fs.readFile(result.details.process.stdout.artifact, "utf8"), "READY\n");
        assert.match(result.content[0].text, /READY/);
        assert.throws(() => process.kill(-group(), 0), { code: "ESRCH" });
        assert.equal(await fs.readFile(join(cwd, "executions"), "utf8"), "once\n");
        assert.ok(Buffer.byteLength(result.content[0].text) <= 8192);
      });
    });
  }

  test(`${name} does not wait for a progress promise and contains its late rejection`, async (t) => {
    await withObservedProcess(t, name, async ({ cwd, tool, input, group }) => {
      const abort = new AbortController();
      let rejectObserver;
      const result = await tool.execute("pending-observer", input, abort.signal, (update) => {
        if (!update.content[0].text.includes("READY")) return;
        abort.abort();
        return new Promise((_resolve, reject) => { rejectObserver = reject; });
      }, context(cwd));
      assert.equal(result.isError, true);
      assert.equal(result.details.error.code, "CANCELLED");
      assert.equal(result.details.process.cleanup, "complete");
      assert.throws(() => process.kill(-group(), 0), { code: "ESRCH" });
      assert.equal(typeof rejectObserver, "function");
      rejectObserver(new Error("injected late observer rejection"));
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(result.details.error.code, "CANCELLED");
      assert.equal(await fs.readFile(result.details.process.stdout.artifact, "utf8"), "READY\n");
    });
  });
}
