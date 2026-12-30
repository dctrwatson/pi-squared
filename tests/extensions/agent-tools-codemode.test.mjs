import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  InMemoryCredentialStore, fauxProvider, fauxAssistantMessage, fauxToolCall,
  getCurrentSystemMessage,
} from "@earendil-works/pi-ai";
import {
  DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, createAgentSession,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createCodemodeExtension } from "../../node_modules/@earendil-works/pi-coding-agent/dist/extensions/codemode/index.js";
import agentTools from "../../extensions/agent-tools/index.ts";
import { createCaptureReadTool } from "../../extensions/agent-tools/capture-read.ts";
import { createAgentFindTool, createAgentGrepTool } from "../../extensions/agent-tools/search.ts";
import { removeProcessArtifact } from "../../extensions/agent-tools/process-artifacts.ts";

import { recipes as batchRecipes } from "../fixtures/codemode/batch.mjs";
import { fixtureSource } from "../fixtures/codemode/source.mjs";
let fixtureId = 0;
async function fixture(t, { loadCodemode = true, activateCodemode = true, mode = "print", customTools = [] } = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-search-codemode-"));
  const artifacts = new Set();
  const errors = [];
  const shutdown = [];
  let lifecycleContext;
  let session;
  t.after(async () => {
    try {
      if (lifecycleContext) {
        for (const handler of shutdown) await handler({ type: "session_shutdown", reason: "quit" }, lifecycleContext);
      }
    } finally {
      session?.dispose();
      for (const directory of artifacts) await removeProcessArtifact(directory);
      await rm(root, { recursive: true, force: true });
    }
    assert.deepEqual(errors, []);
  });
  await mkdir(join(root, "bin"));
  const executable = join(root, "bin", "rg");
  const records = [
    ["context", "alpha.ts", 1, "before"],
    ["match", "alpha.ts", 2, "needle first"],
    ["context", "alpha.ts", 3, "after"],
    ["match", "beta.ts", 1, "needle second"],
  ];
  const protocol = records.map(([type, path, line_number, text]) => JSON.stringify({
    type, data: { path: { text: path }, lines: { text: `${text}\n` }, line_number },
  })).join("\n");
  await writeFile(executable, `#!/usr/bin/env bash\nprintf '%s\\n' '${protocol}'\n`, { mode: 0o700 });
  const onArtifactCreated = (artifact) => artifacts.add(artifact.directory);
  const find = createAgentFindTool({
    onArtifactCreated,
    operations: { exists: () => true, glob: async () => ["alpha.ts", "beta.ts"] },
  });
  const grep = createAgentGrepTool({ executable, onArtifactCreated });
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false }, retry: { enabled: false },
    ...(activateCodemode ? { defaultTools: ["+codemode"] } : {}),
    codemode: { mode: "only" },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd: root, agentDir: join(root, "agent"), settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    systemPrompt: "", appendSystemPrompt: [],
    additionalExtensionPaths: loadCodemode ? ["builtin:codemode"] : [],
    extensionFactories: [
      { name: "codemode", builtin: true, factory: createCodemodeExtension({ models: false }) },
      (pi) => {
        pi.on("session_start", (_event, ctx) => { lifecycleContext = ctx; });
        agentTools({ ...pi,
          registerTool(tool) {
            pi.registerTool(tool.name === "find" ? find : tool.name === "grep" ? grep : tool);
          },
          on(event, handler) {
            if (event === "session_shutdown") shutdown.push(handler);
            return pi.on(event, handler);
          },
        });
        pi.on("tool_result", (event) => {
          if (event.toolName !== "bash") return;
          const details = event.details;
          const process = details?.job?.process ?? details?.process ?? details;
          const path = process?.artifact?.stdout_path ?? process?.stdout?.artifact ?? process?.stderr?.artifact;
          if (path) artifacts.add(dirname(path));
        });
        for (const tool of customTools) pi.registerTool(tool);
      },
    ],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const provider = fauxProvider({ provider: `search-codemode-${++fixtureId}` });
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsPath: null,
    allowModelNetwork: false, refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(provider.provider);
  ({ session } = await createAgentSession({
    cwd: root, agentDir: join(root, "agent"), resourceLoader, settingsManager, modelRuntime,
    sessionManager: SessionManager.inMemory(root), model: provider.getModel(),
  }));
  await session.bindExtensions({ mode, onError: (error) => errors.push(error) });
  const declarations = [];
  async function run(code) {
    provider.setResponses([
      (context) => {
        declarations.push(getCurrentSystemMessage(context.messages).toolsAdded?.map((tool) => tool.name) ?? []);
        return fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" });
      },
      fauxAssistantMessage("done"),
    ]);
    await session.prompt("Run the offline search script");
    const result = session.messages.findLast((message) => message.role === "toolResult" && message.toolName === "codemode");
    assert.ok(result);
    assert.equal(result.isError, false, JSON.stringify(result.content));
    return result;
  }
  return { session, run, declarations, provider, root };
}

