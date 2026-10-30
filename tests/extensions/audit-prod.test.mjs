import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  evaluateAudit,
  formatAuditSummary,
  main,
  runNpmAudit,
} from "../../scripts/audit-prod.mjs";

const auditText = await readFile(
  new URL("./fixtures/audit-prod/clean.json", import.meta.url),
  "utf8",
);
const cleanAudit = JSON.parse(auditText);

function evaluate(audit = cleanAudit) {
  return evaluateAudit(structuredClone(audit));
}

function commandResult({ code = 0, signal = null, stdout = auditText, stderr = "", terminationReason } = {}) {
  return { code, signal, stdout, stderr, terminationReason };
}

async function runMain(result) {
  const logs = [];
  const errors = [];
  const status = await main({
    runAudit: async () => result,
    logger: {
      log: (message) => logs.push(message),
      error: (message) => errors.push(message),
    },
  });
  return { status, logs, errors };
}

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.kills = [];
  }

  kill(signal) {
    this.kills.push(signal);
    return true;
  }

  close(code = 0, signal = null) {
    this.emit("close", code, signal);
  }
}

function createFakeTimers() {
  const timers = [];
  return {
    setTimer(callback, delay) {
      const timer = { callback, delay, cleared: false, fired: false };
      timers.push(timer);
      return timer;
    },
    clearTimer(timer) {
      timer.cleared = true;
    },
    fire(delay) {
      const timer = timers.find((item) => item.delay === delay && !item.cleared && !item.fired);
      assert.ok(timer, `missing timer with delay ${delay}`);
      timer.fired = true;
      timer.callback();
    },
    timers,
  };
}

function startFakeAudit({ maxOutputBytes = Buffer.byteLength(auditText) + 1 } = {}) {
  const child = new FakeChild();
  const timers = createFakeTimers();
  const calls = [];
  const promise = runNpmAudit({
    spawnProcess(command, args, options) {
      calls.push({ command, args, options });
      return child;
    },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    policy: { maxOutputBytes, timeoutMs: 10, killGraceMs: 5 },
  });
  return { child, timers, calls, promise };
}

function assertCleanedUp(run) {
  assert.equal(run.child.listenerCount("error"), 0);
  assert.equal(run.child.listenerCount("close"), 0);
  assert.equal(run.child.stdout.listenerCount("data"), 0);
  assert.equal(run.child.stderr.listenerCount("data"), 0);
  assert.ok(run.timers.timers.every((timer) => timer.cleared));
}

test("production audit accepts a clean report without fixed dependency counts", () => {
  const result = evaluate();
  assert.deepEqual(result, { ok: true, failures: [] });
  assert.equal(formatAuditSummary(result), "audit:prod passed: zero production vulnerabilities");

  const audit = structuredClone(cleanAudit);
  audit.metadata.dependencies = { prod: 10, dev: 100, optional: 4, peer: 2, peerOptional: 1, total: 110 };
  assert.deepEqual(evaluate(audit), { ok: true, failures: [] });
});

test("production audit rejects every vulnerability severity and fix state", () => {
  for (const severity of ["info", "low", "moderate", "high", "critical"]) {
    for (const fixAvailable of [false, true, { name: "example", version: "2.0.0", isSemVerMajor: true }]) {
      const audit = structuredClone(cleanAudit);
      audit.vulnerabilities.example = {
        name: "example", severity, isDirect: true, via: [], effects: [], range: "*",
        nodes: ["node_modules/example"], fixAvailable,
      };
      audit.metadata.vulnerabilities[severity] = 1;
      audit.metadata.vulnerabilities.total = 1;
      assert.deepEqual(evaluate(audit), {
        ok: false,
        failures: ["production vulnerability findings are present"],
      });
    }
  }
});

test("production audit rejects findings with malformed or unknown content", () => {
  for (const finding of [null, false, "finding", [], {}, { severity: "unknown" }]) {
    const audit = structuredClone(cleanAudit);
    audit.vulnerabilities.example = finding;
    audit.metadata.vulnerabilities.total = 1;
    const result = evaluate(audit);
    assert.equal(result.ok, false);
    assert.ok(result.failures.includes("production vulnerability findings are present"));
  }
});

