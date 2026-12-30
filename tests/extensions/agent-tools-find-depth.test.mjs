import assert from "node:assert/strict";
import { accessSync, constants } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, resolve } from "node:path";
import test from "node:test";
import { Check } from "typebox/value";
import { createAgentFindTool } from "../../extensions/agent-tools/search.ts";

function findFd() {
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    for (const name of ["fd", "fdfind"]) {
      const candidate = resolve(directory, name);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch { /* Check the next candidate. */ }
    }
  }
}

const fd = findFd();

async function fixture(t) {
  const cwd = await mkdtemp(resolve(tmpdir(), "pi-find-depth-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return cwd;
}

async function find(tool, cwd, input) {
  return tool.execute("find-depth", { pattern: "*", ...input }, undefined, undefined, { cwd });
}

function assertPaths(result, expected) {
  assert.equal(result.details.ok, true, result.content[0].text);
  assert.equal(result.details.capture, "complete");
  assert.equal(result.details.result_count, expected.length);
  assert.deepEqual([...result.details.read_paths].sort(), expected.toSorted());
  assert.deepEqual(result.structuredContent.records.map(({ path }) => path).sort(), expected.toSorted());
}

test("find bounds fd searches relative to path and preserves ignore rules", { skip: !fd && "fd is not installed" }, async (t) => {
  const cwd = await fixture(t);
  const root = resolve(cwd, "project");
  for (const [name, contents] of [
    [".gitignore", "ignored.ts\n"], ["ignored.ts", ""], ["top.ts", ""], ["folder/nested.ts", ""],
    ["folder/deep/bottom.ts", ""], ["node_modules/package.ts", ""], [".git/private.ts", ""],
  ]) {
    const file = resolve(root, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, contents);
  }
  const tool = createAgentFindTool({ executable: fd });
  const first = ["project/.gitignore", "project/folder/", "project/top.ts"];
  const second = [...first, "project/folder/nested.ts", "project/folder/deep/"];
  assertPaths(await find(tool, cwd, { path: "@project", max_depth: 1 }), first);
  assertPaths(await find(tool, cwd, { path: "project", max_depth: 2 }), second);
  assertPaths(await find(tool, cwd, { path: "project", max_depth: 2, include_ignored: true }), [
    ...second, "project/ignored.ts", "project/node_modules/", "project/node_modules/package.ts",
  ]);
  for (const optional of [{}, { max_depth: null }]) {
    assertPaths(await find(tool, cwd, { path: "project", ...optional }), [...second, "project/folder/deep/bottom.ts"]);
  }
});

test("find does not visit a directory at the depth limit", { skip: (!fd || process.getuid() === 0) && "requires fd and an unprivileged user" }, async (t) => {
  const cwd = await fixture(t);
  const boundary = resolve(cwd, "boundary");
  await mkdir(boundary);
  await writeFile(resolve(boundary, "child"), "");
  await chmod(boundary, 0o000);
  try {
    const tool = createAgentFindTool({ executable: fd });
    assertPaths(await find(tool, cwd, { max_depth: 1 }), ["boundary/"]);
    const unlimited = await find(tool, cwd, {});
    try {
      assert.notEqual(unlimited.details.capture, "complete");
    } finally {
      if (unlimited.details.artifact) await rm(dirname(unlimited.details.artifact.path), { recursive: true, force: true });
    }
  } finally {
    await chmod(boundary, 0o700);
  }
});

test("find passes the depth to custom operations and excludes results past the limit", async (t) => {
  const cwd = await fixture(t);
  let globCall;
  const tool = createAgentFindTool({ operations: {
    exists: () => true,
    glob(pattern, root, options) {
      globCall = { pattern, root, options };
      return ["top.ts", resolve(root, "folder") + "/", "folder/nested.ts", resolve(root, "folder/deep/bottom.ts")];
    },
  } });
  assertPaths(await find(tool, cwd, { path: "project", max_depth: 1 }), ["project/top.ts", "project/folder/"]);
  assert.deepEqual(globCall, {
    pattern: "*", root: resolve(cwd, "project"),
    options: { ignore: ["**/.git/**", "**/node_modules/**"], limit: Number.MAX_SAFE_INTEGER, maxDepth: 1 },
  });
  const unlimited = ["project/top.ts", "project/folder/", "project/folder/nested.ts", "project/folder/deep/bottom.ts"];
  for (const optional of [{}, { max_depth: null }]) {
    assertPaths(await find(tool, cwd, { path: "project", ...optional }), unlimited);
    assert.equal(Object.hasOwn(globCall.options, "maxDepth"), false);
  }
});

test("find rejects invalid depth before search and removes explicit null during preparation", async (t) => {
  const cwd = await fixture(t);
  const tool = createAgentFindTool({ onArtifactCreated: () => assert.fail("Invalid input started a search") });
  for (const max_depth of [0, -1, 1.5, "2", true, {}, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    const input = { pattern: "*", max_depth };
    assert.equal(Check(tool.parameters, input), false);
    assert.throws(() => tool.prepareArguments(input));
    const result = await find(tool, cwd, input);
    assert.equal(result.details.error?.code, "INVALID_INPUT");
    assert.deepEqual(result.structuredContent, result.details);
  }
  assert.deepEqual(tool.prepareArguments({ pattern: "*", max_depth: null }), { pattern: "*" });
  for (const max_depth of [1, Number.MAX_SAFE_INTEGER]) {
    const input = { pattern: "*", max_depth };
    assert.equal(Check(tool.parameters, input), true);
    assert.deepEqual(tool.prepareArguments(input), input);
  }
});