function parseCodemodeOutput(result) {
  const output = result.content.map((item) => item.text ?? "").join("\n");
  const start = output.indexOf("Output:\n");
  assert.notEqual(start, -1, output);
  return JSON.parse(output.slice(start + "Output:\n".length));
}

test("real codemode filters structured find and grep results without printing the full preview", async (t) => {
  const f = await fixture(t, { mode: "tui" });
  const result = await f.run(`
    if ("ask_user" in tools) throw new Error("model-only tool is callable");
    const [found, matched] = await Promise.all([
      tools.find({ pattern: "*.ts", limit: 1 }),
      tools.grep({ pattern: "needle", literal: true, context: 1 }),
    ]);
    if (typeof found !== "object" || typeof matched !== "object") throw new Error("search returned text");
    if (!found.ok || !matched.ok) throw new Error("search failed");
    if (found.preview !== "truncated" || !found.artifact) throw new Error("missing recovery data");
    text({ paths: found.records.map((record) => record.path),
      matches: matched.records.filter((record) => record.match).slice(0, 1) });
  `);
  const output = result.content.map((item) => item.text ?? "").join("\n");
  assert.ok(output.includes(JSON.stringify({
    paths: ["alpha.ts"],
    matches: [{ path: "alpha.ts", line_number: 2, text: "needle first", match: true }],
  })), output);
  assert.doesNotMatch(output, /needle second|before|after|beta\.ts/);
  assert.deepEqual(result.details.calls.map(({ name, status }) => ({ name, status })).sort((a, b) => a.name.localeCompare(b.name)), [
    { name: "find", status: "ok" }, { name: "grep", status: "ok" },
  ]);
  assert.ok(f.declarations[0].includes("codemode"));
  assert.ok(f.declarations[0].includes("ask_user"));
  assert.ok(!f.declarations[0].includes("find"));
  assert.ok(!f.declarations[0].includes("grep"));
});

test("real codemode receives structured search errors and records the nested failure", async (t) => {
  const f = await fixture(t);
  const result = await f.run(`
    const failure = await tools.grep({ pattern: "needle", path: "missing" });
    if (typeof failure !== "object" || failure.ok !== false) throw new Error("missing structured error");
    text({ ok: failure.ok, code: failure.error.code });
  `);
  const output = result.content.map((item) => item.text ?? "").join("\n");
  assert.ok(output.includes(JSON.stringify({ ok: false, code: "SEARCH_FAILED" })), output);
  assert.equal(result.details.calls[0].name, "grep");
  assert.equal(result.details.calls[0].status, "error");
  assert.match(result.details.calls[0].error, /Path not found/);
});

