import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { InMemoryCredentialStore, fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, createAgentSession,
} from "@earendil-works/pi-coding-agent";
import { createCodemodeExtension } from "../../node_modules/@earendil-works/pi-coding-agent/dist/extensions/codemode/index.js";
import { createAgentToolsExtension } from "../../extensions/agent-tools/index.ts";
import { removeProcessArtifact } from "../../extensions/agent-tools/process-artifacts.ts";

async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-cli-codemode-"));
  const bin = join(cwd, "bin");
  const oldPath = process.env.PATH;
  const artifacts = new Set();
  const errors = [];
  let session;
  t.after(async () => {
    session?.dispose();
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    for (const path of artifacts) await removeProcessArtifact(path);
    await rm(cwd, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  execFileSync("git", ["init", "--quiet"], { cwd });
  await writeFile(join(cwd, "tracked"), "first\n");
  execFileSync("git", ["add", "tracked"], { cwd });
  await writeFile(join(cwd, "tracked"), "second\n");
  await mkdir(bin);
  await writeFile(join(bin, "gh"), `#!/usr/bin/env bash
case "$1" in
  json) printf '{"number":7}\\n' ;;
  auth) printf 'login required\\n' >&2; exit 4 ;;
  large) printf 'once\\n' >> runs; printf 'saved\\n'; head -c 12000 /dev/zero; exit 7 ;;
  signal) kill -TERM "$$" ;;
  sleep) exec sleep 10 ;;
  escaped) head -c 16000 /dev/zero >&2 ;;
esac
`, { mode: 0o700 });
  process.env.PATH = `${bin}${delimiter}${oldPath ?? ""}`;

  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false }, retry: { enabled: false },
    defaultTools: ["+codemode"], codemode: { mode: "on" },
  });
  const agentDir = join(cwd, "agent");
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    systemPrompt: "", appendSystemPrompt: [], additionalExtensionPaths: ["builtin:codemode"],
    extensionFactories: [
      { name: "codemode", builtin: true, factory: createCodemodeExtension({ models: false }) },
      createAgentToolsExtension(["git", "gh", "read"]),
      (pi) => pi.on("tool_result", ({ details, toolName }) => {
        if (toolName !== "git" && toolName !== "gh") return;
        const path = (details?.process ?? details)?.artifact?.directory;
        if (path) artifacts.add(path);
      }),
    ],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const provider = fauxProvider({ provider: "cli-codemode" });
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsPath: null,
    allowModelNetwork: false, refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(provider.provider);
  ({ session } = await createAgentSession({
    cwd, agentDir, resourceLoader, settingsManager, modelRuntime,
    sessionManager: SessionManager.inMemory(cwd), model: provider.getModel(),
  }));
  await session.bindExtensions({ mode: "print", onError: (error) => errors.push(error) });
  const run = async (code) => {
    provider.setResponses([
      fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);
    await session.prompt("Run the offline CLI script.");
    const result = session.messages.findLast((message) => message.role === "toolResult" && message.toolName === "codemode");
    assert.ok(result);
    assert.equal(result.isError, false, JSON.stringify(result.content));
    const output = result.content.map((item) => item.text ?? "").join("\n");
    const start = output.indexOf("Output:\n");
    assert.notEqual(start, -1, output);
    return { output: JSON.parse(output.slice(start + "Output:\n".length)), calls: result.details.calls };
  };
  return { cwd, provider, run, session };
}

