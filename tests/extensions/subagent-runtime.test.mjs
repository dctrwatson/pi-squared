import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const personasModule = await import("../../extensions/subagents/personas.ts");
const subagentsModule = await import("../../extensions/subagents/index.ts");

async function writePersona(directory, name, frontmatter, body = "Inspect the requested scope.") {
  await writeFile(join(directory, `${name}.md`), `---\n${frontmatter}\n---\n${body}\n`);
}

test("Pi persona discovery validates models, thinking, and explicit built-in extension references", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-persona-resources-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "trusted.ts"), "export default function () {}\n");
  await writePersona(root, "default", "name: default\ndescription: Inspect local evidence");
  await writePersona(root, "permissive", "name: permissive\ndescription: 42\nunknown-pi-key: allowed");
  await writePersona(root, "builtins", `name: builtins
extension: builtin:codemode
extensions:
  - builtin:tool-search
  - ./trusted.ts
  - builtin:codemode
  - ./trusted.ts`);
  await writePersona(root, "all-builtins", `name: all-builtins
extensions:
  - builtin:codemode
  - builtin:tool-search
  - builtin:mcp
  - builtin:llama.cpp`);
  for (const [name, field] of [
    ["bad-model", "model: 42"],
    ["bad-thinking", "thinking: extreme"],
    ["bad-builtin", "extensions: builtin:codemode-extra"],
    ["bad-case", "extensions: builtin:Codemode"],
    ["empty-builtin", "extensions: \"builtin:\""],
    ["bad-profile", "preferred-profile: deep"],
    ["bad-lifetime", "preferred-lifetime: one-shot"],
  ]) {
    await writePersona(root, name, `name: ${name}\n${field}`);
  }
  const discovery = personasModule.loadSubagentPersonas(root);
  assert.deepEqual(discovery.personas.map(({ name }) => name), ["all-builtins", "builtins", "default", "permissive"]);
  const byName = (name) => discovery.personas.find((persona) => persona.name === name);
  assert.equal(byName("default").systemPrompt, "Inspect the requested scope.");
  assert.equal(byName("permissive").description, "Run the permissive subagent persona");
  assert.deepEqual(byName("builtins").extensions, ["builtin:codemode", "builtin:tool-search", join(root, "trusted.ts")]);
  assert.deepEqual(byName("all-builtins").extensions, ["builtin:codemode", "builtin:tool-search", "builtin:mcp", "builtin:llama.cpp"]);
  for (const [name, message] of [
    ["bad-model", /model must be a non-empty string/],
    ["bad-thinking", /invalid thinking/],
    ["bad-builtin", /unsupported built-in extension/],
    ["bad-case", /unsupported built-in extension/],
    ["empty-builtin", /unsupported built-in extension/],
    ["bad-profile", /preferred-profile/],
    ["bad-lifetime", /preferred-lifetime/],
  ]) {
    assert.ok(discovery.diagnostics.some((messageText) => messageText.includes(name) && message.test(messageText)), name);
  }
});

test("Pi child extensions stay explicit and retain normal tool selection", () => {
  const persona = {
    name: "codemode-scout",
    description: "Inspect a bounded task",
    systemPrompt: "Inspect the requested scope.",
    extensions: ["builtin:codemode", "/personas/extensions/trusted.ts", "builtin:tool-search"],
    skills: [],
    filePath: "/personas/codemode-scout.md",
  };
  const args = personasModule.buildSubagentProcessArgs({ mode: "fresh", persona });
  const extensions = args.flatMap((value, index) => value === "--extension" ? [args[index + 1]] : []);
  assert.equal(args.includes("--no-extensions"), true);
  assert.deepEqual(extensions, [...personasModule.SUBAGENT_EXTENSION_PATHS, ...persona.extensions]);
  assert.equal(args.includes("--tools"), false);
  assert.ok(extensions.some((path) => path.endsWith("/child-support.ts")));
});

test("Pi persona model and thinking defaults apply only when a process starts", () => {
  const persona = {
    name: "scout", description: "Inspect local code", systemPrompt: "Inspect the requested scope.",
    model: "openai-codex/gpt-test-small", thinking: "high", extensions: [], skills: [], filePath: "/personas/scout.md",
  };
  const created = personasModule.buildSubagentProcessArgs({ mode: "fresh", persona });
  assert.deepEqual(created.slice(created.indexOf("--model"), created.indexOf("--model") + 2), ["--model", persona.model]);
  assert.deepEqual(created.slice(created.indexOf("--thinking"), created.indexOf("--thinking") + 2), ["--thinking", "high"]);
  const explicit = personasModule.buildSubagentProcessArgs({ mode: "fresh", persona, model: "test/override", thinking: "xhigh" });
  assert.deepEqual(explicit.slice(explicit.indexOf("--model"), explicit.indexOf("--model") + 2), ["--model", "test/override"]);
  assert.deepEqual(explicit.slice(explicit.indexOf("--thinking"), explicit.indexOf("--thinking") + 2), ["--thinking", "xhigh"]);
  const restored = personasModule.buildSubagentProcessArgs({
    mode: "fresh", sessionFile: "/sessions/scout.jsonl", persona, model: "test/override", thinking: "xhigh",
  });
  assert.equal(restored.includes("--model"), false);
  assert.equal(restored.includes("--thinking"), false);
});

test("the lifecycle tool has no runtime selection and rejects removed action fields", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-tool-interface-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const personas = join(root, "personas");
  await mkdir(personas);
  await writePersona(personas, "scout", "name: scout\ndescription: Inspect local code");
  const tools = new Map();
  const events = new Map();
  subagentsModule.default({
    appendEntry() {}, getThinkingLevel() { return "off"; },
    on(name, handler) { events.set(name, handler); },
    registerCommand() {}, registerShortcut() {}, registerEntryRenderer() {}, registerTool(tool) { tools.set(tool.name, tool); },
  }, { personaDirectory: personas });
  const context = {
    cwd: root, scopedModels: [], sessionManager: {
      getSessionId: () => "pi-tool-parent", getSessionFile: () => undefined, getBranch: () => [],
    },
  };
  events.get("session_start")({}, context);
  const tool = tools.get("subagent");
  assert.equal(tool.parameters.properties.runtime, undefined);
  assert.deepEqual(tool.parameters.properties.action.enum, ["create", "list", "prompt", "wait", "send", "cancel", "status", "inspect", "stop", "report", "help"]);
  const invalid = await tool.execute("invalid-runtime", { action: "create", persona: "scout", runtime: "pi" }, undefined, undefined, context);
  assert.equal(invalid.details.ok, false);
  assert.equal(invalid.details.error.code, "INVALID_INPUT");
  const created = await tool.execute("dormant", { action: "create", persona: "scout", purpose: "Inspect local code" }, undefined, undefined, context);
  assert.equal(created.details.ok, true);
  assert.equal(created.details.subagent.status, "dormant");
  assert.equal(created.details.subagent.lifetime, "task");
  await events.get("session_shutdown")?.({}, context);
});
