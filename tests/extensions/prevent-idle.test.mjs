import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import preventIdle from "../../extensions/prevent-idle.ts";

test("prevent-idle uses one PID-bound assertion per active macOS session", async (t) => {
  const spawn = t.mock.method(childProcess, "spawn");
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });

  const handlers = new Map();
  preventIdle({ on: (event, handler) => handlers.set(event, handler) });
  const emit = (event, idle = false) => handlers.get(event)({}, { hasUI: false, isIdle: () => idle });
  t.after(() => emit("session_shutdown"));

  await emit("agent_start");
  if (process.platform !== "darwin") {
    assert.equal(spawn.mock.callCount(), 0);
    return;
  }

  await emit("agent_start");
  await emit("agent_settled", false);
  assert.equal(spawn.mock.callCount(), 1);
  const first = spawn.mock.calls[0].result;
  // -i permits display sleep. -w stops the helper if Pi exits without a shutdown event.
  assert.deepEqual(first.spawnargs, ["/usr/bin/caffeinate", "-i", "-w", String(process.pid)]);
  assert.equal(first.killed, false);
  await emit("agent_settled", true);
  assert.equal(first.killed, true);

  await emit("agent_start");
  assert.equal(spawn.mock.callCount(), 2);
  await emit("session_shutdown");
  assert.equal(spawn.mock.calls[1].result.killed, true);
});
