import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const subagentsModule = await import("../../extensions/subagents/index.ts");
const { PersistentSubagentRegistry } = await import("../../extensions/subagents/registry.ts");

const CAPABILITIES = {
  extensionUi: false,
  steering: true,
  queuedFollowUp: true,
  modelControls: false,
  thinkingControls: false,
  sessionHistory: false,
  sessionFile: false,
  usage: false,
  toolOutput: false,
};

function fakeLifetimeBackendFactory(log, responseFor) {
  return (options) => {
    const runtime = options.cursor ? "cursor-cloud" : "pi";
    let runNumber = 0;
    const prompts = [];
    const completions = new Map();
    log.push(`${runtime}:create`);
    return {
      runtime,
      displayName: runtime === "pi" ? "Fake Pi" : "Fake Cursor",
      capabilities: CAPABILITIES,
      async start() {},
      async stop() { log.push(`${runtime}:stop`); },
      getDiagnostics() { return ""; },
      async prompt(prompt, signal) {
        const run = { id: `run-${runtime}-${++runNumber}`, runtime };
        prompts.push(prompt);
        const response = await responseFor(prompt, [...prompts], signal);
        const complete = (completed) => {
          const text = typeof completed === "string" ? completed : completed.text;
          const stopReason = typeof completed === "string" ? "stop" : completed.stopReason;
          if (options.cursor) {
            const stored = options.cursor.readStored?.() ?? options.cursor.stored;
            options.cursor.persist({
              ...stored,
              remoteCreated: true,
              currentRunId: run.id,
              remoteLifecycle: "idle",
              pendingOperations: [],
              pendingResult: { state: "available", runId: run.id },
            });
            completions.set(run.id, {
              text,
              responseProduced: Boolean(text.trim()),
              stopReason,
            });
            log.push(`${runtime}:pending`);
          }
          options.onEvent({
            type: "message_completed",
            run,
            message: { role: "assistant", text, thinking: "", stopReason },
          });
          log.push(`${runtime}:result`);
          options.onEvent({ type: "run_settled", run });
        };
        if (response?.deferred === true) {
          if (options.cursor) {
            const stored = options.cursor.readStored?.() ?? options.cursor.stored;
            options.cursor.persist({
              ...stored,
              remoteCreated: true,
              currentRunId: run.id,
              remoteLifecycle: "running",
              pendingOperations: [],
              pendingResult: { state: "pending", runId: run.id },
            });
          }
          options.onEvent({ type: "run_started", run });
          void Promise.resolve(response.completion).then(complete);
          return { run };
        }
        options.onEvent({ type: "run_started", run });
        complete(response);
        return { run };
      },
      async steer() {},
      async followUp(prompt) { return await this.prompt(prompt); },
      async abort() {},
      async getState() {
        const stored = options.cursor?.readStored?.() ?? options.cursor?.stored;
        const pending = stored?.pendingResult?.state === "available"
          ? { id: stored.pendingResult.runId, runtime: "cursor-cloud", parentOwned: true }
          : undefined;
        return {
          connection: { id: `${runtime}-fake`, runtime },
          ...(pending ? { pendingResult: pending } : {}),
          thinkingLevel: "off",
          isStreaming: false,
          isCompacting: false,
        };
      },
      async getRunCompletion(run) { return completions.get(run.id); },
      async markRunCompletionDelivered(run) {
        if (!options.cursor) return;
        const stored = options.cursor.readStored?.() ?? options.cursor.stored;
        if (stored.pendingResult?.runId !== run.id) return;
        log.push(`${runtime}:acknowledge`);
        options.cursor.persist({ ...stored, pendingResult: { state: "none" } });
      },
      async getHistory() { return []; },
      async getSessionStats() { return {}; },
      async getAvailableModels() { return []; },
      async setModel() { throw new Error("Unsupported"); },
      async cycleModel() { return null; },
      async setThinkingLevel() {},
      async cycleThinkingLevel() { return null; },
      respondToExtensionUI() {},
    };
  };
}

async function createTool(t, runtime, log, responseFor, stopOutcome = "stopped") {
  const root = await mkdtemp(join(tmpdir(), `pi-subagent-lifetime-${runtime}-`));
  const lifecycleStops = [];
  const stopOutcomes = Array.isArray(stopOutcome) ? [...stopOutcome] : [stopOutcome];
  const finalStopOutcome = stopOutcomes.at(-1) ?? "stopped";
  t.after(() => rm(root, { recursive: true, force: true }));
  const personaDirectory = join(root, "personas");
  await mkdir(personaDirectory);
  await writeFile(join(personaDirectory, "worker.md"), `---
name: worker
description: Execute a bounded task
---
Execute the assigned work.
`);
  const tools = new Map();
  const events = new Map();
  const branch = [];
  const pi = {
    getThinkingLevel() { return "off"; },
    appendEntry(customType, data) { branch.push({ type: "custom", customType, data }); },
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand() {},
    registerShortcut() {},
    on(name, listener) { events.set(name, listener); },
  };
  subagentsModule.default(pi, {
    personaDirectory,
    backendFactory: fakeLifetimeBackendFactory(log, responseFor),
    cursorLifecycle: {
      async reconcile(stored) { return { remoteLifecycle: stored.remoteLifecycle, currentRunId: stored.currentRunId }; },
      async stop(stored) {
        lifecycleStops.push(structuredClone(stored));
        log.push(`${runtime}:archive`);
        return { state: stopOutcomes.shift() ?? finalStopOutcome };
      },
    },
  });
  const context = {
    cwd: root,
    mode: "tui",
    hasUI: true,
    model: undefined,
    scopedModels: [],
    sessionManager: {
      getSessionId: () => `lifetime-${runtime}`,
      getSessionFile: () => join(root, "parent.jsonl"),
      getBranch: () => branch,
    },
    ui: {},
  };
  events.get("session_start")({}, context);
  return { tool: tools.get("subagent"), context, events, lifecycleStops };
}

