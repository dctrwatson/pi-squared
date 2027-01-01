import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { join } from "node:path";
import { context, factories, testDirectSignalFailure, withObservedProcess, withProcess } from "./agent-tools-process-evidence-test-support.mjs";

const cancellationSource = 'process.stdout.write("BEFORE_CANCEL\\n"); setInterval(() => {}, 1000);';

for (const name of Object.keys(factories)) {
  test(`${name} returns plain cancellation before spawn and allocates no artifact`, async () => {
    await withProcess(name, 'process.stdout.write("NOT_RUN");', async ({ cwd, tool, input, artifact }) => {
      const abort = new AbortController();
      abort.abort();
      const result = await tool.execute("before-spawn", input, abort.signal, undefined, context(cwd));
      assert.equal(result.isError, true);
      assert.equal(result.details.error.code, "CANCELLED");
      assert.equal(result.details.process, undefined);
      assert.equal(artifact(), undefined);
    });
  });

  test(`${name} retains output after cancellation and publishes only live stream paths`, async () => {
    await withProcess(name, cancellationSource, async ({ cwd, tool, input }) => {
      const abort = new AbortController();
      const updates = [];
      const result = await tool.execute("cancel", input, abort.signal, (update) => {
        updates.push(update);
        if (update.content[0].text.includes("BEFORE_CANCEL")) abort.abort();
      }, context(cwd));
      assert.equal(result.isError, true);
      assert.equal(result.details.error.code, "CANCELLED");
      assert.equal(result.details.process.stop_reason, "cancelled");
      assert.equal(result.details.process.cleanup, "complete");
      assert.equal(result.details.process.stdout.capture, "incomplete");
      assert.equal(await fs.readFile(result.details.process.stdout.artifact, "utf8"), "BEFORE_CANCEL\n");
      assert.match(result.content[0].text, /BEFORE_CANCEL/);
      assert.ok(updates.length > 0);
      for (const update of updates) {
        assert.equal(update.details.artifact, undefined);
        assert.equal(update.details.cleanup, "pending");
        assert.equal(update.details.exit_code, null);
        assert.equal(typeof update.details.stdout.artifact, "string");
        await fs.stat(update.details.stdout.artifact);
      }
    });
  });

  test(`${name} does not claim complete cleanup after a process-group signal failure`, async (t) => {
    await withObservedProcess(t, name, async ({ cwd, tool, input, group, kill }) => {
      t.mock.method(process, "kill", (pid, signal) => {
        if (pid === -group() && (signal === "SIGTERM" || signal === "SIGKILL")) {
          throw Object.assign(new Error("injected group signal failure"), { code: "EPERM" });
        }
        return kill(pid, signal);
      });
      const abort = new AbortController();
      const result = await tool.execute("control", input, abort.signal, (update) => {
        if (update.content[0].text.includes("BEFORE_CANCEL")) abort.abort();
      }, context(cwd));
      assert.equal(result.isError, true);
      assert.equal(result.details.error.code, "PROCESS_CONTROL_FAILED");
      assert.equal(result.details.process.stop_reason, "cancelled");
      assert.equal(result.details.process.cleanup, "failed");
      assert.equal(result.details.process.exit_code, null);
      assert.equal(result.details.process.artifact, undefined);
      assert.ok(result.details.error.message.includes("CANCELLED"));
      assert.ok(result.details.error.message.includes("injected group signal failure"));
      assert.equal(await fs.readFile(result.details.process.stdout.artifact, "utf8"), "BEFORE_CANCEL\n");
      assert.doesNotThrow(() => kill(-group(), 0));
    }, { source: cancellationSource });
  });

  test(`${name} keeps the progress cause when group cleanup fails`, async (t) => {
    await withObservedProcess(t, name, async ({ cwd, tool, input, group, kill }) => {
      t.mock.method(process, "kill", (pid, signal) => {
        if (pid === -group() && (signal === "SIGTERM" || signal === "SIGKILL")) {
          throw Object.assign(new Error("injected observer cleanup failure"), { code: "EPERM" });
        }
        return kill(pid, signal);
      });
      const result = await tool.execute("observer-control", input, undefined, (update) => {
        if (update.content[0].text.includes("READY")) throw new Error("injected progress cause");
      }, context(cwd));
      assert.equal(result.isError, true);
      assert.equal(result.details.error.code, "PROCESS_CONTROL_FAILED");
      assert.equal(result.details.process.stop_reason, "capture_failed");
      assert.equal(result.details.process.cleanup, "failed");
      assert.equal(result.details.process.exit_code, null);
      assert.equal(result.details.process.artifact, undefined);
      assert.ok(result.details.error.message.includes("CAPTURE_FAILED"));
      assert.ok(result.details.error.message.includes("injected progress cause"));
      assert.equal(await fs.readFile(result.details.process.stdout.artifact, "utf8"), "READY\n");
      assert.doesNotThrow(() => kill(-group(), 0));
      assert.equal(await fs.readFile(join(cwd, "executions"), "utf8"), "once\n");
    });
  });

  test(`${name} terminates and reaps after an unexpected post-spawn setup error`, async (t) => {
    await withObservedProcess(t, name, async ({ cwd, tool, input, group }) => {
      const abort = new AbortController();
      t.mock.method(abort.signal, "addEventListener", () => {
        throw new Error("injected post-spawn setup error");
      });
      const result = await tool.execute("unexpected", input, abort.signal, undefined, context(cwd));
      assert.equal(result.isError, true);
      assert.equal(result.details.error.code, "CAPTURE_FAILED");
      assert.match(result.details.error.message, /injected post-spawn setup error/);
      assert.equal(result.details.process.stop_reason, "capture_failed");
      assert.equal(result.details.process.cleanup, "complete");
      assert.throws(() => process.kill(-group(), 0), { code: "ESRCH" });
    });
  });
}

testDirectSignalFailure("SIGKILL");
