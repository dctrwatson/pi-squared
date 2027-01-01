import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { createAgentFindTool, isComposableFindPathRecord, toSessionReadPath } from "../../extensions/agent-tools/search.ts";
import {
  assertStructured, execute, findTool, grepTool, nativeFd, nativeTest, removeArtifact, withDirectory, writeExecutable,
} from "./agent-tools-search-test-support.mjs";

test("search paths normalize to direct read inputs", async () => {
  await withDirectory(async (directory) => {
    const nested = join(directory, "nested");
    await mkdir(nested);
    const tool = findTool((searchRoot) => [join(searchRoot, "same.ts"), `${join(searchRoot, "folder")}/`]);

    const nestedResult = await execute(tool, { pattern: "*", path: "nested", limit: 10 }, directory);
    assert.equal(nestedResult.content[0].text, "nested/same.ts\nnested/folder/");

    const atResult = await execute(tool, { pattern: "*", path: "@nested", limit: 10 }, directory);
    assert.equal(atResult.content[0].text, "nested/same.ts\nnested/folder/");

    const rootResult = await execute(tool, { pattern: "*", limit: 10 }, directory);
    assert.equal(rootResult.content[0].text, "same.ts\nfolder/");
    assert.equal(toSessionReadPath(join(directory, "@source.ts"), directory, directory), "./@source.ts");
  });
});

test("find keeps outside results absolute", async () => {
  await withDirectory(async (directory) => {
    await withDirectory(async (outside) => {
      const tool = findTool((searchRoot) => [join(searchRoot, "result.ts")]);
      const result = await execute(tool, { pattern: "*", path: outside, limit: 10 }, directory);
      assert.equal(result.content[0].text, join(outside, "result.ts"));
    });
  });
});

test("small complete find output deletes its pre-created artifact", async () => {
  await withDirectory(async (directory) => {
    let artifact;
    const result = await execute(
      findTool(["one.ts"], (created) => { artifact = created; }),
      { pattern: "*", limit: 1 },
      directory,
    );
    assert.equal(result.content[0].text, "one.ts");
    assertStructured(findTool([]), result);
    assert.deepEqual(result.structuredContent.records, [{ path: "one.ts" }]);
    assert.deepEqual(result.details, {
      ok: true,
      tool: "find",
      result_count: 1,
      shown_count: 1,
      preview: "complete",
      capture: "complete",
      read_paths: ["one.ts"],
    });
    await assert.rejects(stat(artifact.directory), { code: "ENOENT" });
  });
});