test("real codemode inspects Bash status and reads a failing command's saved output without a rerun", async (t) => {
  const f = await fixture(t);
  const result = await f.run(`
    const [success, failed, missing, invalid] = await Promise.allSettled([
      tools.bash({ command: "printf 'small stdout\\n'; printf 'small stderr\\n' >&2" }),
      tools.bash({ command: "printf 'once\\n' >> runs; printf 'SAVED\\n'; head -c 12000 /dev/zero; exit 7" }),
      tools.bash({ command: "true", cwd: "absent-directory" }),
      tools.bash({ command: 42 }),
    ]);
    for (const outcome of [success, failed, missing]) {
      if (outcome.status !== "fulfilled" || !outcome.value.details) throw new Error("expected Bash envelope");
    }
    const ok = success.value;
    const bad = failed.value;
    const page = await tools.read({ path: bad.details.stdout.artifact, mode: "bytes", max_bytes: 6 });
    return {
      ok: { is_error: ok.is_error, exit_code: ok.details.exit_code, stdout_text: ok.stdout_text,
        stderr_bytes: ok.details.stderr.captured_raw_bytes },
      failed: { is_error: bad.is_error, wrapper_ok: bad.details.ok, exit_code: bad.details.exit_code,
        capture: bad.details.stdout.capture, stream_preview: bad.details.stdout.preview,
        inline_stdout: "stdout_text" in bad, saved_head: page.content, saved_bytes: page.page.total_bytes },
      missing: { is_error: missing.value.is_error, error: missing.value.details.error.code,
        has_process: "process" in missing.value.details },
      invalid: invalid.status,
    };
  `);
  assert.deepEqual(parseCodemodeOutput(result), {
    ok: { is_error: false, exit_code: 0, stdout_text: "small stdout\n", stderr_bytes: 13 },
    failed: { is_error: true, wrapper_ok: true, exit_code: 7, capture: "complete", stream_preview: "truncated",
      inline_stdout: false, saved_head: "SAVED\n", saved_bytes: 12006 },
    missing: { is_error: true, error: "INVALID_CWD", has_process: false },
    invalid: "rejected",
  });
  assert.equal(await readFile(join(f.root, "runs"), "utf8"), "once\n");
  const bashStatuses = result.details.calls.filter(({ name }) => name === "bash").map(({ status }) => status).sort();
  assert.deepEqual(bashStatuses, ["error", "error", "error", "ok"]);
});

test("real codemode gets a Bash job snapshot, not a foreground exit status", async (t) => {
  const f = await fixture(t);
  const result = await f.run(`
    const job = await tools.bash({ command: "exec sleep 10", background: true });
    return { is_error: job.is_error, id: job.details.job.job_id, state: job.details.job.state,
      cleanup: job.details.job.process.cleanup, inline_stdout: "stdout_text" in job };
  `);
  const job = parseCodemodeOutput(result);
  assert.match(job.id, /^job_[0-9a-f-]+$/);
  assert.deepEqual(job, { is_error: false, id: job.id, state: "running", cleanup: "pending", inline_stdout: false });
});

test("a direct Bash call still sends framed text, not the envelope, to the provider", async (t) => {
  const f = await fixture(t, { activateCodemode: false });
  const next = fauxAssistantMessage(fauxToolCall("bash", { command: "printf 'out\\n'; printf 'err\\n' >&2; exit 7" }), { stopReason: "toolUse" });
  let received;
  f.provider.setResponses([next, (context) => {
    received = context.messages.findLast((message) => message.role === "toolResult" && message.toolName === "bash");
    return fauxAssistantMessage("done");
  }]);
  await f.session.prompt("Run a direct Bash command");
  assert.equal(received.isError, true);
  assert.equal(received.content.length, 1);
  // This is the direct text protocol, with independent stdout and stderr sections.
  assert.match(received.content[0].text,
    /^\[bash: exit_code=7; signal=none; timed_out=false; stop_reason=null; cleanup=complete; duration_ms=\d+\]\n\[stdout: capture=complete; preview=complete; captured_raw_bytes=4\]\nout\n\n\[stderr: capture=complete; preview=complete; captured_raw_bytes=4\]\nerr\n$/);
});

