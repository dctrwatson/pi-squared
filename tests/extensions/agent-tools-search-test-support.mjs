import test from "node:test";
import assert from "node:assert/strict";
import { accessSync, constants } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { Check } from "typebox/value";
import { createAgentFindTool, createAgentGrepTool } from "../../extensions/agent-tools/search.ts";

function nativeExecutable(names) {
  for (const entry of (process.env.PATH ?? "").split(delimiter)) {
    for (const name of names) {
      const executable = join(entry || ".", name);
      try {
        accessSync(executable, constants.X_OK);
        return executable;
      } catch { /* Check the next PATH entry. */ }
    }
  }
}

export const nativeRg = nativeExecutable(["rg"]);
export const nativeFd = nativeExecutable(["fd", "fdfind"]);

export function grepTool(options = {}) {
  return createAgentGrepTool({ executable: nativeRg ?? "/missing/offline-rg", ...options });
}

export function nativeTest(name, callback) {
  return test(name, { skip: !nativeRg && "rg is not installed" }, callback);
}

export function context(cwd) {
  return {
    cwd,
    model: { provider: "openai-codex", id: "test-model" },
    thinkingLevel: "off",
    sessionManager: {
      getSessionId: () => "session-id",
      getSessionFile: () => undefined,
    },
  };
}

export async function execute(tool, input, cwd) {
  return tool.execute("tool-call", input, undefined, undefined, context(cwd));
}

export function assertStructured(tool, result) {
  assert.ok(tool.outputSchema, `${tool.name} output schema`);
  assert.ok(result.structuredContent, `${tool.name} structured result`);
  assert.equal(Check(tool.outputSchema, result.structuredContent), true, JSON.stringify(result.structuredContent));
  assert.ok(Buffer.byteLength(JSON.stringify(result.structuredContent)) <= 48 * 1024);
}

export async function withDirectory(callback) {
  const directory = await mkdtemp(join(tmpdir(), "pi-agent-search-test-"));
  try {
    return await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export function findTool(results, onArtifactCreated) {
  return createAgentFindTool({
    onArtifactCreated,
    operations: {
      exists: () => true,
      glob: async (_pattern, searchRoot) => typeof results === "function" ? results(searchRoot) : results,
    },
  });
}

export async function removeArtifact(details) {
  if (details?.artifact) await rm(dirname(details.artifact.path), { recursive: true, force: true });
}

export async function writeExecutable(directory, name, source) {
  const executable = join(directory, name);
  await writeFile(executable, `#!/usr/bin/env bash\n${source}`, "utf8");
  await chmod(executable, 0o700);
  return executable;
}