test("production audit rejects malformed reports", () => {
  for (const audit of [
    null, [], "report", {},
    { auditReportVersion: 2, vulnerabilities: {} },
    { ...cleanAudit, auditReportVersion: 1 },
    { ...cleanAudit, auditReportVersion: "2" },
    { ...cleanAudit, vulnerabilities: null },
    { ...cleanAudit, vulnerabilities: [] },
    { ...cleanAudit, vulnerabilities: "none" },
    { ...cleanAudit, error: { message: "audit failed" } },
  ]) {
    assert.deepEqual(evaluate(audit), { ok: false, failures: ["npm audit output is malformed"] });
  }
  for (const metadata of [null, [], {}, { ...cleanAudit.metadata, extra: 0 }]) {
    assert.deepEqual(evaluate({ ...cleanAudit, metadata }), {
      ok: false, failures: ["npm audit metadata is malformed"],
    });
  }
});

test("production audit rejects malformed metadata counts and fields", () => {
  for (const section of ["vulnerabilities", "dependencies"]) {
    for (const key of Object.keys(cleanAudit.metadata[section])) {
      for (const value of [-1, 0.5, "0", null, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN]) {
        const audit = structuredClone(cleanAudit);
        audit.metadata[section][key] = value;
        const result = evaluate(audit);
        assert.equal(result.ok, false, `${section}.${key}=${value}`);
        const label = section === "vulnerabilities" ? "vulnerability" : "dependency";
        assert.ok(result.failures.includes(`npm audit ${label} metadata is malformed`));
      }
      const audit = structuredClone(cleanAudit);
      delete audit.metadata[section][key];
      assert.equal(evaluate(audit).ok, false);
    }
    for (const value of [null, [], { ...cleanAudit.metadata[section], extra: 0 }]) {
      const audit = structuredClone(cleanAudit);
      audit.metadata[section] = value;
      assert.equal(evaluate(audit).ok, false);
    }
  }
});

test("production audit requires clean report vulnerability counts to match findings", () => {
  for (const key of Object.keys(cleanAudit.metadata.vulnerabilities)) {
    const audit = structuredClone(cleanAudit);
    audit.metadata.vulnerabilities[key] = 1;
    const result = evaluate(audit);
    assert.equal(result.ok, false);
    assert.ok(result.failures.includes(`npm audit vulnerability metadata ${key} does not match findings`));
  }
});

test("production audit rejects inconsistent metadata for reported findings", () => {
  const audit = structuredClone(cleanAudit);
  audit.vulnerabilities.example = { severity: "high" };
  audit.metadata.vulnerabilities.low = 1;
  const result = evaluate(audit);
  for (const key of ["low", "high", "total"]) {
    assert.ok(result.failures.includes(`npm audit vulnerability metadata ${key} does not match findings`));
  }
});

test("production audit limits its failure summary", () => {
  assert.equal(formatAuditSummary({ ok: false, failures: ["one", "two", "three", "four", "five"] }),
    "audit:prod failed: one; two; three; four; 1 more");
});

test("runNpmAudit handles normal completion and cleans listeners", async () => {
  const run = startFakeAudit();
  assert.deepEqual(run.calls, [{
    command: "npm",
    args: ["audit", "--omit=dev", "--json"],
    options: { cwd: process.cwd(), shell: false, stdio: ["ignore", "pipe", "pipe"] },
  }]);

  run.child.stdout.emit("data", auditText);
  run.child.stderr.emit("data", Buffer.from("!"));
  run.child.close();
  const result = await run.promise;

  assert.equal(result.code, 0);
  assert.equal(result.stdout, auditText);
  assert.equal(result.stderr, "!");
  assert.equal(result.terminationReason, undefined);
  assertCleanedUp(run);
});

test("runNpmAudit fails for synchronous and asynchronous spawn errors", async () => {
  await assert.rejects(
    runNpmAudit({
      spawnProcess() {
        throw new Error("sync failure");
      },
    }),
    /sync failure/,
  );

  const run = startFakeAudit();
  run.child.emit("error", new Error("async failure"));
  await assert.rejects(run.promise, /async failure/);
  assertCleanedUp(run);

  await assert.rejects(
    runNpmAudit({ spawnProcess: () => ({}) }),
    /invalid child process/,
  );
});

test("runNpmAudit terminates oversized combined output and waits for close", async () => {
  const run = startFakeAudit({ maxOutputBytes: 4 });
  let settled = false;
  void run.promise.then(() => { settled = true; });
  run.child.stdout.emit("data", "12");
  run.child.stderr.emit("data", "345");
  assert.deepEqual(run.child.kills, ["SIGTERM"]);
  run.child.stdout.emit("data", "ignored");
  run.timers.fire(10);
  assert.deepEqual(run.child.kills, ["SIGTERM"]);
  run.timers.fire(5);
  assert.deepEqual(run.child.kills, ["SIGTERM", "SIGKILL"]);
  await Promise.resolve();
  assert.equal(settled, false);
  run.child.close(null, "SIGKILL");

  const result = await run.promise;
  assert.equal(result.terminationReason, "output-overflow");
  assert.equal(result.stdout, "12");
  assert.equal(result.stderr, "");
  assertCleanedUp(run);
});

