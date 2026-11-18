import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { SubagentRpcClient } from "../../extensions/subagents/rpc.ts";

const fixturePath = fileURLToPath(new URL("./fixtures/subagent-rpc-shutdown-child.mjs", import.meta.url));

async function createHarness(t, mode, onProcess) {
  const directory = await mkdtemp(join(tmpdir(), "pi-rpc-shutdown-"));
  let child;
  let nativeClose;
  let exit;
  const startupWaiting = Promise.withResolvers();
  const client = new SubagentRpcClient({
    cwd: directory,
    args: [],
    invocation: { command: process.execPath, args: [fixturePath, directory, mode] },
    onProcess(process) {
      child = process;
      nativeClose = once(process, "close");
      return onProcess?.(process);
    },
    onOutput(output) {
      if (output.type === "startup_waiting") startupWaiting.resolve();
    },
    onExit(details) { exit = details; },
  });
  t.after(async () => {
    t.mock.restoreAll();
    t.mock.timers.reset();
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await nativeClose;
    await rm(directory, { recursive: true, force: true });
  });
  return { client, directory, startupWaiting: startupWaiting.promise, get child() { return child; }, get exit() { return exit; } };
}

test("concurrent stops permit credential cleanup after one second and await native close", { timeout: 8_000 }, async (t) => {
  const harness = await createHarness(t, "cleanup");
  await harness.client.start();
  const started = performance.now();
  await Promise.all([harness.client.stop(), harness.client.stop(), harness.client.stop()]);
  assert.ok(performance.now() - started >= 1_300);
  assert.deepEqual(JSON.parse(readFileSync(join(harness.directory, "credentials.json"), "utf8")), { persisted: true });
  assert.equal(existsSync(join(harness.directory, "stdin-closed")), true);
  assert.deepEqual(harness.exit, { code: 0, signal: null, stderr: "", intentional: true });
  assert.throws(() => process.kill(harness.child.pid, 0), { code: "ESRCH" });
});

test("an unresponsive child receives SIGKILL after the bounded cleanup grace", { timeout: 8_000 }, async (t) => {
  const harness = await createHarness(t, "unresponsive");
  await harness.client.start();
  const kill = t.mock.method(harness.child, "kill");
  // Advance only host timers. The child and its native close event remain real.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let stopped = false;
  const stopping = harness.client.stop().then(() => { stopped = true; });
  t.mock.timers.tick(29_999);
  assert.deepEqual(kill.mock.calls.map((call) => call.arguments[0]), ["SIGTERM"]);
  assert.equal(stopped, false);
  assert.doesNotThrow(() => process.kill(harness.child.pid, 0));
  t.mock.timers.tick(1);
  assert.deepEqual(kill.mock.calls.map((call) => call.arguments[0]), ["SIGTERM", "SIGKILL"]);
  await stopping;
  assert.deepEqual(harness.exit, { code: null, signal: "SIGKILL", stderr: "", intentional: true });
  assert.throws(() => process.kill(harness.child.pid, 0), { code: "ESRCH" });
});

test("a signal without native close does not prove shutdown", { timeout: 8_000 }, async (t) => {
  const harness = await createHarness(t, "unresponsive");
  await harness.client.start();
  t.mock.method(harness.child, "kill", () => true);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stopping = assert.rejects(harness.client.stop(), /native close was not observed/);
  t.mock.timers.tick(35_000);
  await stopping;
  assert.equal(harness.exit, undefined);
  assert.doesNotThrow(() => process.kill(harness.child.pid, 0));
});

test("stop during startup rejects readiness and closes the child", { timeout: 8_000 }, async (t) => {
  const harness = await createHarness(t, "startup");
  const starting = assert.rejects(harness.client.start(), /process stopped/);
  await harness.startupWaiting;
  await Promise.all([harness.client.stop(), starting]);
  assert.equal(harness.exit.code, 0);
  assert.equal(harness.exit.intentional, true);
  assert.throws(() => process.kill(harness.child.pid, 0), { code: "ESRCH" });
});

test("observer failure closes the child before startup rejects", { timeout: 8_000 }, async (t) => {
  const failure = new Error("Observer rejected ownership");
  const harness = await createHarness(t, "cleanup", () => { throw failure; });
  await assert.rejects(harness.client.start(), (error) => error === failure);
  assert.equal(harness.exit.intentional, true);
  assert.throws(() => process.kill(harness.child.pid, 0), { code: "ESRCH" });
});
