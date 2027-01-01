import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, open, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createAgentFindTool } from "../../extensions/agent-tools/search.ts";
import {
  assertStructured, context, execute, grepTool, nativeTest, removeArtifact, withDirectory, writeExecutable,
} from "./agent-tools-search-test-support.mjs";

async function nodeExecutable(directory, name, source) {
  const script = join(directory, `${name}.mjs`);
  await writeFile(script, `#!/usr/bin/env node\n${source}`, { mode: 0o700 });
  return script;
}

test("grep bounds JSON-escaped structured text", async () => {
  await withDirectory(async (directory) => {
    const events = Array.from({ length: 100 }, (_, index) => JSON.stringify({
      type: "match",
      data: {
        path: { text: `file-${String(index).padStart(3, "0")}.ts` },
        lines: { text: `needle${"\u0001".repeat(90)}\n` },
        line_number: 1,
      },
    })).join("\n") + "\n";
    const executable = await nodeExecutable(directory, "escaped-rg", `process.stdout.write(${JSON.stringify(events)});\n`);
    const result = await execute(grepTool({ executable }), { pattern: "needle", limit: 100 }, directory);
    try {
      assertStructured(grepTool({ executable }), result);
      assert.equal(result.details.preview, "complete");
      assert.equal(result.details.artifact, undefined);
      assert.equal(result.structuredContent.structured_truncated, true);
      assert.ok(result.structuredContent.records.length < 100);
      assert.ok(Buffer.byteLength(JSON.stringify(result.structuredContent)) <= 48 * 1024);
      assert.ok(result.structuredContent.artifact);
    } finally {
      if (result.structuredContent.artifact) await rm(dirname(result.structuredContent.artifact.path), { recursive: true, force: true });
    }
  });
});

nativeTest("grep streams context from files larger than the capture bound at an exact match limit", async () => {
  await withDirectory(async (directory) => {
    const file = await open(join(directory, "large.txt"), "w");
    const chunk = "unmatched line\n".repeat(8192);
    const chunks = 600;
    try {
      for (let index = 0; index < chunks; index += 1) await file.write(chunk);
      await file.write("before\nneedle\nafter\n");
    } finally { await file.close(); }
    assert.ok((await stat(join(directory, "large.txt"))).size > 64 * 1024 * 1024);
    const tool = grepTool();
    const result = await execute(tool, { pattern: "needle", path: "large.txt", context: 1, limit: 1 }, directory);
    assertStructured(tool, result);
    assert.equal(result.details.capture, "complete");
    assert.equal(result.details.preview, "complete");
    assert.equal(result.details.match_limit, undefined);
    assert.equal(result.details.artifact, undefined);
    assert.equal(result.details.result_count, 1);
    const firstLine = chunks * 8192 + 1;
    assert.deepEqual(result.structuredContent.records, [
      { path: "large.txt", line_number: firstLine, text: "before", match: false },
      { path: "large.txt", line_number: firstLine + 1, text: "needle", match: true },
      { path: "large.txt", line_number: firstLine + 2, text: "after", match: false },
    ]);
  });
});

test("grep requests native content output from rg", async () => {
  await withDirectory(async (directory) => {
    const executable = await writeExecutable(
      directory,
      "args-rg",
      "printf '%s\\n' \"$@\" > \"${0%/*}/rg-args\"\nexit 1\n",
    );
    const result = await execute(grepTool({ executable }), { pattern: "needle" }, directory);
    assert.equal(result.details.ok, true);
    assert.equal(result.details.result_count, 0);
    const args = (await readFile(join(directory, "rg-args"), "utf8")).split("\n");
    assert.ok(args.includes("--json"));
    assert.ok(args.includes("--line-number"));
    assert.ok(args.includes("--no-config"));
    assert.ok(!args.includes("--heading"));
  });
});