test("codemode preflights batch tools and checkpoints settled siblings without reruns", async (t) => {
  const calls = [];
  const parameters = Type.Object({ value: Type.String() });
  const customTools = [
    {
      name: "checkpoint_ok", label: "Checkpoint OK", description: "Return a saved value.", parameters,
      async execute(_id, input) {
        calls.push("ok");
        return { content: [{ type: "text", text: input.value }] };
      },
    },
    {
      name: "checkpoint_fail", label: "Checkpoint failure", description: "Fail one batch branch.", parameters,
      async execute() {
        calls.push("failed");
        throw new Error("injected sibling failure");
      },
    },
    {
      name: "checkpoint_unstarted", label: "Checkpoint unstarted", description: "Must not run in this batch.", parameters,
      async execute() {
        calls.push("unstarted");
        throw new Error("unexecuted branch was called");
      },
    },
  ];
  const f = await fixture(t, { customTools });
  const preflight = await f.run(`
    const declarations = await Promise.all(["checkpoint_ok", "missing_branch"].map(async (name) => {
      if (!ALL_TOOLS.some((tool) => tool.name === name)) return undefined;
      return await describeTool(name);
    }));
    if (declarations.some((declaration) => !declaration)) {
      const state = { checkpoint_ok: "unexecuted", missing_branch: "unexecuted" };
      store("batch-preflight", state);
      return state;
    }
    return await tools.checkpoint_ok({ value: "must not execute" });
  `);
  assert.deepEqual(calls, [], "preflight failure leaves every branch unexecuted");
  assert.equal(preflight.details.calls.length, 0);
  assert.ok(preflight.content.some((item) => item.text?.includes('"checkpoint_ok":"unexecuted"')));

  const settled = await f.run(`
    const required = ["checkpoint_ok", "checkpoint_fail", "checkpoint_unstarted"];
    const declarations = await Promise.all(required.map(async (name) =>
      ALL_TOOLS.some((tool) => tool.name === name) ? await describeTool(name) : undefined));
    if (declarations.some((declaration) => !declaration)) throw new Error("batch preflight failed");
    const outcomes = await Promise.allSettled([
      tools.checkpoint_ok({ value: "saved success" }),
      tools.checkpoint_fail({ value: "fail" }),
    ]);
    const checkpoint = {
      success: outcomes[0].status === "fulfilled"
        ? { state: "complete", value: outcomes[0].value }
        : { state: "error", error: String(outcomes[0].reason) },
      failure: outcomes[1].status === "rejected"
        ? { state: "error", error: String(outcomes[1].reason) }
        : { state: "complete", value: outcomes[1].value },
      unstarted: { state: "unexecuted" },
    };
    store("batch-checkpoint", checkpoint);
    return checkpoint;
  `);
  assert.equal(settled.isError, false);
  assert.deepEqual(calls, ["ok", "failed"]);
  assert.deepEqual(settled.details.calls.map(({ name, status }) => ({ name, status })), [
    { name: "checkpoint_ok", status: "ok" },
    { name: "checkpoint_fail", status: "error" },
  ]);
  assert.match(settled.content.map((item) => item.text ?? "").join("\n"), /injected sibling failure/);

  const restored = await f.run(`return load("batch-checkpoint");`);
  const checkpointText = restored.content.map((item) => item.text ?? "").join("\n");
  assert.match(checkpointText, /"success":\{"state":"complete","value":"saved success"\}/);
  assert.match(checkpointText, /"failure":\{"state":"error"/);
  assert.match(checkpointText, /"unstarted":\{"state":"unexecuted"\}/);
  assert.deepEqual(calls, ["ok", "failed"], "reading the checkpoint does not rerun any branch");
});

test("documented batch recipe checkpoints structured process errors and large results without reruns", async (t) => {
  const scripts = batchRecipes.map(fixtureSource);
  const batchRecipe = scripts[0];
  assert.ok(batchRecipe, "the documented batch recipe exists");
  const dispatch = (keys) => batchRecipe.replace(
    'const selectedKeys = ["branch-a"];',
    `const selectedKeys = ${JSON.stringify(keys)};`,
  );
  const calls = [];
  const hugeOutput = "large-result-".repeat(24_000);
  const largeRecords = Array.from({ length: 1_000 }, (_, index) => ({ index, text: "raw-record-".repeat(16) }));
  const schema = Type.Record(Type.String(), Type.Any());
  const parameters = Type.Object({ query: Type.String() });
  const makeEnvelope = ({ tool, error = false, capture = "complete", exitCode = 0, artifactId }) => {
    const details = {
      ok: true,
      tool,
      request: {
        request_id: `request-${tool}`,
        mode: "json",
        limit: 25,
        max_output_bytes: 40_960,
        capture_limits: { stdout_bytes: 1_048_576, stderr_bytes: 65_536 },
        argv: ["query", "--token", "do-not-store-token"],
      },
      process: {
        exit_code: exitCode,
        signal: null,
        timed_out: false,
        stop_reason: null,
        cleanup: "complete",
        stdout: { capture, preview: "truncated", captured_raw_bytes: Buffer.byteLength(hugeOutput), artifact: "/private/path/stdout" },
        stderr: { capture: "complete", preview: "complete", captured_raw_bytes: 0 },
      },
      artifact: { id: artifactId, stdout_path: "/private/path/stdout", metadata_path: "/private/path/metadata" },
      ...(error ? { error: { code: "QUERY_FAILED", message: "private authorization must not be checkpointed" } } : {}),
    };
    return {
      preview: hugeOutput,
      stdout_text: hugeOutput,
      records: largeRecords,
      details,
      is_error: error,
      preview_truncated: true,
    };
  };
  const resultTool = (name, envelope) => ({
    name, label: name, description: "Return a structured process envelope.", parameters, outputSchema: schema,
    async execute(_id, input) {
      calls.push(input.query);
      return {
        content: [{ type: "text", text: envelope.is_error ? "query failed" : "query finished" }],
        details: envelope.details,
        structuredContent: envelope,
        isError: envelope.is_error,
      };
    },
  });
  const customTools = [
    resultTool("batch_process_ok", makeEnvelope({ tool: "batch_process_ok", artifactId: "opaque-artifact-ok" })),
    resultTool("batch_process_error", makeEnvelope({ tool: "batch_process_error", error: true, capture: "incomplete", exitCode: 7, artifactId: "opaque-artifact-error" })),
    {
      name: "batch_process_reject", label: "Reject process call", description: "Reject a nested process call.", parameters, outputSchema: schema,
      async execute(_id, input) { calls.push(input.query); throw new Error("private authorization must not be checkpointed"); },
    },
  ];
  const f = await fixture(t, { customTools });
  const candidates = [
    { key: "ok", tool: "batch_process_ok", args: { query: "ok" }, request: { request_id: "request-ok", mode: "json", limit: 25, max_output_bytes: 40_960 } },
    { key: "structured-error", tool: "batch_process_error", args: { query: "structured-error" }, request: { request_id: "request-error", mode: "json", limit: 25, max_output_bytes: 40_960 } },
    { key: "rejected", tool: "batch_process_reject", args: { query: "rejected" }, request: { request_id: "request-rejected", mode: "json", limit: 25, max_output_bytes: 40_960 } },
    { key: "missing", tool: "missing_branch", args: { query: "missing" }, request: { request_id: "request-missing", mode: "json", limit: 25, max_output_bytes: 40_960 } },
  ];
  await f.run(`store("saved-query-pending-branches", ${JSON.stringify(candidates)}); return "seeded";`);

  const readCheckpoint = async () => {
    const result = await f.run(`return load("saved-query-batch") ?? null;`);
    return parseCodemodeOutput(result);
  };
  const preflight = await f.run(dispatch(["ok", "structured-error", "rejected", "missing"]));
  assert.equal(preflight.isError, false);
  assert.equal(preflight.details.calls.length, 0);
  assert.deepEqual(calls, [], "a missing declaration prevents every branch from dispatching");
  const beforeDispatch = await readCheckpoint();
  assert.equal(beforeDispatch.status.missing.state, "unexecuted");
  assert.equal(beforeDispatch.completed.missing, undefined);

  const selected = ["ok", "structured-error", "rejected"];
  const result = await f.run(dispatch(selected));
  assert.equal(result.isError, false);
  assert.deepEqual(calls.sort(), ["ok", "rejected", "structured-error"]);
  assert.deepEqual(result.details.calls.map(({ name, status }) => ({ name, status })).sort((a, b) => a.name.localeCompare(b.name)), [
    { name: "batch_process_error", status: "error" },
    { name: "batch_process_ok", status: "ok" },
    { name: "batch_process_reject", status: "error" },
  ]);

  const checkpoint = await readCheckpoint();
  const checkpointText = JSON.stringify(checkpoint);
  assert.ok(checkpointText.length <= 262_144, `checkpoint uses ${checkpointText.length} JSON characters`);
  assert.equal(checkpoint.completed.ok.execution, "ok");
  assert.equal(checkpoint.completed.ok.capture, "complete");
  assert.equal(checkpoint.completed.ok.decode, "not_attempted");
  assert.equal(checkpoint.completed.ok.capture_ref.artifact_id, "opaque-artifact-ok");
  assert.equal(checkpoint.completed.ok.request.limit, 25);
  assert.equal(checkpoint.completed.ok.limits.max_output_bytes, 40_960);
  assert.equal(checkpoint.completed["structured-error"].execution, "failed");
  assert.equal(checkpoint.completed["structured-error"].capture, "incomplete");
  assert.equal(checkpoint.completed["structured-error"].decode, "not_attempted");
  assert.equal(checkpoint.completed["structured-error"].process.exit_code, 7);
  assert.equal(checkpoint.completed["structured-error"].error_code, "QUERY_FAILED");
  assert.equal(checkpoint.status.ok.state, "settled");
  assert.equal(checkpoint.status["structured-error"].state, "settled");
  assert.equal(checkpoint.status.rejected.state, "error");
  assert.equal(checkpoint.completed.rejected, undefined);
  assert.equal(checkpoint.status.missing.state, "unexecuted");
  assert.doesNotMatch(checkpointText, /do-not-store-token|private authorization|stdout_text|preview|records|argv|\/private\/path/);
  assert.ok(checkpointText.length < JSON.stringify({ ...makeEnvelope({ tool: "large", artifactId: "discarded" }), largeRecords }).length,
    "large previews, stdout, and record arrays are not copied into the checkpoint");

  const repeat = await f.run(dispatch(selected));
  assert.equal(repeat.isError, false);
  assert.deepEqual(calls.sort(), ["ok", "rejected", "structured-error"], "settled successes and failures are not rerun");
});

test("documented batch recipe reserves native total-store capacity before any dispatch", async (t) => {
  const recipe = fixtureSource(batchRecipes[0]);
  assert.ok(recipe, "the documented batch recipe exists");
  const selectedRecipe = recipe.replace('const selectedKeys = ["branch-a"];', 'const selectedKeys = ["near-cap"];');
  const calls = [];
  const tool = {
    name: "batch_near_cap", label: "Near-cap query", description: "Must not run if checkpoint reservation fails.",
    parameters: Type.Object({ query: Type.String() }), outputSchema: Type.Record(Type.String(), Type.Any()),
    async execute(_id, input) {
      calls.push(input.query);
      return { content: [{ type: "text", text: "unexpected dispatch" }], details: { ok: true }, structuredContent: { ok: true } };
    },
  };
  const f = await fixture(t, { customTools: [tool] });
  const candidates = [{
    key: "near-cap", tool: "batch_near_cap", args: { query: "near-cap" },
    request: { request_id: "near-cap", mode: "json", limit: 1, max_output_bytes: 40960 },
  }];
  await f.run(`store("saved-query-pending-branches", ${JSON.stringify(candidates)}); return "seeded";`);
  const target = 1_048_576 - 200;
  const fill = await f.run(`
    const keys = ["near-cap-a", "near-cap-b", "near-cap-c", "near-cap-d"];
    let used = "saved-query-pending-branches".length + JSON.stringify(load("saved-query-pending-branches")).length;
    for (const key of keys) {
      const length = Math.min(262142, ${target} - used - key.length - 2);
      if (length <= 0) break;
      const value = "x".repeat(length);
      store(key, value);
      used += key.length + JSON.stringify(value).length;
    }
    return used;
  `);
  assert.equal(fill.isError, false);
  assert.equal(parseCodemodeOutput(fill), target, "native store holds a known total just below its cap");

  const blocked = await f.run(selectedRecipe);
  assert.equal(blocked.isError, false);
  assert.equal(blocked.details.calls.length, 0);
  assert.deepEqual(calls, [], "native total-cap rejection happens before a nested call");
  assert.deepEqual(parseCodemodeOutput(blocked), {
    dispatch: "blocked", state: "unexecuted", reason: "store reservation failed; no branches dispatched",
  });
  const saved = await f.run(`return load("saved-query-batch") ?? null;`);
  assert.equal(parseCodemodeOutput(saved), null, "the failed reservation commits no projected outcome");
});

test("codemode needs an explicit built-in resource and normal tool activation", async (t) => {
  const absent = await fixture(t, { loadCodemode: false });
  assert.equal(absent.session.getToolDefinition("codemode"), undefined);
  assert.ok(!absent.session.getActiveToolNames().includes("codemode"));
  const inactive = await fixture(t, { activateCodemode: false });
  assert.ok(inactive.session.getToolDefinition("codemode"));
  assert.ok(!inactive.session.getActiveToolNames().includes("codemode"));
  const active = await fixture(t);
  assert.ok(active.session.getActiveToolNames().includes("codemode"));
});

test("native read keeps byte and opt-in line pages structured and default line pages textual", async (t) => {
  const f = await fixture(t);
  const result = await f.run(`
    const bytes = await tools.read({ path: "bin/rg", mode: "bytes", max_bytes: 20,
      start_line: 1, max_lines: 200, show_line_numbers: false });
    const lines = await tools.read({ path: "bin/rg", max_lines: 1 });
    const structured = await tools.read({ path: "bin/rg", max_lines: 1, structured: true });
    const missing = await tools.read({ path: "absent", structured: true });
    const legacyMissing = await tools.read({ path: "absent" });
    const invalid = await Promise.allSettled([
      tools.read({ path: "bin/rg", mode: "bytes", structured: true }),
      tools.read({ path: "bin/rg", structured: "true" }),
    ]);
    return { bytes, line_type: typeof lines, structured,
      missing: { ok: missing.ok, code: missing.code }, legacy_error_type: typeof legacyMissing,
      invalid: invalid.map(({ status }) => status) };
  `);
  const value = parseCodemodeOutput(result);
  assert.equal(value.bytes.content, "#!/usr/bin/env bash\n");
  assert.equal(value.bytes.page.start_byte, 0);
  assert.equal(value.bytes.page.end_byte, 20);
  assert.equal(value.bytes.page.next_start_byte, 20);
  assert.equal(value.bytes.page.has_more, true);
  assert.equal(value.line_type, "string");
  assert.deepEqual(value.structured, {
    ok: true,
    path: await realpath(join(f.root, "bin", "rg")),
    start_line: 1,
    line_count: 1,
    text: value.bytes.content,
    next_line: 2,
  });
  assert.deepEqual(value.missing, { ok: false, code: "NOT_FOUND" });
  assert.equal(value.legacy_error_type, "string");
  assert.deepEqual(value.invalid, ["rejected", "rejected"]);
});

test("codemode reads multiple ranges and a bounded tail from the same file", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.root, "source"), "one\r\nskip\nthree\nfour\nlast");
  const result = await f.run(`
    const path = "source";
    const ranges = [{ start_line: 1, end_line: 1 }, { start_line: 3, end_line: 4 }];
    const head = await tools.read({ path, ranges, structured: true, max_bytes: 11 });
    const rest = await tools.read({ path, ranges: head.next_ranges, structured: true });
    const tail = await tools.read({ path, tail_lines: 1, structured: true });
    const plain = await tools.read({ path, tail_lines: 1 });
    return { lines: [...head.ranges, ...rest.ranges].map(r => [r.start_line, r.text]),
      pending: rest.next_ranges, tail: tail.text, plain: typeof plain };
  `);
  assert.deepEqual(parseCodemodeOutput(result), {
    lines: [[1, "one\r\n"], [3, "three\n"], [4, "four\n"]], pending: [], tail: "last", plain: "string",
  });
});