test("find result limits retain complete plain-text artifacts", async () => {
  await withDirectory(async (directory) => {
    const result = await execute(
      findTool(["one.ts", "two.ts"]),
      { pattern: "*", limit: 1 },
      directory,
    );
    try {
      assert.match(result.content[0].text, /^one\.ts\n\n\[find: results=1\/2; preview=truncated; capture=complete; artifact=/);
      assert.equal(result.details.result_limit, 1);
      assertStructured(findTool([]), result);
      assert.deepEqual(result.structuredContent.records, [{ path: "one.ts" }]);
      assert.equal(result.structuredContent.artifact.path, result.details.artifact.path);
      assert.equal(result.details.artifact.capture, "complete");
      assert.equal(result.details.artifact.format, "text");
      assert.equal(await readFile(result.details.artifact.path, "utf8"), "one.ts\ntwo.ts");
      const metadata = JSON.parse(await readFile(result.details.artifact.metadata_path, "utf8"));
      assert.equal(metadata.capture, "complete");
      assert.equal(metadata.captured_records, 2);
      assert.equal((await stat(dirname(result.details.artifact.path))).mode & 0o777, 0o700);
      assert.equal((await stat(result.details.artifact.path)).mode & 0o777, 0o600);
    } finally {
      await removeArtifact(result.details);
    }
  });
});

test("find byte truncation retains every captured result", async () => {
  await withDirectory(async (directory) => {
    const nested = "n".repeat(200);
    const results = Array.from({ length: 1_000 }, (_, index) => `file-${String(index).padStart(4, "0")}.ts`);
    const result = await execute(findTool(results), { pattern: "*", path: nested, limit: 2_000 }, directory);
    try {
      assert.ok(Buffer.byteLength(result.content[0].text) <= 50 * 1024);
      assert.match(result.content[0].text, /\[find: results=\d+\/1000; preview=truncated; limit=50KiB; capture=complete; artifact=.*\/stdout\]$/);
      assert.equal(result.details.truncation.truncated, true);
      assertStructured(findTool([]), result);
      assert.ok(result.structuredContent.records.length <= result.details.shown_count);
      assert.equal(result.structuredContent.artifact.path, result.details.artifact.path);
      assert.equal(result.details.truncation.truncatedBy, "bytes");
      const artifactText = await readFile(result.details.artifact.path, "utf8");
      assert.match(artifactText, /file-0999\.ts$/);
      assert.equal(artifactText.split("\n").length, 1_000);
    } finally {
      await removeArtifact(result.details);
    }
  });
});

test("find bounds structured records and keeps recovery when text is complete", async () => {
  await withDirectory(async (directory) => {
    const results = Array.from({ length: 2_200 }, (_, index) => `file-${String(index).padStart(4, "0")}.ts`);
    const result = await execute(findTool(results), { pattern: "*", limit: 3_000 }, directory);
    try {
      assertStructured(findTool([]), result);
      assert.equal(result.details.preview, "complete");
      assert.equal(result.details.artifact, undefined);
      assert.equal(result.structuredContent.structured_truncated, true);
      assert.equal(result.structuredContent.structured_record_count, result.structuredContent.records.length);
      assert.ok(result.structuredContent.records.length < result.details.shown_count);
      assert.ok(result.structuredContent.artifact);
      assert.equal(result.structuredContent.artifact.capture, "complete");
      assert.equal((await readFile(result.structuredContent.artifact.path, "utf8")).split("\n").length, results.length);
      assert.equal(result.content[0].text, results.join("\n"));
    } finally {
      if (result.structuredContent.artifact) await rm(dirname(result.structuredContent.artifact.path), { recursive: true, force: true });
    }
  });
});

test("find marks line-protocol filename omissions as incomplete", async () => {
  await withDirectory(async (directory) => {
    const result = await execute(findTool(["normal.ts", " trailing "]), { pattern: "*" }, directory);
    try {
      assert.match(result.content[0].text, /^normal\.ts\n\n\[find: results=1\/1; preview=complete; capture=incomplete; counts=lower_bounds; artifact=/);
      assert.equal(result.details.capture, "incomplete");
      assertStructured(findTool([]), result);
      assert.equal(result.structuredContent.capture, "incomplete");
      assert.equal(result.details.artifact.capture, "incomplete");
      assert.equal(await readFile(result.details.artifact.path, "utf8"), "normal.ts");
    } finally {
      await removeArtifact(result.details);
    }
  });
});

test("find rejects invalid paths and documents plain-line boundaries", async () => {
  await withDirectory(async (directory) => {
    const tool = findTool([]);
    for (const inputPath of ["", "@", "bad\0path", 12]) {
      const result = await execute(tool, { pattern: "*", path: inputPath }, directory);
      assert.equal(result.details.ok, false);
      assert.equal(result.details.tool, "find");
      assert.equal(result.details.error.code, "INVALID_INPUT");
      assertStructured(tool, result);
      assert.deepEqual(result.structuredContent, result.details);
      assert.match(result.details.error.message, /path must/);
    }
  });
  assert.equal(isComposableFindPathRecord("normal name.ts"), true);
  assert.equal(isComposableFindPathRecord("line\nfeed"), false);
  assert.equal(isComposableFindPathRecord(" leading"), false);
  assert.equal(isComposableFindPathRecord("trailing "), false);
  assert.equal(isComposableFindPathRecord("trailing\r"), false);
});

nativeTest("grep normalizes directory, file, and outside paths", async () => {
  await withDirectory(async (directory) => {
    const nested = join(directory, "nested");
    await mkdir(nested);
    await writeFile(join(nested, "source.ts"), "before\nneedle\nafter\n", "utf8");
    const tool = grepTool();

    const directoryResult = await execute(
      tool,
      { pattern: "needle", path: "nested", literal: true, context: 1 },
      directory,
    );
    assert.equal(directoryResult.content[0].text, [
      "nested/source.ts",
      "1- before",
      "2: needle",
      "3- after",
    ].join("\n"));
    assert.deepEqual(directoryResult.details.read_paths, ["nested/source.ts"]);
    assertStructured(tool, directoryResult);
    assert.deepEqual(directoryResult.structuredContent.records, [
      { path: "nested/source.ts", line_number: 1, text: "before", match: false },
      { path: "nested/source.ts", line_number: 2, text: "needle", match: true },
      { path: "nested/source.ts", line_number: 3, text: "after", match: false },
    ]);

    const fileResult = await execute(
      tool,
      { pattern: "needle", path: "nested/source.ts", literal: true },
      directory,
    );
    assert.equal(fileResult.content[0].text, "nested/source.ts\n2: needle");
    assert.deepEqual(fileResult.details.read_paths, ["nested/source.ts"]);

    await withDirectory(async (outside) => {
      const outsideFile = join(outside, "outside.ts");
      await writeFile(outsideFile, "needle\n", "utf8");
      const outsideResult = await execute(tool, { pattern: "needle", path: outsideFile }, directory);
      assert.equal(outsideResult.content[0].text, `${outsideFile}\n1: needle`);
      assert.deepEqual(outsideResult.details.read_paths, [outsideFile]);
    });
  });
});

nativeTest("grep searches a file named dash in every mode, not standard input", async () => {
  await withDirectory(async (directory) => {
    await mkdir(join(directory, "sub"));
    const file = join(directory, "sub", "-");
    await writeFile(file, "needle\n");
    const tool = grepTool();
    for (const path of ["sub/-", file]) {
      for (const mode of ["content", "files", "count", "exists"]) {
        const result = await execute(tool, { pattern: "needle", path, mode }, directory);
        assertStructured(tool, result);
        assert.equal(result.details.ok, true);
        assert.equal(result.details.result_count, 1, `${mode}: ${path}`);
        if (mode === "exists") assert.equal(result.details.exists, true);
        else assert.deepEqual(result.details.read_paths, ["sub/-"]);
      }
    }
  });
});

test("grep rejects explicit FIFOs and their symlinks before starting a search", async () => {
  await withDirectory(async (directory) => {
    await mkdir(join(directory, "artifacts"));
    execFileSync("mkfifo", [join(directory, "artifacts", "fifo")]);
    await symlink("artifacts/fifo", join(directory, "link"));
    // A sentinel executable makes this test independent of rg availability.
    const executable = await writeExecutable(directory, "unexpected-rg", "touch started\nexit 1\n");
    const tool = grepTool({ executable });
    for (const path of ["artifacts/fifo", "link"]) {
      for (const mode of ["content", "files", "count", "exists"]) {
        const result = await execute(tool, { pattern: "needle", path, mode }, directory);
        assertStructured(tool, result);
        assert.equal(result.details.ok, false, `${mode}: ${path}`);
        assert.equal(result.details.error.code, "SEARCH_FAILED");
      }
    }
    await assert.rejects(stat(join(directory, "started")), { code: "ENOENT" });
  });
});

nativeTest("grep globs use the supplied directory and ignore leading dot-slash", async () => {
  await withDirectory(async (directory) => {
    const root = join(directory, "repo");
    await mkdir(join(root, "migrations", "main"), { recursive: true });
    await writeFile(join(root, "migrations", "main", "a.js"), "needle\n");
    await writeFile(join(root, "other.js"), "needle\n");
    await symlink(root, join(directory, "linked"));
    await symlink(join(root, "migrations", "main", "a.js"), join(directory, "linked.js"));
    const tool = grepTool();
    for (const searchPath of ["repo", "linked", root]) {
      for (const glob of ["migrations/main/*.js", "./migrations/main/*.js"]) {
        for (const mode of ["content", "files", "count", "exists"]) {
          const result = await execute(tool, { pattern: "needle", path: searchPath, glob, mode }, directory);
          assertStructured(tool, result);
          assert.equal(result.details.ok, true);
          assert.equal(result.details.result_count, 1, JSON.stringify({ searchPath, glob, mode }));
          if (mode === "exists") assert.equal(result.details.exists, true);
          else {
            const expectedPath = `${searchPath === "linked" ? "linked" : "repo"}/migrations/main/a.js`;
            assert.deepEqual(result.details.read_paths, [expectedPath]);
            assert.equal(await readFile(join(directory, expectedPath), "utf8"), "needle\n");
          }
        }
      }
    }
    for (const mode of ["content", "files", "count", "exists"]) {
      const result = await execute(tool, { pattern: "needle", path: "linked.js", mode }, directory);
      assert.equal(result.details.result_count, 1);
      if (mode !== "exists") assert.deepEqual(result.details.read_paths, ["linked.js"]);
    }
  });
});

for (const mode of ["content", "files", "count", "exists"]) {
  nativeTest(`grep ${mode} normalizes negated dot-slash globs and preserves slash anchoring`, async () => {
    await withDirectory(async (directory) => {
      const root = join(directory, "repo");
      await mkdir(join(root, "sub", "deep"), { recursive: true });
      const names = ["root.js", "sub/nested.js", "sub/deep/nested.js"];
      for (const name of names) await writeFile(join(root, name), `needle witness:${name}\n`);
      const tool = grepTool();
      for (const [glob, selected] of [
        ["*.js", names],
        ["./*.js", names],
        ["/*.js", ["root.js"]],
        ["!sub/**", ["root.js"]],
        ["!./sub/**", ["root.js"]],
        ["!././sub/**", ["root.js"]],
      ]) {
        if (mode === "exists") {
          for (const name of names) {
            const result = await execute(tool, {
              pattern: `witness:${name}`, path: "repo", literal: true, glob, mode,
            }, directory);
            assertStructured(tool, result);
            assert.equal(result.details.ok, true);
            assert.equal(result.details.exists, selected.includes(name), `${glob}: ${name}`);
          }
        } else {
          const result = await execute(tool, { pattern: "needle", path: "repo", glob, mode }, directory);
          assertStructured(tool, result);
          assert.equal(result.details.ok, true);
          assert.equal(result.details.capture, "complete");
          assert.equal(result.details.result_count, selected.length, glob);
          assert.deepEqual([...result.details.read_paths].sort(), selected.map((name) => `repo/${name}`).sort(), glob);
          if (mode === "count") assert.equal(result.details.total_matching_lines, selected.length, glob);
        }
      }
    });
  });
}

nativeTest("grep preview groups matches under one heading per file", async () => {
  await withDirectory(async (directory) => {
    await mkdir(join(directory, "nested"));
    await writeFile(join(directory, "nested", "a.ts"), "needle one\nneedle two\n", "utf8");
    await writeFile(join(directory, "nested", "b.ts"), "needle three\n", "utf8");
    const result = await execute(
      grepTool(),
      { pattern: "needle", path: "nested", literal: true, limit: 10 },
      directory,
    );
    assert.deepEqual(result.content[0].text.split("\n\n").sort(), [
      ["nested/a.ts", "1: needle one", "2: needle two"].join("\n"),
      ["nested/b.ts", "1: needle three"].join("\n"),
    ]);
    assert.equal(result.content[0].text.match(/nested\/a\.ts/g)?.length, 1);
    assert.equal(result.content[0].text.match(/nested\/b\.ts/g)?.length, 1);
    assert.deepEqual([...result.details.read_paths].sort(), ["nested/a.ts", "nested/b.ts"]);
  });
});

nativeTest("small complete grep output deletes its pre-created artifact", async () => {
  await withDirectory(async (directory) => {
    await writeFile(join(directory, "source.ts"), "needle\n", "utf8");
    let artifact;
    const tool = grepTool({ onArtifactCreated: (created) => { artifact = created; } });
    const result = await execute(tool, { pattern: "needle", literal: true }, directory);
    assert.equal(result.content[0].text, "source.ts\n1: needle");
    assert.deepEqual(result.details.read_paths, ["source.ts"]);
    assert.equal(result.details.artifact, undefined);
    await assert.rejects(stat(artifact.directory), { code: "ENOENT" });
  });
});

nativeTest("grep match limits retain omitted matches in a complete artifact", async () => {
  await withDirectory(async (directory) => {
    await mkdir(join(directory, "nested"));
    await writeFile(join(directory, "nested", "source.ts"), "needle one\nneedle two\n", "utf8");
    const result = await execute(
      grepTool(),
      { pattern: "needle", path: "nested", literal: true, limit: 1 },
      directory,
    );
    try {
      assert.match(result.content[0].text, /^nested\/source\.ts\n1: needle one\n\n\[grep: mode=content; matches=1\/2; preview=truncated; capture=complete; artifact=/);
      assert.equal(result.content[0].text.match(/nested\/source\.ts/g)?.length, 1);
      assert.equal(result.details.match_limit, 1);
      assertStructured(grepTool(), result);
      assert.equal(result.structuredContent.records.length, 1);
      assert.equal(result.structuredContent.artifact.path, result.details.artifact.path);
      assert.equal(result.details.artifact.capture, "complete");
      assert.equal(
        await readFile(result.details.artifact.path, "utf8"),
        "nested/source.ts:1: needle one\nnested/source.ts:2: needle two",
      );
    } finally {
      await removeArtifact(result.details);
    }
  });
});

nativeTest("grep long-line truncation exposes the complete line artifact", async () => {
  await withDirectory(async (directory) => {
    const longLine = `needle ${"x".repeat(700)}`;
    await writeFile(join(directory, "source.ts"), `${longLine}\n`, "utf8");
    const result = await execute(grepTool(), { pattern: "needle", literal: true }, directory);
    try {
      assert.match(result.content[0].text, /\[grep: mode=content; matches=1\/1; preview=truncated; lines_truncated=true; capture=complete; artifact=.*\/stdout\]$/);
      assert.equal(result.details.lines_truncated, true);
      assertStructured(grepTool(), result);
      assert.ok(result.structuredContent.records[0].text.length <= 515);
      assert.match(result.structuredContent.records[0].text, /\.\.\. \[truncated\]$/);
      assert.doesNotMatch(result.structuredContent.records[0].text, /x{600}/);
      assert.equal(result.details.artifact.capture, "complete");
      assert.equal(await readFile(result.details.artifact.path, "utf8"), `source.ts:1: ${longLine}`);
    } finally {
      await removeArtifact(result.details);
    }
  });
});

nativeTest("grep preserves matches and context with lone carriage returns", async () => {
  await withDirectory(async (directory) => {
    await writeFile(join(directory, "source.ts"), "before\rcontext\nneedle\rmatch\nafter\r\nneedle\r\n");
    const tool = grepTool();
    const result = await execute(tool, { pattern: "needle", context: 1, limit: 1 }, directory);
    try {
      assertStructured(tool, result);
      assert.equal(result.details.capture, "complete");
      assert.equal(result.details.result_count, 2);
      assert.equal(result.details.shown_count, 1);
      assert.deepEqual(result.structuredContent.records, [
        { path: "source.ts", line_number: 1, text: "before\rcontext", match: false },
        { path: "source.ts", line_number: 2, text: "needle\rmatch", match: true },
        { path: "source.ts", line_number: 3, text: "after", match: false },
      ]);
      // Direct text escapes CR; the LF-delimited artifact keeps the source bytes.
      assert.ok(result.content[0].text.startsWith("source.ts\n1- before␍context\n2: needle␍match\n3- after\n"));
      assert.equal(
        await readFile(result.details.artifact.path, "utf8"),
        "source.ts-1- before\rcontext\nsource.ts:2: needle\rmatch\nsource.ts-3- after\nsource.ts:4: needle",
      );
    } finally { await removeArtifact(result.details); }

    const atLimit = `needle\r${"x".repeat(493)}`;
    await writeFile(join(directory, "source.ts"), `${atLimit}\n`);
    const complete = await execute(tool, { pattern: "needle" }, directory);
    try {
      assert.equal(complete.details.preview, "complete");
      assert.equal(complete.structuredContent.lines_truncated, undefined);
      assert.equal(complete.structuredContent.records[0].text, atLimit);
      assert.equal(complete.details.artifact, undefined);
    } finally { await removeArtifact(complete.details); }
  });
});

nativeTest("grep byte truncation retains every captured match", async () => {
  await withDirectory(async (directory) => {
    const lines = Array.from({ length: 200 }, (_, index) => `needle-${String(index).padStart(3, "0")}-${"x".repeat(350)}`);
    await writeFile(join(directory, "source.ts"), `${lines.join("\n")}\n`, "utf8");
    const result = await execute(
      grepTool(),
      { pattern: "needle", literal: true, limit: 500 },
      directory,
    );
    try {
      assert.ok(Buffer.byteLength(result.content[0].text) <= 50 * 1024);
      assert.match(result.content[0].text, /\[grep: mode=content; matches=\d+\/200; preview=truncated; limit=50KiB; capture=complete; artifact=.*\/stdout\]$/);
      assert.equal(result.details.truncation.truncatedBy, "bytes");
      assertStructured(grepTool(), result);
      assert.ok(result.structuredContent.records.length <= result.details.shown_count);
      assert.equal(result.structuredContent.artifact.path, result.details.artifact.path);
      const artifactText = await readFile(result.details.artifact.path, "utf8");
      assert.match(artifactText, /source\.ts:200: needle-199-/);
      assert.equal(artifactText.split("\n").length, 200);
    } finally {
      await removeArtifact(result.details);
    }
  });
});

test("search wrappers expose snake_case schemas and rendering hooks", () => {
  const find = createAgentFindTool();
  const grep = grepTool();

  assert.equal(find.name, "find");
  assert.equal(grep.name, "grep");
  assert.equal(find.parameters.properties.limit.type, "integer");
  assert.equal(grep.parameters.properties.limit.type, "integer");
  assert.equal(grep.parameters.properties.ignore_case.type, "boolean");
  assert.equal("ignoreCase" in grep.parameters.properties, false);
  assert.equal(typeof find.renderCall, "function");
  assert.equal(typeof find.renderResult, "function");
  assert.equal(typeof grep.renderCall, "function");
  assert.equal(typeof grep.renderResult, "function");
});

test("search renderers retain truncation warnings from snake_case details", () => {
  const theme = { fg: (_color, text) => text, bold: (text) => text };
  const context = { lastComponent: undefined, showImages: false };
  const find = createAgentFindTool();
  const findResult = find.renderResult(
    {
      content: [{ type: "text", text: "one.ts" }],
      details: {
        ok: true,
        tool: "find",
        result_count: 2,
        shown_count: 1,
        preview: "truncated",
        capture: "complete",
        read_paths: ["one.ts"],
        result_limit: 1,
      },
    },
    { expanded: false, isPartial: false },
    theme,
    context,
  ).render(200).join("\n");
  assert.match(findResult, /Truncated: 1 results limit/);

  const grep = grepTool();
  const grepResult = grep.renderResult(
    {
      content: [{ type: "text", text: "source.ts\n1: needle" }],
      details: {
        ok: true,
        tool: "grep",
        mode: "content",
        result_count: 2,
        shown_count: 1,
        preview: "truncated",
        capture: "complete",
        read_paths: ["source.ts"],
        match_limit: 1,
        lines_truncated: true,
      },
    },
    { expanded: false, isPartial: false },
    theme,
    context,
  ).render(200).join("\n");
  assert.match(grepResult, /Truncated: 1 matches limit, some lines truncated/);
});

nativeTest("grep modes count matching lines and keep compact file output", async () => {
  await withDirectory(async (directory) => {
    await writeFile(join(directory, "a.ts"), "target target\nother\ntarget\n");
    await writeFile(join(directory, "b.ts"), "target\n");
    await writeFile(join(directory, "c.ts"), "other\n");
    const tool = grepTool();
    const content = await execute(tool, { pattern: "target" }, directory);
    assertStructured(tool, content);
    assert.equal(content.structuredContent.mode, "content");
    assert.equal(content.structuredContent.records.length, 3);
    assert.equal(content.details.mode, "content");
    assert.equal(content.details.result_count, 3);
    assert.equal(content.details.shown_count, 3);
    assert.deepEqual([...content.details.read_paths].sort(), ["a.ts", "b.ts"]);
    const files = await execute(tool, { pattern: "target", mode: "files" }, directory);
    assert.equal(files.content[0].text, "a.ts\nb.ts");
    assertStructured(tool, files);
    assert.deepEqual(files.structuredContent.records, [{ path: "a.ts" }, { path: "b.ts" }]);
    assert.equal(files.details.result_count, 2);
    assert.equal(files.details.artifact, undefined);
    const count = await execute(tool, { pattern: "target", mode: "count" }, directory);
    assert.equal(count.content[0].text, "2\ta.ts\n1\tb.ts\n\n[grep: mode=count; files=2/2; matching_lines=3; preview=complete; capture=complete]");
    assert.deepEqual(count.details.counts, [{ path: "a.ts", matching_lines: 2 }, { path: "b.ts", matching_lines: 1 }]);
    assertStructured(tool, count);
    assert.deepEqual(count.structuredContent.records, [{ path: "a.ts", matching_lines: 2 }, { path: "b.ts", matching_lines: 1 }]);
    assert.equal(count.structuredContent.total_matching_lines, 3);
    assert.equal(count.details.total_matching_lines, 3);
    assert.equal(count.details.captured_matching_lines, 3);
    assert.equal(count.details.artifact, undefined);
    const exists = await execute(tool, { pattern: "target", mode: "exists" }, directory);
    assert.equal(exists.content[0].text, "[grep: mode=exists; exists=true; termination=match; capture=complete]");
    assert.equal(exists.details.result_count, 1);
    assert.equal(exists.details.exists, true);
    assertStructured(tool, exists);
    assert.equal(exists.structuredContent.exists, true);
    assert.deepEqual(exists.structuredContent.records, []);
    assert.deepEqual(exists.details.read_paths, []);
    for (const mode of ["content", "files", "count", "exists"]) {
      const missing = await execute(tool, { pattern: "absent", mode }, directory);
      assert.equal(missing.details.ok, true);
      assertStructured(tool, missing);
      assert.equal(missing.details.mode, mode);
      assert.equal(missing.details.result_count, 0);
      if (mode === "count") {
        assert.equal(missing.details.total_matching_lines, 0);
        assert.deepEqual(missing.details.counts, []);
        assert.equal(missing.content[0].text, "[grep: mode=count; files=0/0; matching_lines=0; preview=complete; capture=complete]");
      } else if (mode === "exists") {
        assert.equal(missing.details.exists, false);
        assert.equal(missing.content[0].text, "[grep: mode=exists; exists=false; termination=eof; capture=complete]");
      } else assert.equal(missing.content[0].text, "No matches found");
    }
    const empty = await execute(tool, { pattern: "", mode: "count" }, directory);
    assert.equal(empty.details.total_matching_lines, 5);
  });
});

test("search validates modes, limits, context, unknown inputs, and optional nulls", async () => {
  await withDirectory(async (directory) => {
    const executable = await writeExecutable(directory, "no-match-rg", "exit 1\n");
    const grep = grepTool({ executable });
    const find = findTool([]);
    for (const [tool, invalid] of [
      [grep, { mode: "other" }], [grep, { mode: 1 }], [grep, { include_ignored: 1 }],
      [find, { include_ignored: "true" }], [grep, { surprise: null }], [find, { surprise: null }],
      [grep, { limit: 1.5 }], [find, { limit: 1.5 }], [grep, { context: 0.5 }],
      [grep, { mode: "exists", limit: 1 }],
      ...["files", "count", "exists"].map((mode) => [grep, { mode, context: 1 }]),
    ]) {
      const input = { pattern: "target", ...invalid };
      const original = structuredClone(input);
      assert.throws(() => tool.prepareArguments(input));
      const result = await execute(tool, input, directory);
      assert.equal(result.details.ok, false, JSON.stringify(input));
      assert.equal(result.details.error.code, "INVALID_INPUT");
      assert.deepEqual(input, original);
    }
    const nullable = { pattern: "target", mode: null, path: null, glob: null, literal: null, ignore_case: null, context: null, limit: null, include_ignored: null };
    const original = structuredClone(nullable);
    const prepared = grep.prepareArguments(nullable);
    assert.deepEqual(validateToolArguments(grep, { name: "grep", arguments: prepared }), { pattern: "target" });
    const result = await execute(grep, nullable, directory);
    assert.equal(result.details.ok, true);
    assert.equal(result.details.mode, "content");
    assert.deepEqual(nullable, original);
    for (const mode of ["files", "count", "exists"]) {
      const result = await execute(grep, { pattern: "target", mode, context: 0, limit: mode === "exists" ? null : undefined }, directory);
      assert.equal(result.details.ok, true);
    }
    for (const tool of [grep, createAgentFindTool({ executable: nativeFd ?? executable })]) {
      const result = await execute(tool, { pattern: "target", path: "absent" }, directory);
      assert.equal(result.details.ok, false);
      assert.equal(result.details.error.code, "SEARCH_FAILED");
    }
  });
});

nativeTest("grep preserves regex, literal, ignore_case, and glob semantics in every mode", async () => {
  await withDirectory(async (directory) => {
    await writeFile(join(directory, "a.ts"), "TARGET.foo\n");
    await writeFile(join(directory, "b.txt"), "targetXfoo\n");
    for (const mode of ["content", "files", "count", "exists"]) {
      const regex = await execute(grepTool(), { pattern: "target.foo", mode, ignore_case: true }, directory);
      assert.equal(regex.details.result_count, mode === "exists" ? 1 : 2);
      const literal = await execute(grepTool(), { pattern: "target.foo", mode, ignore_case: true, literal: true }, directory);
      assert.equal(literal.details.result_count, 1);
      const glob = await execute(grepTool(), { pattern: "target.foo", mode, ignore_case: true, glob: "*.ts" }, directory);
      assert.equal(glob.details.result_count, 1);
      const invalid = await execute(grepTool(), { pattern: "(", mode }, directory);
      assert.equal(invalid.details.ok, false);
      assert.equal(invalid.details.error.code, "INVALID_INPUT");
      const validLiteral = await execute(grepTool(), { pattern: "(", mode, literal: true }, directory);
      assert.equal(validLiteral.details.ok, true);
    }
  });
});

test("injected find receives exhaustive limits and the shared exclusion table", async () => {
  await withDirectory(async (directory) => {
    for (const include_ignored of [false, true]) {
      let captured;
      const tool = createAgentFindTool({ operations: {
        exists: () => true,
        glob: async (_pattern, _root, options) => { captured = options; return []; },
      } });
      const result = await execute(tool, { pattern: "*", include_ignored, limit: 1 }, directory);
      assert.equal(result.details.ok, true);
      assert.deepEqual(captured, { ignore: ["**/.git/**", ...(include_ignored ? [] : ["**/node_modules/**"])], limit: Number.MAX_SAFE_INTEGER });
    }
    const result = await execute(findTool(Array.from({ length: 101 }, (_, index) => `f${index}.ts`)), { pattern: "*" }, directory);
    try {
      assert.equal(result.details.result_count, 101);
      assert.equal(result.details.shown_count, 100);
      assert.equal(result.details.result_limit, 100);
      assert.equal((await readFile(result.details.artifact.path, "utf8")).split("\n").length, 101);
    } finally { await removeArtifact(result.details); }
  });
});

nativeTest("grep uses fixed 50-content and 100-files/count defaults", async () => {
  await withDirectory(async (directory) => {
    await Promise.all(Array.from({ length: 101 }, (_, index) => writeFile(join(directory, `f${String(index).padStart(3, "0")}.ts`), "target\n")));
    for (const mode of ["content", "files", "count"]) {
      const result = await execute(grepTool(), { pattern: "target", mode }, directory);
      try {
        assert.equal(result.details.result_count, 101);
        assert.equal(result.details.shown_count, mode === "content" ? 50 : 100);
        assert.equal(result.details.capture, "complete");
        assert.equal((await readFile(result.details.artifact.path, "utf8")).split("\n").length, 101);
        if (mode === "count") assert.equal(result.details.total_matching_lines, 101);
      } finally { await removeArtifact(result.details); }
    }
  });
});
test("files/count/exists use short text result renderers", () => {
  const theme = { fg: (_color, text) => text, bold: (text) => text };
  const ctx = { lastComponent: undefined, showImages: false };
  for (const mode of ["files", "count", "exists"]) {
    const text = mode === "files" ? "a.ts\nb.ts" : mode === "count" ? "2\ta.ts\n[grep: mode=count]" : "[grep: mode=exists; exists=true; termination=match; capture=complete]";
    const rendered = grepTool().renderResult({ content: [{ type: "text", text }], details: { ok: true, tool: "grep", mode } }, { expanded: false, isPartial: false }, theme, ctx).render(200).join("\n");
    assert.ok(rendered.includes(mode === "files" ? "a.ts" : `[grep: mode=${mode}`));
    assert.doesNotMatch(rendered, /matches limit|some lines truncated/);
  }
});

nativeTest("native unsupported names remain omitted while exists retains its witness", async () => {
  await withDirectory(async (directory) => {
    const names = ["line\nfeed.ts", "carriage\rreturn.ts", " leading.ts", "trailing.ts ", "\ufeffbom.ts"];
    for (const name of names) await writeFile(join(directory, name), "target\n");
    try {
      await writeFile(Buffer.concat([Buffer.from(directory + "/"), Buffer.from([255, 46, 116, 115])]), "target\n");
    } catch (error) {
      if (error.code !== "EILSEQ") throw error;
    }
    for (const mode of ["content", "files", "count"]) {
      const result = await execute(grepTool(), { pattern: "target", mode }, directory);
      try {
        assert.equal(result.details.ok, true, result.content[0].text);
        assert.equal(result.details.capture, "incomplete");
        assert.equal(result.details.result_count, 0);
        assert.deepEqual(result.details.read_paths, []);
        assert.match(result.content[0].text, /counts=lower_bounds/);
        assert.equal(await readFile(result.details.artifact.path, "utf8"), "");
        if (mode === "count") assert.equal(result.details.total_matching_lines, null);
      } finally { await removeArtifact(result.details); }
    }
    const exists = await execute(grepTool(), { pattern: "target", mode: "exists" }, directory);
    assert.equal(exists.details.exists, true);
    assert.equal(exists.details.capture, "complete");
  });
});