test("grep reports the native cause of an invalid regular expression", async () => {
  await withDirectory(async (directory) => {
    const executable = await writeExecutable(
      directory,
      "invalid-regex-rg",
      "printf '%s\\n' 'rg: regex parse error:' >&2\nprintf '%s\\n' '    (?:prepareArguments()' >&2\nprintf '%s\\n' '    ^' >&2\nprintf '%s\\n' 'error: unclosed group' >&2\nexit 2\n",
    );
    const result = await execute(
      grepTool({ executable }),
      { pattern: "(?:prepareArguments()" },
      directory,
    );
    assert.equal(result.details.ok, false);
    assert.equal(result.details.tool, "grep");
    assert.equal(result.details.error.code, "INVALID_INPUT");
    assertStructured(grepTool({ executable }), result);
    assert.deepEqual(result.structuredContent, result.details);
    assert.ok(result.details.error.message.includes("unclosed group"));
    assert.equal(result.content[0].text, `[grep error: INVALID_INPUT; ${result.details.error.message}]`);
  });
});

test("find retains records captured before an fd failure", async () => {
  await withDirectory(async (directory) => {
    const executable = await writeExecutable(directory, "fake-fd", "printf 'one.ts\\0'\nprintf 'walk failed' >&2\nexit 2\n");
    const result = await execute(createAgentFindTool({ executable }), { pattern: "*" }, directory);
    try {
      assert.match(result.content[0].text, /^one\.ts\n\n\[find: results=1\/1; preview=complete; capture=incomplete; counts=lower_bounds; artifact=/);
      assertStructured(createAgentFindTool({ executable }), result);
      assert.equal(result.structuredContent.capture, "incomplete");
      assert.equal(result.details.capture, "incomplete");
      assert.equal(await readFile(result.details.artifact.path, "utf8"), "one.ts");
      const metadata = JSON.parse(await readFile(result.details.artifact.metadata_path, "utf8"));
      assert.match(metadata.capture_error, /walk failed/);
    } finally {
      await removeArtifact(result.details);
    }
  });
});

test("find does not report complete results when fd reports a walk error with exit zero", async () => {
  await withDirectory(async (directory) => {
    for (const useful of [true, false]) {
      const record = useful ? "printf 'visible.ts\\0'\n" : "";
      const executable = await writeExecutable(directory, "warn-fd", `${record}
case " $* " in
  *' --show-errors '*) printf '[fd error]: build/artifacts: Permission denied (os error 13)\\n' >&2 ;;
esac
exit 0
`);
      const tool = createAgentFindTool({ executable });
      const result = await execute(tool, { pattern: "*.ts" }, directory);
      try {
        assertStructured(tool, result);
        assert.equal(result.details.ok, useful);
        if (useful) {
          assert.equal(result.details.capture, "incomplete");
          assert.equal(result.structuredContent.capture, "incomplete");
          assert.equal(await readFile(result.details.artifact.path, "utf8"), "visible.ts");
          const metadata = JSON.parse(await readFile(result.details.artifact.metadata_path, "utf8"));
          assert.match(metadata.capture_error, /Permission denied/);
        } else {
          assert.equal(result.details.error.code, "SEARCH_FAILED");
          assert.match(result.details.error.message, /Permission denied/);
        }
      } finally { await removeArtifact(result.details); }
    }
  });
});

test("grep retains matches captured before an rg failure", async () => {
  await withDirectory(async (directory) => {
    const event = JSON.stringify({
      type: "match",
      data: { path: { text: "source.ts" }, lines: { text: "needle\n" }, line_number: 1 },
    });
    const executable = await writeExecutable(
      directory,
      "fake-rg",
      `printf '%s\\n' '${event}'\nprintf 'read failed' >&2\nexit 2\n`,
    );
    const result = await execute(grepTool({ executable }), { pattern: "needle" }, directory);
    try {
      assert.match(result.content[0].text, /^source\.ts\n1: needle\n\n\[grep: mode=content; matches=1\/1; preview=complete; capture=incomplete; counts=lower_bounds; artifact=/);
      assert.equal(result.details.capture, "incomplete");
      assertStructured(grepTool({ executable }), result);
      assert.equal(result.structuredContent.capture, "incomplete");
      assert.equal(await readFile(result.details.artifact.path, "utf8"), "source.ts:1: needle");
      const metadata = JSON.parse(await readFile(result.details.artifact.metadata_path, "utf8"));
      assert.match(metadata.capture_error, /read failed/);
    } finally {
      await removeArtifact(result.details);
    }
  });
});

test("grep rejects malformed protocol without useful records", async () => {
  await withDirectory(async (directory) => {
    let artifact;
    const executable = await writeExecutable(directory, "bad-rg", "printf 'null\\n'\n");
    const result = await execute(grepTool({ executable, onArtifactCreated: (created) => { artifact = created; } }), { pattern: "needle" }, directory);
    assert.equal(result.details.ok, false);
    assert.equal(result.details.error.code, "SEARCH_FAILED");
    assertStructured(grepTool({ executable }), result);
    assert.match(result.details.error.message, /Malformed search protocol/);
    await assert.rejects(stat(artifact.directory), { code: "ENOENT" });
  });
});

test("grep cancellation waits for the child and removes its artifact", async () => {
  await withDirectory(async (directory) => {
    const executable = await writeExecutable(directory, "slow-rg", "trap 'exit 0' TERM\nsleep 10\n");
    const controller = new AbortController();
    let artifact;
    const tool = grepTool({
      executable,
      onArtifactCreated: (created) => {
        artifact = created;
        controller.abort();
      },
    });
    const result = await tool.execute("tool-call", { pattern: "needle" }, controller.signal, undefined, context(directory));
    assert.equal(result.details.ok, false);
    assert.equal(result.details.tool, "grep");
    assert.equal(result.details.error.code, "CANCELLED");
    assertStructured(tool, result);
    await assert.rejects(stat(artifact.directory), { code: "ENOENT" });
  });
});

test("grep files/count use native flags, root-relative targets, and complete artifacts", async () => {
  await withDirectory(async (directory) => {
    await mkdir(join(directory, "nested"));
    await writeFile(join(directory, "nested", "explicit.ts"), "target\n");
    for (const mode of ["files", "count"]) {
      const wire = mode === "files" ? "b.ts\\x00a.ts\\x00./a.ts\\x00" : "b.ts\\x001\\na.ts\\x002\\n";
      const executable = await writeExecutable(directory, `args-${mode}`, `printf '%s\\n' "$PWD" > "\${0%/*}/cwd-${mode}"\nprintf '%s\\n' "$@" > "\${0%/*}/args-${mode}.txt"\nprintf '${wire}'\n`);
      const result = await execute(grepTool({ executable }), { pattern: "target", mode, path: "nested", glob: "*.ts", literal: true, ignore_case: true, limit: 1 }, directory);
      try {
        assert.equal(result.details.result_count, 2);
        assert.equal(result.details.shown_count, 1);
        assert.equal(result.details.capture, "complete");
        assert.equal(result.details.preview, "truncated");
        assert.deepEqual(result.details.read_paths, ["nested/a.ts"]);
        assert.match(result.content[0].text, new RegExp(`mode=${mode}; files=1/2;`));
        assert.equal(await readFile(result.details.artifact.path, "utf8"), mode === "files" ? "nested/a.ts\nnested/b.ts" : "2\tnested/a.ts\n1\tnested/b.ts");
        if (mode === "count") {
          assert.equal(result.details.total_matching_lines, 3);
          assert.deepEqual(result.details.counts, [{ path: "nested/a.ts", matching_lines: 2 }]);
        }
        const args = (await readFile(join(directory, `args-${mode}.txt`), "utf8")).trimEnd().split("\n");
        assert.ok(args.includes(mode === "files" ? "--files-with-matches" : "--count"));
        assert.ok(args.includes("--null"));
        assert.ok(args.includes("--with-filename"));
        assert.ok(args.includes("--no-config"));
        assert.ok(args.includes("--ignore-case"));
        assert.ok(args.includes("--fixed-strings"));
        assert.ok(!args.includes("--json"));
        assert.ok(!args.includes("--max-count"));
        assert.deepEqual(args.slice(args.indexOf("--glob"), args.indexOf("--")), ["--glob", "*.ts", "--glob", "!**/.git/**", "--glob", "!**/node_modules/**"]);
        assert.deepEqual(args.slice(-3), ["--", "target", "."]);
        assert.equal((await readFile(join(directory, `cwd-${mode}`), "utf8")).trimEnd(), await realpath(join(directory, "nested")));
      } finally { await removeArtifact(result.details); }
      const explicit = await execute(grepTool({ executable }), { pattern: "target", mode, path: "nested/explicit.ts", include_ignored: true }, directory);
      try {
        const args = (await readFile(join(directory, `args-${mode}.txt`), "utf8")).trimEnd().split("\n");
        assert.ok(!args.includes("--glob"));
        assert.ok(args.includes("--no-ignore"));
        assert.deepEqual(args.slice(-3), ["--", "target", "explicit.ts"]);
      } finally { await removeArtifact(explicit.details); }
    }
  });
});

test("count parses split NUL records and colons in paths", async () => {
  await withDirectory(async (directory) => {
    const executable = await writeExecutable(directory, "split-count", "printf 'a:part.ts\\x00'\nsleep 0.03\nprintf '2\\n'\nprintf 'a.ts\\x00'\nsleep 0.03\nprintf '1\\n'\n");
    const result = await execute(grepTool({ executable }), { pattern: "target", mode: "count" }, directory);
    assert.equal(result.details.total_matching_lines, 3);
    assert.deepEqual(result.details.counts, [{ path: "a.ts", matching_lines: 1 }, { path: "a:part.ts", matching_lines: 2 }]);
    assert.match(result.content[0].text, /^1\ta\.ts\n2\ta:part\.ts\n/);
  });
});

test("files parse split UTF-8 paths and deduplicate normalized paths", async () => {
  await withDirectory(async (directory) => {
    const executable = await writeExecutable(directory, "split-files", "printf 'z.ts\\x00caf\\303'\nsleep 0.03\nprintf '\\251.ts\\x00./z.ts\\x00'\n");
    const result = await execute(grepTool({ executable }), { pattern: "target", mode: "files" }, directory);
    assert.equal(result.details.result_count, 2);
    assert.equal(result.content[0].text, "café.ts\nz.ts");
  });
});

test("count rejects malformed numeric and duplicate records without exact totals", async () => {
  await withDirectory(async (directory) => {
    for (const bad of ["x", "-1", "1.2", "9007199254740992", "", "0", "1\\r", "\\262"]) {
      for (const useful of [false, true]) {
        const prefix = useful ? "printf 'good.ts\\x002\\n'\n" : "";
        const executable = await writeExecutable(directory, "bad-count", `${prefix}printf 'bad.ts\\x00${bad}\\n'\n`);
        const result = await execute(grepTool({ executable }), { pattern: "target", mode: "count" }, directory);
        try {
          if (!useful) {
            assert.equal(result.details.ok, false, bad);
            assert.equal(result.details.error.code, "SEARCH_FAILED");
          } else {
            assert.equal(result.details.ok, true, bad);
            assert.equal(result.details.capture, "incomplete");
            assert.equal(result.details.total_matching_lines, null);
            assert.equal(result.details.captured_matching_lines, 2);
            assert.match(result.content[0].text, /matching_lines=unknown; captured_matching_lines=2;/);
            assert.match(result.content[0].text, /counts=lower_bounds;/);
            assert.match(result.content[0].text, /search_error=Malformed search protocol:/);
            assert.equal(await readFile(result.details.artifact.path, "utf8"), "2\tgood.ts");
          }
        } finally { await removeArtifact(result.details); }
      }
    }
    for (const wire of ["a.ts\\x002\\n./a.ts\\x003\\n", "a.ts\\x009007199254740991\\nb.ts\\x001\\n"]) {
      const executable = await writeExecutable(directory, "duplicate-count", `printf '${wire}'\n`);
      const result = await execute(grepTool({ executable }), { pattern: "target", mode: "count" }, directory);
      try {
        assert.equal(result.details.capture, "incomplete");
        assert.equal(result.details.result_count, 1);
        assert.equal(result.details.total_matching_lines, null);
        const metadata = JSON.parse(await readFile(result.details.artifact.metadata_path, "utf8"));
        assert.equal(metadata.malformed_records, 1);
      } finally { await removeArtifact(result.details); }
    }
  });
});

test("grep modes keep useful records after native errors and expose search_error", async () => {
  await withDirectory(async (directory) => {
    const event = JSON.stringify({ type: "match", data: { path: { text: "a.ts" }, lines: { text: "target\n" }, line_number: 1 } });
    for (const mode of ["content", "files", "count"]) {
      const output = mode === "content" ? `printf '%s\\n' '${event}'` : `printf '${mode === "files" ? "a.ts\\x00" : "a.ts\\x002\\n"}'`;
      const executable = await writeExecutable(directory, `partial-${mode}`, `${output}\nprintf 'read failed\\n' >&2\nexit 2\n`);
      const result = await execute(grepTool({ executable }), { pattern: "target", mode }, directory);
      try {
        assert.equal(result.details.ok, true);
        assert.equal(result.details.capture, "incomplete");
        assert.equal(result.details.result_count, 1);
        assert.match(result.content[0].text, /search_error=read failed/);
        assert.match(result.content[0].text, /counts=lower_bounds/);
        const metadata = JSON.parse(await readFile(result.details.artifact.metadata_path, "utf8"));
        assert.equal(metadata.capture_error, "read failed");
        if (mode === "count") {
          assert.equal(result.details.total_matching_lines, null);
          assert.equal(result.details.captured_matching_lines, 2);
        }
      } finally { await removeArtifact(result.details); }
    }
  });
});

test("exists reports only native 0/1 witnesses and never creates an artifact", async () => {
  await withDirectory(async (directory) => {
    for (const ending of ["exit 0", "exit 1", "exit 2", "kill -TERM $$"]) {
      let created = 0;
      const executable = await writeExecutable(directory, "quiet-rg", `printf '%s\\n' "$@" > "\${0%/*}/quiet-args"\nprintf 'not a protocol record\\n'\nprintf 'native diagnostic\\n' >&2\n${ending}\n`);
      const result = await execute(grepTool({ executable, onArtifactCreated: () => { created += 1; } }), { pattern: "target", mode: "exists" }, directory);
      assert.equal(created, 0);
      assert.equal(result.details.artifact, undefined);
      const args = (await readFile(join(directory, "quiet-args"), "utf8")).split("\n");
      assert.ok(args.includes("--quiet"));
      for (const flag of ["--json", "--count", "--files-with-matches", "--null"]) assert.ok(!args.includes(flag));
      if (ending === "exit 0" || ending === "exit 1") {
        assert.equal(result.details.ok, true);
        assert.equal(result.details.exists, ending === "exit 0");
        assert.equal(result.details.termination, ending === "exit 0" ? "match" : "eof");
        assert.deepEqual(result.details.read_paths, []);
      } else {
        assert.equal(result.details.ok, false);
        assert.equal(result.details.error.code, "SEARCH_FAILED");
        assert.equal(result.details.exists, undefined);
      }
    }
    const failedSpawn = await execute(grepTool({ executable: join(directory, "absent-rg") }), { pattern: "target", mode: "exists" }, directory);
    assert.equal(failedSpawn.details.ok, false);
    assert.equal(failedSpawn.details.error.code, "SEARCH_FAILED");
    assert.equal(failedSpawn.details.exists, undefined);
  });
});

test("unsupported native and normalized paths are omitted in all record modes", async () => {
  await withDirectory(async (directory) => {
    for (const mode of ["content", "files", "count"]) {
      for (const useful of [false, true]) {
        const paths = ["line\nfeed.ts", "carriage\rreturn.ts", " trailing ", "./ leading.ts", Buffer.from([255, 46, 116, 115])];
        if (useful) paths.unshift("good.ts");
        const output = paths.map((name) => {
          const bytes = Buffer.isBuffer(name) ? name : Buffer.from(name);
          if (mode === "content") return Buffer.from(JSON.stringify({ type: "match", data: { path: { bytes: bytes.toString("base64") }, lines: { text: "target\n" }, line_number: 1 } }) + "\n");
          return Buffer.concat([bytes, Buffer.from(mode === "count" ? "\0" + "2\n" : "\0")]);
        });
        const executable = await nodeExecutable(directory, "unsupported-rg", `process.stdout.write(Buffer.from(${JSON.stringify(Buffer.concat(output).toString("base64"))}, "base64"));\n`);
        const result = await execute(grepTool({ executable }), { pattern: "target", mode }, directory);
        try {
          assert.equal(result.details.ok, true, result.content[0].text);
          assert.equal(result.details.capture, "incomplete");
          assert.equal(result.details.result_count, useful ? 1 : 0);
          assert.equal(result.details.shown_count, useful ? 1 : 0);
          assert.equal(result.details.preview, "complete");
          assert.deepEqual(result.details.read_paths, useful ? ["good.ts"] : []);
          assert.match(result.content[0].text, /capture=incomplete; counts=lower_bounds;/);
          const metadata = JSON.parse(await readFile(result.details.artifact.metadata_path, "utf8"));
          assert.equal(metadata.unsupported_records, 5);
          assert.equal(await readFile(result.details.artifact.path, "utf8"), useful ? mode === "content" ? "good.ts:1: target" : mode === "count" ? "2\tgood.ts" : "good.ts" : "");
          if (mode === "count") {
            assert.equal(result.details.total_matching_lines, null);
            assert.equal(result.details.captured_matching_lines, useful ? 2 : 0);
            assert.match(result.content[0].text, /matching_lines=unknown;/);
          }
        } finally { await removeArtifact(result.details); }
      }
    }
    const executable = await nodeExecutable(directory, "unsupported-fd", 'process.stdout.write(Buffer.from("good.ts\\0line\\nfeed.ts\\0./ leading.ts\\0"));\n');
    const result = await execute(createAgentFindTool({ executable }), { pattern: "*" }, directory);
    try {
      assert.deepEqual(result.details.read_paths, ["good.ts"]);
      assert.equal(result.details.capture, "incomplete");
      assert.match(result.content[0].text, /counts=lower_bounds/);
    } finally { await removeArtifact(result.details); }
  });
});

test("files/count preserve whole records under the 51200-byte preview cap", async () => {
  await withDirectory(async (directory) => {
    const paths = Array.from({ length: 180 }, (_, index) => `${String(index).padStart(3, "0")}-${"é".repeat(180)}.ts`);
    for (const mode of ["files", "count"]) {
      const output = paths.map((name) => mode === "files" ? name + "\0" : name + "\0" + "2\n").join("");
      const executable = await nodeExecutable(directory, "byte-cap-rg", `process.stdout.write(Buffer.from(${JSON.stringify(Buffer.from(output).toString("base64"))}, "base64"));\n`);
      const result = await execute(grepTool({ executable }), { pattern: "target", mode, limit: 1_000 }, directory);
      try {
        assert.equal(result.details.result_count, 180);
        assert.ok(result.details.shown_count > 0 && result.details.shown_count < 180);
        assert.ok(Buffer.byteLength(result.content[0].text) <= 51_200);
        assert.equal(result.details.truncation.lastLinePartial, false);
        assert.equal(result.details.capture, "complete");
        assert.equal(await readFile(result.details.artifact.path, "utf8"), paths.map((name) => mode === "count" ? `2\t${name}` : name).join("\n"));
        if (mode === "count") {
          assert.equal(result.details.total_matching_lines, 360);
          assert.equal(result.details.counts.length, result.details.shown_count);
        }
      } finally { await removeArtifact(result.details); }
      const huge = "a".repeat(52_000);
      const wire = huge + (mode === "files" ? "\0" : "\0" + "2\n");
      const hugeExecutable = await nodeExecutable(directory, "huge-record-rg", `process.stdout.write(Buffer.from(${JSON.stringify(Buffer.from(wire).toString("base64"))}, "base64"));\n`);
      const hugeResult = await execute(grepTool({ executable: hugeExecutable }), { pattern: "target", mode }, directory);
      try {
        assert.equal(hugeResult.details.result_count, 1);
        assert.equal(hugeResult.details.shown_count, 0);
        assert.deepEqual(hugeResult.details.read_paths, []);
        assert.ok(Buffer.byteLength(hugeResult.content[0].text) <= 51_200);
        assert.equal(await readFile(hugeResult.details.artifact.path, "utf8"), mode === "files" ? huge : `2\t${huge}`);
      } finally { await removeArtifact(hugeResult.details); }
    }
  });
});

test("all byte protocols stop at the 64-MiB capture bound, including pending data", async () => {
  await withDirectory(async (directory) => {
    for (const mode of ["find", "content", "files", "count"]) {
      const first = mode === "content" ? JSON.stringify({ type: "match", data: { path: { text: "good.ts" }, lines: { text: "target\n" }, line_number: 1 } }) + "\n"
        : mode === "count" ? "good.ts\0" + "2\n" : "good.ts\0";
      const executable = await nodeExecutable(directory, "capture-cap", `process.stdout.on("error", () => process.exit(0));\nprocess.stdout.write(Buffer.from(${JSON.stringify(first)}));\nconst chunk = Buffer.alloc(1024 * 1024, 120);\nfor (let index = 0; index < 66; index += 1) {\n  if (!process.stdout.write(chunk)) await new Promise((resolve) => process.stdout.once("drain", resolve));\n}\n`);
      const tool = mode === "find" ? createAgentFindTool({ executable }) : grepTool({ executable });
      const result = await execute(tool, { pattern: "target", ...(mode === "find" ? {} : { mode }) }, directory);
      try {
        assert.equal(result.details.ok, true, result.content[0].text);
        assert.equal(result.details.capture, "incomplete");
        assert.equal(result.details.result_count, 1);
        assert.ok(Buffer.byteLength(result.content[0].text) <= 51_200);
        assert.ok(result.details.artifact.captured_bytes <= 64 * 1024 * 1024);
        const metadata = JSON.parse(await readFile(result.details.artifact.metadata_path, "utf8"));
        assert.equal(metadata.capture_limit_reached, true);
        if (mode === "count") assert.equal(result.details.total_matching_lines, null);
      } finally { await removeArtifact(result.details); }
    }
  });
});

test("malformed unfinished protocols fail empty captures and retain useful records", async () => {
  await withDirectory(async (directory) => {
    for (const mode of ["content", "files", "count"]) {
      const first = mode === "content" ? JSON.stringify({ type: "match", data: { path: { text: "good.ts" }, lines: { text: "target\n" }, line_number: 1 } }) + "\n"
        : mode === "count" ? "good.ts\0" + "2\n" : "good.ts\0";
      for (const useful of [false, true]) {
        const wire = (useful ? first : "") + (mode === "count" ? "bad.ts\0" : "unfinished");
        const executable = await nodeExecutable(directory, "unfinished-rg", `process.stdout.write(Buffer.from(${JSON.stringify(wire)}));\n`);
        const result = await execute(grepTool({ executable }), { pattern: "target", mode }, directory);
        try {
          assert.equal(result.details.ok, useful);
          if (useful) {
            assert.equal(result.details.capture, "incomplete");
            assert.match(result.content[0].text, /search_error=Malformed search protocol: unfinished record/);
          } else assert.equal(result.details.error.code, "SEARCH_FAILED");
        } finally { await removeArtifact(result.details); }
      }
    }
  });
});

test("search cancellation after spawn waits for cleanup in all modes", async () => {
  await withDirectory(async (directory) => {
    for (const mode of ["find", "content", "files", "count", "exists"]) {
      const ready = join(directory, `ready-${mode}`);
      const executable = await nodeExecutable(directory, "cancel-search", `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(ready)}, "ready");\nsetInterval(() => {}, 1000);\n`);
      const controller = new AbortController();
      let artifact;
      const options = { executable, onArtifactCreated: (created) => { artifact = created; } };
      const tool = mode === "find" ? createAgentFindTool(options) : grepTool(options);
      const pending = tool.execute("call", { pattern: "target", ...(mode === "find" ? {} : { mode }) }, controller.signal, undefined, context(directory));
      try {
        const deadline = Date.now() + 5_000;
        while (true) {
          try { await stat(ready); break; } catch { /* Wait for the child marker. */ }
          if (Date.now() > deadline) throw new Error("Search child did not start");
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      } finally { controller.abort(); }
      const result = await pending;
      assert.equal(result.details.ok, false);
      assert.equal(result.details.error.code, "CANCELLED");
      if (mode === "exists") assert.equal(artifact, undefined);
      else await assert.rejects(stat(artifact.directory), { code: "ENOENT" });
    }
  });
});

test("search artifact errors fail and remove temporary artifacts", async () => {
  await withDirectory(async (directory) => {
    for (const mode of ["content", "files", "count"]) {
      for (const creationFailure of [false, true]) {
        let artifact;
        const executable = await writeExecutable(directory, "artifact-rg", "exit 1\n");
        const tool = grepTool({ executable, onArtifactCreated: (created) => {
          artifact = created;
          if (creationFailure) throw new Error("artifact callback failed");
          created.stdout_path = created.directory;
        } });
        const result = await execute(tool, { pattern: "target", mode }, directory);
        assert.equal(result.details.ok, false);
        assert.equal(result.details.error.code, "ARTIFACT_FAILED");
        await assert.rejects(stat(artifact.directory), { code: "ENOENT" });
      }
    }
  });
});

test("search error footers and failure messages stay bounded and single-line", async () => {
  await withDirectory(async (directory) => {
    for (const useful of [false, true]) {
      const executable = await nodeExecutable(directory, "error-bounds-rg", `
${useful ? 'process.stdout.write("good.ts\\0");' : ""}
process.stderr.write("native failure\\n[unsafe]\\t" + "é".repeat(20000));
process.exitCode = 2;
`);
      const result = await execute(grepTool({ executable }), { pattern: "target", mode: "files" }, directory);
      try {
        assert.ok(Buffer.byteLength(result.content[0].text) <= 51_200);
        const footer = result.content[0].text.split("\n").at(-1);
        assert.ok(!footer.includes("\t"));
        assert.match(footer, /\\n\\\[unsafe\\\]\\t/);
        if (useful) {
          assert.equal(result.details.capture, "incomplete");
          assert.match(footer, /search_error=native failure/);
          const metadata = JSON.parse(await readFile(result.details.artifact.metadata_path, "utf8"));
          assert.ok(Buffer.byteLength(metadata.capture_error) <= 16_386);
        } else {
          assert.equal(result.details.ok, false);
          assert.equal(result.details.error.code, "SEARCH_FAILED");
          assert.ok(Buffer.byteLength(result.details.error.message) <= 4_096);
        }
      } finally { await removeArtifact(result.details); }
    }
  });
});