test("provider-visible direct byte reads include separate continuation and EOF metadata", async (t) => {
  const f = await fixture(t, { activateCodemode: false });
  const received = [];
  const capture = (context) => {
    const result = context.messages.findLast((message) => message.role === "toolResult" && message.toolName === "read");
    assert.ok(result);
    assert.equal(result.content.length, 2);
    received.push(result.content);
  };
  f.provider.setResponses([
    fauxAssistantMessage(fauxToolCall("read", { path: "bin/rg", mode: "bytes", max_bytes: 20 }), { stopReason: "toolUse" }),
    (context) => {
      capture(context);
      return fauxAssistantMessage(fauxToolCall("read", { path: "bin/rg", mode: "bytes", start_byte: 20 }), { stopReason: "toolUse" });
    },
    (context) => { capture(context); return fauxAssistantMessage("done"); },
  ]);
  await f.session.prompt("Read the offline file in direct byte pages");
  assert.equal(received[0][0].text, "#!/usr/bin/env bash\n", "raw bytes have no footer");
  const first = JSON.parse(received[0][1].text).page;
  assert.equal(first.next_start_byte, 20);
  assert.equal(first.has_more, true);
  assert.equal(first.eof, false);
  const last = JSON.parse(received[1][1].text).page;
  assert.equal(last.start_byte, 20);
  assert.equal(last.next_start_byte, null);
  assert.equal(last.has_more, false);
  assert.equal(last.eof, true);
});

test("native capture decoding retains provided inline source identity without artifact grants", async (t) => {
  let resolverCalls = 0;
  const reader = createCaptureReadTool({ resolveArtifact() { resolverCalls++; throw new Error("no grant"); } });
  const f = await fixture(t, { customTools: [reader] });
  const result = await f.run(`
    const saved = { stdout_text: '{"rows":[]}', details: {
      ok: true, exit_code: 0, signal: null, timed_out: false, stop_reason: null, cleanup: "complete",
      source_entry_id: "inline-source-entry", observed_at: "2026-11-18T00:00:00Z",
      stdout: { capture: "complete", preview: "complete", captured_raw_bytes: 11 },
      stderr: { capture: "complete", preview: "complete", captured_raw_bytes: 0 },
    }};
    const decoded = await tools.capture_read({ saved_capture: saved });
    return { read_ok: decoded.read_ok, capture_ref: decoded.capture_ref };
  `);
  assert.deepEqual(parseCodemodeOutput(result), { read_ok: true,
    capture_ref: { source: "stdout_text", source_entry_id: "inline-source-entry", observed_at: "2026-11-18T00:00:00Z" },
  });
  assert.equal(resolverCalls, 0);
});