function toolResultMessage(result) {
  return { role: "toolResult", toolName: "subagent", details: result.details };
}

async function messageEnd(events, result, context) {
  const handler = events.get("message_end");
  if (handler) await handler({ message: toolResultMessage(result) }, context);
}

async function endToolResult(events, result, context) {
  await events.get("turn_end")({
    message: { role: "assistant", content: [] },
    toolResults: [toolResultMessage(result)],
  }, context);
}

test("task and persistent subagents keep the same context across results and parent turns", async (t) => {
  for (const runtime of ["pi", "cursor-cloud"]) {
    for (const lifetime of ["task", "persistent"]) {
      await t.test(`${runtime} ${lifetime}`, async (t) => {
        const log = [];
        const { tool, context, events } = await createTool(t, runtime, log,
          (_prompt, history) => history.join(" -> "),
        );
        const created = await tool.execute("initial-findings", {
          action: "create",
          runtime,
          ...(runtime === "pi" ? { persona: "worker" } : {}),
          ...(lifetime === "persistent" ? { lifetime } : {}),
          name: "retained-context",
          purpose: "Retain discovery through integration and validation",
          prompt: "initial findings",
        }, undefined, undefined, context);
        const id = created.details.subagent.id;
        assert.equal(created.details.subagent.lifetime, lifetime);
        await endToolResult(events, created, context);

        const listed = await tool.execute("list-retained", { action: "list" }, undefined, undefined, context);
        assert.match(listed.content[0].text, /retained-context \[(?:pi|cursor-cloud), idle,/);
        let history = "initial findings";
        for (const prompt of ["integration question", "validation results"]) {
          const followUp = await tool.execute(prompt, {
            action: "prompt", id, prompt,
          }, undefined, undefined, context);
          history += ` -> ${prompt}`;
          assert.equal(followUp.details.subagent.id, id);
          assert.equal(followUp.details.subagent.status, "idle");
          assert.ok(followUp.content[0].text.includes(history), "follow-up retains earlier discovery");
          await endToolResult(events, followUp, context);
        }
        assert.equal(log.filter((entry) => entry === `${runtime}:create`).length, 1);
        assert.equal(log.includes(`${runtime}:stop`), false);
        assert.equal(log.includes(`${runtime}:archive`), false);

        const stopped = await tool.execute("explicit-stop", { action: "stop", id }, undefined, undefined, context);
        assert.equal(stopped.details.subagent.status, "stopped");
        const afterStop = await tool.execute("after-stop", {
          action: "prompt", id, prompt: "another question",
        }, undefined, undefined, context);
        assert.equal(afterStop.details.ok, false);
        assert.match(afterStop.details.error.message, /has been stopped/);
        await events.get("session_shutdown")({}, context);
      });
    }
  }
});

test("asynchronous subagent starts return while independent branches run and deliver one result without reruns", { timeout: 5_000 }, async (t) => {
  for (const runtime of ["pi", "cursor-cloud"]) {
    await t.test(runtime, { timeout: 2_000 }, async (t) => {
      const log = [];
      const gates = new Map();
      const { tool, context, events } = await createTool(t, runtime, log, (prompt) => {
        const name = prompt.includes("branch-a") ? "branch-a" : "branch-b";
        let resolve;
        const completion = new Promise((done) => { resolve = done; });
        gates.set(name, { completion, resolve });
        return { deferred: true, completion };
      });
      const parent = new AbortController();
      const started = await Promise.all(["branch-a", "branch-b"].map((name) => tool.execute(`start-${name}`, {
        action: "create",
        runtime,
        ...(runtime === "pi" ? { persona: "worker" } : {}),
        name,
        purpose: `Inspect ${name} independently`,
        prompt: name,
        wait_for_result: false,
      }, parent.signal, undefined, context)));

      assert.deepEqual(started.map((result) => result.details.ok), [true, true]);
      assert.deepEqual(started.map((result) => result.details.subagent.status), ["running", "running"]);
      parent.abort(new Error("parent turn ended after both runs started"));
      assert.equal(gates.size, 2, "both independent runs start before either deferred completion is released");
      assert.deepEqual(log.filter((entry) => entry === `${runtime}:result`), []);

      const branchA = started[0].details.subagent.id;
      const branchB = started[1].details.subagent.id;
      const branchAText = `Branch A complete ${"a".repeat(12_000)}`;
      gates.get("branch-a").resolve(branchAText);
      const returningA = tool.execute("return-branch-a", { action: "result", id: branchA }, undefined, undefined, context);
      const duplicateA = await tool.execute("duplicate-result", { action: "result", id: branchA }, undefined, undefined, context);
      assert.equal(duplicateA.details.ok, false, "the same completion cannot be delivered twice concurrently");
      assert.match(duplicateA.details.error.message, /already being delivered/);
      const returnedA = await returningA;
      assert.equal(returnedA.details.action, "result");
      assert.ok(returnedA.content[0].text.endsWith(branchAText));
      if (runtime === "cursor-cloud") await endToolResult(events, returnedA, context);
      const statusB = await tool.execute("status-branch-b", { action: "status", id: branchB }, undefined, undefined, context);
      assert.equal(statusB.details.subagent.status, "running", "one result returns while its sibling remains active");

      const branchBText = `Branch B complete ${"b".repeat(12_000)}`;
      gates.get("branch-b").resolve(branchBText);
      const returnedB = await tool.execute("return-branch-b", { action: "result", id: branchB }, undefined, undefined, context);
      assert.ok(returnedB.content[0].text.endsWith(branchBText));
      assert.ok(Buffer.byteLength(returnedA.content[0].text) <= subagentsModule.MAX_SUBAGENT_RESPONSE_BYTES);
      assert.ok(Buffer.byteLength(returnedB.content[0].text) <= subagentsModule.MAX_SUBAGENT_RESPONSE_BYTES);
      assert.ok(Buffer.byteLength(`${returnedA.content[0].text}${returnedB.content[0].text}`) > subagentsModule.MAX_SUBAGENT_RESPONSE_BYTES,
        "each result retains the normal separate delivery budget");
      if (runtime === "cursor-cloud") await endToolResult(events, returnedB, context);

      const followupParent = new AbortController();
      const followupStart = await tool.execute("followup-start", {
        action: "prompt", id: branchA, prompt: "follow-up branch-a", wait_for_result: false,
      }, followupParent.signal, undefined, context);
      assert.equal(followupStart.details.ok, true);
      assert.equal(followupStart.details.subagent.status, "running");
      followupParent.abort(new Error("parent turn ended after follow-up started"));
      gates.get("branch-a").resolve("Follow-up complete");
      const followupResult = await tool.execute("followup-result", { action: "result", id: branchA }, undefined, undefined, context);
      assert.match(followupResult.content[0].text, /Follow-up complete/);
      if (runtime === "cursor-cloud") await endToolResult(events, followupResult, context);
      assert.equal(log.filter((entry) => entry === `${runtime}:result`).length, 3);

      const repeated = await tool.execute("do-not-rerun", { action: "result", id: branchA }, undefined, undefined, context);
      assert.equal(repeated.details.ok, false);
      assert.equal(repeated.details.error.code, "INVALID_INPUT");
      assert.match(repeated.details.error.message, /does not rerun prompts/);
      assert.equal(log.filter((entry) => entry === `${runtime}:create`).length, 2);
      await events.get("session_shutdown")({}, context);
    });
  }
});

test("new prompts cannot bypass an undelivered asynchronous result", { timeout: 5_000 }, async (t) => {
  for (const runtime of ["pi", "cursor-cloud"]) {
    for (const lifetime of ["task", "one-shot"]) {
      for (const phase of ["running", "settled"]) {
        await t.test(`${runtime} ${lifetime} ${phase}`, { timeout: 2_000 }, async (t) => {
          const log = [];
          const prompts = [];
          let resolve;
          const completion = new Promise((done) => { resolve = done; });
          const { tool, context, events } = await createTool(t, runtime, log, (prompt) => {
            prompts.push(prompt);
            return prompts.length === 1 ? { deferred: true, completion } : "Follow-up completed.";
          });
          const started = await tool.execute("start-original", {
            action: "create", runtime, lifetime,
            ...(runtime === "pi" ? { persona: "worker" } : {}),
            name: "pending-original", purpose: "Keep the original result until delivery",
            prompt: "original request", wait_for_result: false,
          }, new AbortController().signal, undefined, context);
          const id = started.details.subagent.id;
          if (phase === "settled") {
            resolve("Original result.");
            await new Promise(setImmediate);
          }
          const attempted = tool.execute("premature-follow-up", {
            action: "prompt", id: "pending-original", prompt: "new request",
          }, new AbortController().signal, undefined, context);
          if (phase === "running") setImmediate(() => resolve("Original result."));
          const rejected = await attempted;
          assert.equal(rejected.details.ok, false, "a new prompt must not consume or overtake the pending result");
          assert.match(rejected.content[0].text, /action "result"/);
          assert.deepEqual(prompts, ["original request"]);
          assert.equal(log.includes(`${runtime}:stop`), false, "a rejected prompt does not stop the original run");
          assert.equal(log.includes(`${runtime}:archive`), false);

          const delivered = await tool.execute("deliver-original", { action: "result", id }, undefined, undefined, context);
          assert.equal(delivered.details.ok, true);
          assert.match(delivered.content[0].text, /Original result\./);
          if (runtime === "cursor-cloud") await endToolResult(events, delivered, context);
          if (lifetime === "task") {
            const followup = await tool.execute("follow-up-after-delivery", {
              action: "prompt", id, prompt: "new request",
            }, new AbortController().signal, undefined, context);
            assert.equal(followup.details.ok, true);
            assert.match(followup.content[0].text, /Follow-up completed\./);
            assert.deepEqual(prompts, ["original request", "new request"]);
            if (runtime === "cursor-cloud") await endToolResult(events, followup, context);
          }
          await events.get("session_shutdown")({}, context);
        });
      }
    }
  }
});

test("cancelled asynchronous starts do not dispatch and can retry the retained task", { timeout: 5_000 }, async (t) => {
  for (const runtime of ["pi", "cursor-cloud"]) {
    await t.test(runtime, { timeout: 2_000 }, async (t) => {
      const log = [];
      const { tool, context, events } = await createTool(t, runtime, log, () => "Retried task completed.");
      const parent = new AbortController();
      parent.abort(new Error("parent cancelled before dispatch"));
      const cancelled = await tool.execute("cancel-start", {
        action: "create",
        runtime,
        ...(runtime === "pi" ? { persona: "worker" } : {}),
        name: `${runtime}-cancelled-start`,
        purpose: `Retry the cancelled ${runtime} task`,
        prompt: "run the task",
        wait_for_result: false,
      }, parent.signal, undefined, context);
      assert.equal(cancelled.details.error.code, "CANCELLED");
      assert.equal(cancelled.details.subagent.status, "dormant");
      assert.deepEqual(log, [], "a cancelled start does not construct a backend or dispatch a prompt");

      const id = cancelled.details.subagent.id;
      const retried = await tool.execute("retry-start", {
        action: "prompt", id, prompt: "run the task", wait_for_result: false,
      }, new AbortController().signal, undefined, context);
      assert.equal(retried.details.ok, true);
      const delivered = await tool.execute("retry-result", { action: "result", id }, undefined, undefined, context);
      assert.match(delivered.content[0].text, /Retried task completed\./);
      assert.equal(log.filter((entry) => entry === `${runtime}:result`).length, 1);
      if (runtime === "cursor-cloud") await endToolResult(events, delivered, context);
      await events.get("session_shutdown")({}, context);
    });
  }
});

test("cancellation during background dispatch clears the failed start for retry", { timeout: 5_000 }, async (t) => {
  for (const runtime of ["pi", "cursor-cloud"]) {
    await t.test(runtime, { timeout: 2_000 }, async (t) => {
      let enteredDispatch;
      let rejectDispatch;
      const dispatch = new Promise((resolve) => { enteredDispatch = resolve; });
      const { tool, context, events } = await createTool(t, runtime, [], (_prompt, history, signal) => {
        if (history.length > 1) return "Retried after cancelled dispatch.";
        enteredDispatch();
        return new Promise((_resolve, reject) => {
          rejectDispatch = reject;
          const abort = () => reject(signal.reason);
          if (signal.aborted) abort();
          else signal.addEventListener("abort", abort, { once: true });
        });
      });
      t.after(async () => {
        rejectDispatch?.(new Error("Release pending dispatch during test cleanup"));
        await events.get("session_shutdown")({}, context);
      });
      const parent = new AbortController();
      const starting = tool.execute("cancel-dispatch", {
        action: "create", runtime,
        ...(runtime === "pi" ? { persona: "worker" } : {}),
        name: "cancelled-dispatch", purpose: "Retry after cancellation during dispatch",
        prompt: "cancel this request", wait_for_result: false,
      }, parent.signal, undefined, context);
      await dispatch;
      parent.abort(new Error("cancel while dispatch is pending"));
      const cancelled = await starting;
      assert.equal(cancelled.details.error.code, "CANCELLED");
      const id = cancelled.details.subagent.id;
      const retried = await tool.execute("retry-dispatch", {
        action: "prompt", id, prompt: "retry the request", wait_for_result: false,
      }, new AbortController().signal, undefined, context);
      assert.equal(retried.details.ok, true, "a failed start leaves no pending result handle");
      const result = await tool.execute("dispatch-result", { action: "result", id }, undefined, undefined, context);
      assert.match(result.content[0].text, /Retried after cancelled dispatch\./);
      if (runtime === "cursor-cloud") await endToolResult(events, result, context);
    });
  }
});

test("cancelled asynchronous result waits preserve active work and allow one later delivery", { timeout: 5_000 }, async (t) => {
  for (const runtime of ["pi", "cursor-cloud"]) {
    await t.test(runtime, { timeout: 2_000 }, async (t) => {
      const log = [];
      let resolve;
      const completion = new Promise((done) => { resolve = done; });
      const { tool, context, events } = await createTool(t, runtime, log, () => ({ deferred: true, completion }));
      t.after(async () => {
        resolve("Release pending result during test cleanup.");
        await events.get("session_shutdown")({}, context);
      });
      const started = await tool.execute("start-one-shot", {
        action: "create",
        runtime,
        ...(runtime === "pi" ? { persona: "worker" } : {}),
        name: `${runtime}-pending-result`,
        purpose: `Deliver the ${runtime} result once`,
        lifetime: "one-shot",
        prompt: "finish the bounded task",
        wait_for_result: false,
      }, undefined, undefined, context);
      const id = started.details.subagent.id;
      assert.equal(started.details.subagent.status, "running");

      const abort = new AbortController();
      const waiting = tool.execute("cancel-result-wait", { action: "result", id }, abort.signal, undefined, context);
      abort.abort(new Error("parent stopped waiting"));
      const cancelled = await waiting;
      assert.equal(cancelled.details.error.code, "CANCELLED");
      assert.match(cancelled.content[0].text, /result delivery remain pending/);
      assert.match(cancelled.content[0].text, new RegExp(`Check status for ${id}, then call action \\"result\\" with that ID`));
      assert.match(cancelled.content[0].text, /Do not reprompt or retry live reads/);

      const status = await tool.execute("check-pending-result", { action: "status", id }, undefined, undefined, context);
      assert.equal(status.details.subagent.status, "running");
      assert.equal(status.details.subagent.lifetime, "one-shot", "cancelling delivery preserves the submitted one-shot run");
      if (runtime === "cursor-cloud") {
        assert.equal(status.details.runtime.remote.pendingResult, "pending");
        assert.equal(log.includes("cursor-cloud:archive"), false, "cancelled delivery does not archive an active Cursor one-shot");
      } else {
        assert.equal(cancelled.details.runtime.kind, "pi");
        assert.equal(cancelled.details.subagent.id, id);
        assert.equal(log.includes("pi:stop"), false, "cancelled delivery does not stop the Pi run");
      }
      assert.equal(log.filter((entry) => entry === `${runtime}:result`).length, 0);

      resolve("The background task completed once.");
      const delivered = await tool.execute("deliver-result", { action: "result", id }, undefined, undefined, context);
      assert.equal(delivered.details.action, "result");
      assert.match(delivered.content[0].text, /The background task completed once\./);
      if (runtime === "cursor-cloud") await endToolResult(events, delivered, context);
      const repeated = await tool.execute("no-second-delivery", { action: "result", id }, undefined, undefined, context);
      assert.equal(repeated.details.ok, false);
      assert.match(repeated.details.error.message, /does not rerun prompts/);
      assert.equal(log.filter((entry) => entry === `${runtime}:result`).length, 1);
      if (runtime === "cursor-cloud") assert.equal(log.filter((entry) => entry === "cursor-cloud:archive").length, 1);
      await events.get("session_shutdown")({}, context);
    });
  }
});

test("background failures are delivered once and remove their pending handles", { timeout: 5_000 }, async (t) => {
  for (const runtime of ["pi", "cursor-cloud"]) {
    for (const lifetime of ["task", "one-shot"]) {
      await t.test(`${runtime} ${lifetime}`, { timeout: 2_000 }, async (t) => {
        const log = [];
        let resolve;
        const completion = new Promise((done) => { resolve = done; });
        const { tool, context, events } = await createTool(t, runtime, log, () => ({ deferred: true, completion }));
        t.after(() => events.get("session_shutdown")({}, context));
        const started = await tool.execute("start-failure", {
          action: "create", runtime, lifetime,
          ...(runtime === "pi" ? { persona: "worker" } : {}),
          name: "background-failure", purpose: "Return a failed background result once",
          prompt: "fail the request", wait_for_result: false,
        }, new AbortController().signal, undefined, context);
        const id = started.details.subagent.id;
        resolve({ text: "", stopReason: "error" });
        const failed = await tool.execute("failed-result", { action: "result", id }, undefined, undefined, context);
        assert.equal(failed.details.error.code, "SUBAGENT_FAILED");
        if (runtime === "cursor-cloud") await endToolResult(events, failed, context);
        assert.equal(log.includes(`${runtime}:stop`), lifetime === "one-shot");
        const repeated = await tool.execute("no-failure-replay", { action: "result", id }, undefined, undefined, context);
        assert.equal(repeated.details.error.code, "INVALID_INPUT");
        assert.match(repeated.content[0].text, /No pending asynchronous result/);
      });
    }
  }
});

test("session-tree restore clears Pi background handles and retains promptable records", { timeout: 5_000 }, async (t) => {
  for (const lifetime of ["task", "one-shot"]) {
    await t.test(lifetime, { timeout: 2_000 }, async (t) => {
      let resolve;
      const completion = new Promise((done) => { resolve = done; });
      const { tool, context, events } = await createTool(t, "pi", [], (prompt) =>
        prompt === "restored request" ? "Restored request completed." : { deferred: true, completion });
      t.after(() => events.get("session_shutdown")({}, context));
      const started = await tool.execute("start-before-restore", {
        action: "create", persona: "worker", lifetime,
        name: "restore-pending", purpose: "Retain the task across session-tree restore",
        prompt: "original request", wait_for_result: false,
      }, new AbortController().signal, undefined, context);
      const id = started.details.subagent.id;
      await events.get("session_tree")({}, context);
      resolve("Discard this late result.");
      const lostHandle = await tool.execute("old-handle", { action: "result", id }, undefined, undefined, context);
      assert.equal(lostHandle.details.error.code, "INVALID_INPUT");
      assert.match(lostHandle.content[0].text, /No pending asynchronous result/);
      const restored = await tool.execute("restored-status", { action: "status", id }, undefined, undefined, context);
      assert.equal(restored.details.subagent.status, "dormant");
      const continued = await tool.execute("continue-restored", {
        action: "prompt", id, prompt: "restored request", wait_for_result: false,
      }, new AbortController().signal, undefined, context);
      assert.equal(continued.details.ok, true);
      const delivered = await tool.execute("restored-result", { action: "result", id }, undefined, undefined, context);
      assert.equal(delivered.details.ok, true);
      assert.match(delivered.content[0].text, /Restored request completed\./);
      assert.doesNotMatch(delivered.content[0].text, /Discard this late result/);
    });
  }
});

test("shared lifetime contract keeps Pi and Cursor results, promotions, and follow-ups aligned", async (t) => {
  for (const runtime of ["pi", "cursor-cloud"]) {
    const log = [];
    const persona = runtime === "pi" ? { persona: "worker" } : {};
    const { tool, context, events } = await createTool(t, runtime, log, (prompt) =>
      prompt.includes("BLOCK")
        ? "BLOCKED: Missing test evidence\nNEEDS: Targeted test output"
        : prompt.includes("OUTLINE")
          ? "DETAILS_AVAILABLE: 1. Evidence\n2. Validation\n\nOverview remains decision-complete."
          : prompt.includes("LONG")
            ? "result\n".repeat(8_000)
            : `Complete ${prompt}`,
    );

    const oneShot = await tool.execute(`${runtime}-one-shot`, {
      action: "create",
      runtime,
      ...persona,
      name: `${runtime}-one-shot`,
      purpose: "Return one complete result",
      lifetime: "one-shot",
      prompt: "one result",
    }, undefined, undefined, context);
    assert.match(oneShot.content[0].text, /^Completed one-shot /, runtime);
    if (runtime === "cursor-cloud") {
      assert.equal(oneShot.details.subagent.status, "idle", runtime);
      assert.match(oneShot.content[0].text, /cleanup starts after this result is recorded/i);
      assert.equal(oneShot.details.cursorDeliveryReceipt.runId, "run-cursor-cloud-1");
      assert.equal(log.includes("cursor-cloud:acknowledge"), false, "execute returns before Cursor acknowledgement");
      assert.equal(events.has("message_end"), false, "receipt handling does not run in the pre-persistence message_end event");
      await messageEnd(events, oneShot, context);
      assert.equal(log.includes("cursor-cloud:acknowledge"), false, "the durable result survives message_end before persistence");
      const beforeTurnEnd = await tool.execute(`${runtime}-one-shot-before-turn-end`, {
        action: "status", id: oneShot.details.subagent.id,
      }, undefined, undefined, context);
      assert.equal(beforeTurnEnd.details.runtime.remote.pendingResult, "available", "the result remains durable through message_end");
    }
    await endToolResult(events, oneShot, context);
    if (runtime === "cursor-cloud") {
      assert.ok(log.indexOf(`${runtime}:acknowledge`) < log.indexOf(`${runtime}:archive`), "Cursor archives only after turn_end acknowledgement");
      const archives = log.filter((entry) => entry === "cursor-cloud:archive").length;
      await endToolResult(events, oneShot, context);
      assert.equal(log.filter((entry) => entry === "cursor-cloud:archive").length, archives, "a repeated turn_end does not repeat cleanup");
    }
    assert.ok(log.indexOf(`${runtime}:result`) < log.indexOf(`${runtime}:stop`), `${runtime} stops only after the full result exists`);

    const task = await tool.execute(`${runtime}-task`, {
      action: "create",
      runtime,
      ...persona,
      name: `${runtime}-task`,
      purpose: "Validate continuity",
      lifetime: "task",
      prompt: "first task result",
    }, undefined, undefined, context);
    assert.equal(task.details.subagent.status, "idle", runtime);
    await endToolResult(events, task, context);
    const followUp = await tool.execute(`${runtime}-follow-up`, {
      action: "prompt",
      id: task.details.subagent.id,
      prompt: "second task result",
    }, undefined, undefined, context);
    assert.match(followUp.content[0].text, /Complete second task result/, runtime);
    assert.equal(followUp.details.subagent.status, "idle", runtime);
    await endToolResult(events, followUp, context);

    const persistent = await tool.execute(`${runtime}-persistent`, {
      action: "create",
      runtime,
      ...persona,
      name: `${runtime}-persistent`,
      purpose: "Keep related work",
      lifetime: "persistent",
      prompt: "first persistent result",
    }, undefined, undefined, context);
    await endToolResult(events, persistent, context);
    const persistentFollowUp = await tool.execute(`${runtime}-persistent-follow-up`, {
      action: "prompt",
      id: persistent.details.subagent.id,
      prompt: "second persistent result",
    }, undefined, undefined, context);
    assert.equal(persistentFollowUp.details.subagent.status, "idle", runtime);
    assert.match(persistentFollowUp.content[0].text, /Complete second persistent result/, runtime);
    await endToolResult(events, persistentFollowUp, context);

    const blocked = await tool.execute(`${runtime}-blocked`, {
      action: "create",
      runtime,
      ...persona,
      name: `${runtime}-blocked`,
      purpose: "Request missing evidence",
      lifetime: "one-shot",
      prompt: "BLOCK",
    }, undefined, undefined, context);
    assert.equal(blocked.details.subagent.lifetime, "task", runtime);
    assert.equal(blocked.details.subagent.status, "blocked", runtime);
    await endToolResult(events, blocked, context);

    const archivesBeforeOutline = log.filter((entry) => entry === `${runtime}:archive`).length;
    const outline = await tool.execute(`${runtime}-outline`, {
      action: "create",
      runtime,
      ...persona,
      name: `${runtime}-outline`,
      purpose: "Retain an explicit section outline",
      lifetime: "one-shot",
      prompt: "OUTLINE",
    }, undefined, undefined, context);
    assert.equal(outline.details.subagent.lifetime, "task", runtime);
    assert.notEqual(outline.details.subagent.status, "stopped", runtime);
    assert.match(outline.content[0].text, new RegExp(`^Retained ${runtime}-outline as a task because it offers further sections\\.\\n\\nDETAILS_AVAILABLE: 1\\. Evidence`));
    await endToolResult(events, outline, context);
    assert.equal(log.filter((entry) => entry === `${runtime}:archive`).length, archivesBeforeOutline, "the details marker retains the one-shot before cleanup");
    const outlineFollowUp = await tool.execute(`${runtime}-outline-follow-up`, {
      action: "prompt",
      id: outline.details.subagent.id,
      prompt: "Provide section 1",
    }, undefined, undefined, context);
    assert.equal(outlineFollowUp.details.subagent.status, "idle", runtime);
    assert.match(outlineFollowUp.content[0].text, /Complete Provide section 1/, runtime);
    await endToolResult(events, outlineFollowUp, context);

    const oversized = await tool.execute(`${runtime}-oversized`, {
      action: "create",
      runtime,
      ...persona,
      name: `${runtime}-oversized`,
      purpose: "Keep a response that needs progressive discovery",
      lifetime: "one-shot",
      prompt: "LONG",
    }, undefined, undefined, context);
    assert.equal(oversized.details.subagent.lifetime, "task", runtime);
    assert.match(oversized.content[0].text, /^Retained .* as a task because its response needs progressive discovery\./, runtime);
    assert.match(oversized.content[0].text, /Response from .* requires progressive discovery/, runtime);
    assert.doesNotMatch(oversized.content[0].text, /^result|\nresult\n/, runtime);
    await endToolResult(events, oversized, context);
  }
});

test("one-shot Cursor output reserves complete cleanup text at byte and line boundaries", async (t) => {
  const log = [];
  const { tool, context, events } = await createTool(t, "cursor-cloud", log, (prompt) => responses.get(prompt));
  const { MAX_SUBAGENT_RESPONSE_BYTES, MAX_SUBAGENT_RESPONSE_LINES } = subagentsModule;
  const byteName = "cursor-byte-boundary";
  const bytePrefix = `Completed one-shot ${byteName}. Cursor cleanup starts after this result is recorded.\n\n`;
  const byteExact = "x".repeat(MAX_SUBAGENT_RESPONSE_BYTES - Buffer.byteLength(bytePrefix, "utf8"));
  const lineName = "cursor-line-boundary";
  const lineExact = Array.from({ length: MAX_SUBAGENT_RESPONSE_LINES - 2 }, () => "line").join("\n");
  const responses = new Map([
    ["byte-exact", byteExact],
    ["byte-near", `${byteExact}x`],
    ["line-exact", lineExact],
    ["line-near", `${lineExact}\nline`],
  ]);
  const execute = async (name, prompt) => await tool.execute(`cursor-boundary-${prompt}`, {
    action: "create", runtime: "cursor-cloud", name, purpose: `Validate ${prompt} cleanup bounds`, lifetime: "one-shot", prompt,
  }, undefined, undefined, context);
  const exactByte = await execute(byteName, "byte-exact");
  assert.equal(exactByte.details.subagent.lifetime, "one-shot");
  assert.equal(Buffer.byteLength(exactByte.content[0].text, "utf8"), MAX_SUBAGENT_RESPONSE_BYTES);
  await endToolResult(events, exactByte, context);
  const archivesAfterByteExact = log.filter((entry) => entry === "cursor-cloud:archive").length;

  const nearByte = await execute("cursor-byte-near-boundary", "byte-near");
  assert.equal(nearByte.details.subagent.lifetime, "task", "adding cleanup text past the byte limit retains the result");
  assert.ok(Buffer.byteLength(nearByte.content[0].text, "utf8") <= MAX_SUBAGENT_RESPONSE_BYTES);
  await endToolResult(events, nearByte, context);
  assert.equal(log.filter((entry) => entry === "cursor-cloud:archive").length, archivesAfterByteExact, "a retained byte-boundary result does not archive");

  const exactLine = await execute(lineName, "line-exact");
  assert.equal(exactLine.details.subagent.lifetime, "one-shot");
  assert.equal(exactLine.content[0].text.split("\n").length, MAX_SUBAGENT_RESPONSE_LINES);
  await endToolResult(events, exactLine, context);
  const archivesAfterLineExact = log.filter((entry) => entry === "cursor-cloud:archive").length;

  const nearLine = await execute("cursor-line-near-boundary", "line-near");
  assert.equal(nearLine.details.subagent.lifetime, "task", "adding cleanup text past the line limit retains the result");
  assert.ok(nearLine.content[0].text.split("\n").length <= MAX_SUBAGENT_RESPONSE_LINES);
  await endToolResult(events, nearLine, context);
  assert.equal(log.filter((entry) => entry === "cursor-cloud:archive").length, archivesAfterLineExact, "a retained line-boundary result does not archive");
});

test("model pre-ack lifetime failure retains the durable Cursor result", async (t) => {
  const log = [];
  const originalSetLifetime = PersistentSubagentRegistry.prototype.setLifetime;
  PersistentSubagentRegistry.prototype.setLifetime = async function () {
    throw new Error("retention decision failed before acknowledgement");
  };
  t.after(() => { PersistentSubagentRegistry.prototype.setLifetime = originalSetLifetime; });
  const { tool, context } = await createTool(t, "cursor-cloud", log, () => "result\n".repeat(8_000));
  const result = await tool.execute("cursor-pre-ack-failure", {
    action: "create",
    runtime: "cursor-cloud",
    name: "cursor-pre-ack-failure",
    purpose: "Retain the pending result if delivery preparation fails",
    lifetime: "one-shot",
    prompt: "LONG",
  }, undefined, undefined, context);
  assert.equal(result.details.ok, false);
  assert.ok(log.includes("cursor-cloud:pending"));
  assert.equal(log.includes("cursor-cloud:acknowledge"), false);
  assert.equal(log.includes("cursor-cloud:archive"), false);
  assert.equal(log.includes("cursor-cloud:stop"), false);
});

test("terminal Cursor errors receive post-persistence receipts for one-shot and task reuse", async (t) => {
  const log = [];
  const { tool, context, events } = await createTool(t, "cursor-cloud", log, (prompt) =>
    prompt.includes("fail")
      ? { text: "", stopReason: "error" }
      : `Recovered ${prompt}`,
  );
  const oneShot = await tool.execute("cursor-terminal-one-shot", {
    action: "create", runtime: "cursor-cloud", name: "cursor-terminal-one-shot",
    purpose: "Deliver a terminal error after persistence", lifetime: "one-shot", prompt: "fail one-shot",
  }, undefined, undefined, context);
  assert.equal(oneShot.details.ok, false);
  assert.equal(oneShot.details.cursorDeliveryReceipt.runId, "run-cursor-cloud-1");
  assert.doesNotMatch(oneShot.content[0].text, /Stopped /);
  assert.equal(log.includes("cursor-cloud:acknowledge"), false);
  await endToolResult(events, oneShot, context);
  assert.equal(log.includes("cursor-cloud:acknowledge"), true);
  assert.equal(log.includes("cursor-cloud:archive"), true, "one-shot archival starts only after terminal-error delivery");
  const archivesAfterOneShot = log.filter((entry) => entry === "cursor-cloud:archive").length;

  const task = await tool.execute("cursor-terminal-task", {
    action: "create", runtime: "cursor-cloud", name: "cursor-terminal-task",
    purpose: "Reuse after a terminal error", lifetime: "task", prompt: "fail task",
  }, undefined, undefined, context);
  assert.equal(task.details.ok, false);
  assert.equal(task.details.cursorDeliveryReceipt.runId, "run-cursor-cloud-1");
  await endToolResult(events, task, context);
  assert.equal(log.filter((entry) => entry === "cursor-cloud:archive").length, archivesAfterOneShot, "task terminal errors remain reusable");
  const followUp = await tool.execute("cursor-terminal-task-follow-up", {
    action: "prompt", id: task.details.subagent.id, prompt: "recover task",
  }, undefined, undefined, context);
  assert.equal(followUp.details.ok, true);
  assert.match(followUp.content[0].text, /Recovered recover task/);
  await endToolResult(events, followUp, context);
});

test("Pi retries one-shot cleanup when finalization stop rejects", async (t) => {
  const log = [];
  const originalStop = PersistentSubagentRegistry.prototype.stop;
  let stopCalls = 0;
  PersistentSubagentRegistry.prototype.stop = async function (target) {
    stopCalls++;
    if (stopCalls === 1) throw new Error("first Pi cleanup attempt failed");
    return await originalStop.call(this, target);
  };
  t.after(() => { PersistentSubagentRegistry.prototype.stop = originalStop; });
  const { tool, context } = await createTool(t, "pi", log, () => "Complete Pi result");
  const result = await tool.execute("pi-one-shot-stop-retry", {
    action: "create", runtime: "pi", persona: "worker", name: "pi-one-shot-stop-retry",
    purpose: "Retry one-shot cleanup after a local stop failure", lifetime: "one-shot", prompt: "return one result",
  }, undefined, undefined, context);
  assert.equal(result.details.ok, false);
  assert.equal(stopCalls, 2, "the failure path retries Pi one-shot cleanup");
  assert.equal(log.filter((entry) => entry === "pi:stop").length, 1);
});

test("one-shot cleanup failure does not claim that a Cursor agent stopped", async (t) => {
  const log = [];
  const { tool, context, events, lifecycleStops } = await createTool(
    t,
    "cursor-cloud",
    log,
    () => "Complete response before archive retry",
    ["archive-pending", "stopped"],
  );
  const result = await tool.execute("cursor-one-shot-archive-pending", {
    action: "create",
    runtime: "cursor-cloud",
    name: "cursor-one-shot-archive-pending",
    purpose: "Report archive recovery accurately",
    lifetime: "one-shot",
    prompt: "Complete then archive",
  }, undefined, undefined, context);
  assert.equal(result.details.ok, true);
  assert.equal(result.details.subagent.status, "idle");
  await endToolResult(events, result, context);
  assert.equal(log.includes("cursor-cloud:acknowledge"), true);
  assert.match(result.content[0].text, /cleanup starts after this result is recorded/i);
  assert.doesNotMatch(result.content[0].text, /^Stopped /);
  assert.equal(log.includes("cursor-cloud:archive"), true);
  const status = await tool.execute("cursor-one-shot-archive-status", {
    action: "status", id: result.details.subagent.id,
  }, undefined, undefined, context);
  assert.ok(["archive-pending", "remote-state-unknown"].includes(status.details.subagent.status));
  assert.notEqual(status.details.subagent.status, "stopped", "a failed archive is never reported as stopped");
  const retried = await tool.execute("cursor-one-shot-archive-retry", {
    action: "stop", id: result.details.subagent.id,
  }, undefined, undefined, context);
  assert.equal(retried.details.subagent.status, "stopped");
  assert.equal(lifecycleStops.length, 2);
  assert.equal(lifecycleStops[0].pendingOperations[0].kind, "cancel-run");
  assert.equal(lifecycleStops[1].pendingOperations[0].kind, "archive", "the retry archives without a second cancellation");
});