test("runNpmAudit terminates a timed out command and waits for close", async () => {
  const run = startFakeAudit();
  let settled = false;
  void run.promise.then(() => { settled = true; });
  run.timers.fire(10);
  assert.deepEqual(run.child.kills, ["SIGTERM"]);
  run.timers.fire(5);
  assert.deepEqual(run.child.kills, ["SIGTERM", "SIGKILL"]);
  await Promise.resolve();
  assert.equal(settled, false);
  run.child.close(null, "SIGKILL");

  const result = await run.promise;
  assert.equal(result.terminationReason, "timeout");
  assertCleanedUp(run);
});

test("runNpmAudit clears escalation when termination closes the process", async () => {
  const run = startFakeAudit();
  run.timers.fire(10);
  run.child.close(null, "SIGTERM");
  assert.equal((await run.promise).terminationReason, "timeout");
  assert.deepEqual(run.child.kills, ["SIGTERM"]);
  assertCleanedUp(run);
});

test("runNpmAudit cleans up when kill closes synchronously or throws", async () => {
  for (const synchronousClose of [true, false]) {
    const run = startFakeAudit();
    run.child.kill = (signal) => {
      run.child.kills.push(signal);
      if (synchronousClose) run.child.close(null, signal);
      else throw new Error("kill failed");
    };
    run.timers.fire(10);
    if (!synchronousClose) {
      run.timers.fire(5);
      run.child.close(null, "SIGKILL");
    }
    assert.equal((await run.promise).terminationReason, "timeout");
    assertCleanedUp(run);
  }
});

test("main accepts only a clean report with npm exit 0", async () => {
  assert.deepEqual(await runMain(commandResult()), {
    status: 0,
    logs: ["audit:prod passed: zero production vulnerabilities"],
    errors: [],
  });
});

test("main fails when its audit command rejects", async () => {
  const errors = [];
  const status = await main({
    runAudit: async () => { throw new Error("audit command failure"); },
    logger: { log() {}, error: (message) => errors.push(message) },
  });
  assert.equal(status, 1);
  assert.deepEqual(errors, ["audit:prod failed: audit command failure"]);
});

test("main rejects invalid npm exits even with a clean report", async () => {
  for (const code of [1, 2, -1, null, undefined, "0", false, NaN]) {
    const result = await runMain({ ...commandResult(), code });
    assert.equal(result.status, 1, `exit ${code}`);
    assert.equal(result.logs.length, 0);
    assert.match(result.errors[0], /npm audit exited/);
  }
});

test("main fails for command errors, signals, malformed stdout, timeout, and overflow", async () => {
  for (const [result, message] of [
    [undefined, /invalid process result/],
    [[], /invalid process result/],
    [commandResult({ code: 2, stderr: "network error" }), /exited 2: network error/],
    [commandResult({ signal: "SIGTERM" }), /signal SIGTERM/],
    [commandResult({ stdout: "not json" }), /malformed/],
    [commandResult({ stdout: "null" }), /malformed/],
    [commandResult({ stdout: JSON.stringify({ ...cleanAudit, metadata: {} }) }), /metadata is malformed/],
    [commandResult({ terminationReason: "timeout" }), /timed out/],
    [commandResult({ terminationReason: "output-overflow" }), /configured limit/],
    [commandResult({ terminationReason: "other" }), /was terminated/],
  ]) {
    const actual = await runMain(result);
    assert.equal(actual.status, 1);
    assert.equal(actual.logs.length, 0);
    assert.equal(actual.errors.length, 1);
    assert.match(actual.errors[0], message);
  }
});

test("main rejects findings and inconsistent metadata even with npm exit 0", async () => {
  for (const mutate of [
    (audit) => { audit.vulnerabilities.example = { severity: "low" }; audit.metadata.vulnerabilities.low = 1; audit.metadata.vulnerabilities.total = 1; },
    (audit) => { audit.metadata.vulnerabilities.total = 1; },
  ]) {
    const audit = structuredClone(cleanAudit);
    mutate(audit);
    const result = await runMain(commandResult({ stdout: JSON.stringify(audit) }));
    assert.equal(result.status, 1);
    assert.equal(result.logs.length, 0);
    assert.equal(result.errors.length, 1);
  }
});