test("native Codemode keeps CLI status, errors, exact small stdout, and artifact recovery separate", async (t) => {
  const f = await fixture(t);
  const { output, calls } = await f.run(`
    const changed = await tools.git({ args: ["diff", "--quiet"] });
    const badGit = await tools.git({
      args: ["-c", "alias.status-one-error=!echo 'error: cannot continue' >&2; exit 1", "status-one-error"],
    });
    const json = await tools.gh({ args: ["json"] });
    const auth = await tools.gh({ args: ["auth"] });
    const failed = await tools.gh({ args: ["large"] });
    const page = await tools.read({ path: failed.details.stdout.artifact, mode: "bytes", max_bytes: 6 });
    const missing = await tools.git({ args: ["status"], cwd: "missing" });
    const invalid = await Promise.allSettled([tools.gh({ args: [] })]);
    return {
      changed: [changed.is_error, changed.details.exit_code, changed.stdout_text],
      badGit: [badGit.is_error, badGit.details.exit_code, badGit.preview.includes("error:")],
      json: [json.is_error, json.details.exit_code, JSON.parse(json.stdout_text).number],
      auth: [auth.is_error, auth.details.ok, auth.details.exit_code],
      failed: [failed.is_error, failed.details.exit_code, failed.details.stdout.capture,
        failed.details.stdout.preview, "stdout_text" in failed, page.content, page.page.total_bytes],
      missing: [missing.is_error, missing.details.error.code, "process" in missing.details],
      invalid: invalid[0].status,
    };
  `);
  assert.deepEqual(output, {
    changed: [false, 1, ""], badGit: [true, 1, true], json: [false, 0, 7], auth: [true, true, 4],
    failed: [true, 7, "complete", "truncated", false, "saved\n", 12006],
    missing: [true, "INVALID_CWD", false], invalid: "rejected",
  });
  assert.equal(await readFile(join(f.cwd, "runs"), "utf8"), "once\n");
  assert.deepEqual(calls.map(({ name, status }) => [name, status]), [
    ["git", "ok"], ["git", "error"], ["gh", "ok"], ["gh", "error"], ["gh", "error"], ["read", "ok"],
    ["git", "error"], ["gh", "error"],
  ]);
});

test("native Codemode reports signals, deadlines, and spawn failures as structured outcomes", async (t) => {
  const f = await fixture(t);
  const { output, calls } = await f.run(`
    const signal = await tools.gh({ args: ["signal"] });
    const timeout = await tools.gh({ args: ["sleep"], timeout_seconds: 0.1 });
    return [signal, timeout].map((result) => [result.is_error, result.details.exit_code, result.details.signal,
      result.details.timed_out, result.details.stop_reason, result.details.cleanup]);
  `);
  assert.deepEqual(output, [
    [true, null, "SIGTERM", false, null, "complete"],
    [true, null, "SIGTERM", true, "timeout", "complete"],
  ]);
  assert.deepEqual(calls.map(({ status }) => status), ["error", "error"]);

  await writeFile(join(f.cwd, "bin", "gh"), "#!/missing/pi-gh-interpreter\n");
  const spawn = await f.run(`
    const failure = await tools.gh({ args: ["json"] });
    return [failure.is_error, failure.details.error.code, "process" in failure.details];
  `);
  assert.deepEqual(spawn.output, [true, "SPAWN_FAILED", false]);
  assert.equal(spawn.calls[0].status, "error");
});

test("native Codemode retains logs when only the JSON preview is too large", async (t) => {
  const f = await fixture(t);
  const { output } = await f.run(`
    const result = await tools.gh({ args: ["escaped"], max_output_bytes: 40960 });
    const path = result.details.artifact?.stderr_path;
    if (!path) throw new Error("missing stderr artifact");
    const page = await tools.read({ path, mode: "bytes", encoding: "base64", max_bytes: 2 });
    return { is_error: result.is_error, capture: result.details.stderr.capture, stream_preview: result.details.stderr.preview,
      preview_truncated: result.preview_truncated, bounded: JSON.stringify(result).length <= 48 * 1024,
      saved: [page.content, page.page.total_bytes] };
  `);
  assert.deepEqual(output, {
    is_error: false, capture: "complete", stream_preview: "complete", preview_truncated: true,
    bounded: true, saved: ["AAA=", 16000],
  });
});

test("a direct CLI call still sends framed text to the provider", async (t) => {
  const f = await fixture(t);
  let received;
  f.provider.setResponses([
    fauxAssistantMessage(fauxToolCall("gh", { args: ["auth"] }), { stopReason: "toolUse" }),
    (context) => {
      received = context.messages.findLast((message) => message.role === "toolResult" && message.toolName === "gh");
      return fauxAssistantMessage("done");
    },
  ]);
  await f.session.prompt("Run the offline CLI directly.");
  assert.ok(received);
  assert.equal(received.isError, true);
  assert.equal(received.content.length, 1);
  // This is the direct text protocol for a failed CLI process.
  assert.match(received.content[0].text,
    /^\[gh: exit_code=4; signal=none; timed_out=false; stop_reason=null; cleanup=complete; duration_ms=\d+\]\n\[stderr: capture=complete; preview=complete; captured_raw_bytes=15\]\nlogin required\n$/);
});
