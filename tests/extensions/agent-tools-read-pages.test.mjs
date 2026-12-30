import test from "node:test";
import assert from "node:assert/strict";
import { constants } from "node:fs";
import { mkdtemp, open, readFile, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { Check } from "typebox/value";
import { createAgentReadTool, decodeBytePage, readBytePage } from "../../extensions/agent-tools/read.ts";

const text = (result) => result.content[0].text;
const execute = (tool, input, cwd, signal) => tool.execute("read-page", input, signal, undefined, { cwd });

async function withDirectory(callback) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-agent-read-pages-"));
  try {
    await writeFile(join(cwd, "source"), "preflight");
    return await callback(cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

function fakeFile(bytes, options = {}) {
  const size = options.size ?? bytes.length;
  const state = { reads: [], stats: 0, closes: 0, flags: undefined, buffers: new Set() };
  const metadata = { dev: 1n, ino: 2n, size: BigInt(size), mtimeNs: 3n, ctimeNs: 4n };
  const handle = {
    async stat(input) {
      assert.deepEqual(input, { bigint: true });
      state.stats += 1;
      return { ...metadata, ...options.stat?.(state), isFile: () => options.regular !== false };
    },
    async read(buffer, offset, length, position) {
      assert.equal(Number.isSafeInteger(position), true);
      assert.ok(length > 0);
      assert.ok(length <= (options.readLimit ?? 65_536));
      assert.ok(position + length <= size);
      state.reads.push({ offset, length, position });
      state.buffers.add(buffer);
      if (options.throwRead) throw options.throwRead;
      const count = Math.min(length, options.shortRead ?? length, size - position);
      if (options.fill) options.fill(buffer, offset, count, position);
      else bytes.copy(buffer, offset, position, position + count);
      await options.afterRead?.(state);
      return { bytesRead: options.zeroRead ? 0 : count };
    },
    async close() { state.closes += 1; await options.afterClose?.(); },
  };
  return {
    state,
    handle,
    openFile: async (_path, flags) => {
      state.flags = flags;
      assert.equal(flags, constants.O_RDONLY | constants.O_NONBLOCK);
      return handle;
    },
  };
}

async function runFake(cwd, bytes, input = {}, options = {}, signal) {
  const fake = fakeFile(bytes, options);
  const result = await execute(createAgentReadTool({ openFile: fake.openFile }), { path: "source", ...input }, cwd, signal);
  assert.equal(fake.state.closes, 1);
  return { result, ...fake };
}

test("read defaults to numbered 200-line and 16384-source-byte pages", async () => {
  await withDirectory(async (cwd) => {
    const source = Buffer.from("x\n".repeat(201));
    const { result, state } = await runFake(cwd, source);
    assert.equal(result.details.end_line, 200);
    assert.equal(result.details.total_lines, null);
    assert.equal(result.details.has_more, true);
    assert.equal(result.details.next_start_line, 201);
    assert.equal(result.details.limited_by, "lines");
    assert.ok(text(result).startsWith("  1 │ x\n  2 │ x\n"));
    assert.equal(state.reads.length, 1);
    const larger = Buffer.from(`${"x".repeat(100)}\n`.repeat(201));
    const limited = (await runFake(cwd, larger)).result;
    assert.equal(limited.details.end_line, 162);
    assert.equal(limited.details.source_bytes, 16_362);
    assert.equal(limited.details.limited_by, "bytes");
    assert.equal(limited.details.total_lines, null);
    for (const encoding of ["utf8", "base64"]) {
      const bytes = await runFake(cwd, Buffer.alloc(40_000, 65), { mode: "bytes", encoding }, { readLimit: 16_387 });
      assert.equal(bytes.result.details.end_byte, 16_384);
      assert.equal(bytes.result.details.next_start_byte, 16_384);
      assert.equal(bytes.result.details.has_more, true);
      assert.equal(bytes.state.reads[0].length, encoding === "utf8" ? 16_387 : 16_384);
      assert.equal("total_lines" in bytes.result.details, false);
    }
  });
});

test("read emits the exact four-line example without claiming a readahead line total", async () => {
  await withDirectory(async (cwd) => {
    const { result, state } = await runFake(cwd, Buffer.from("one\ntwo\nthree\nfour\n"), { start_line: 2, max_lines: 2 });
    assert.equal(text(result), "2 │ two\n3 │ three\n\n[lines 2-3; next_start_line=4; eof=false]");
    assert.equal(result.details.total_lines, null);
    assert.equal(result.details.has_more, true);
    assert.equal(result.details.limited_by, "lines");
    assert.equal(result.details.source_bytes, 10);
    assert.equal(result.details.formatted_bytes, Buffer.byteLength(text(result)));
    assert.equal(state.reads.length, 1);
  });
});

test("read stops after the requested lines instead of reading later blocks", async () => {
  await withDirectory(async (cwd) => {
    const source = Buffer.from(`ok\n${"x".repeat(200_000)}`);
    const { result, state } = await runFake(cwd, source, { max_lines: 1 });
    assert.equal(text(result), "1 │ ok\n\n[lines 1-1; next_start_line=2; eof=false]");
    assert.equal(result.details.total_lines, null);
    assert.equal(state.reads.length, 1);
    assert.equal(state.reads[0].length, 65_536);
  });
});

test("read counts logical LF lines only after logical EOF", async () => {
  await withDirectory(async (cwd) => {
    for (const [source, total] of [["", 0], ["a", 1], ["a\n", 1], ["a\n\n", 2], ["a\r\nb", 2]]) {
      for (const start_line of [1, 10]) {
        const { result } = await runFake(cwd, Buffer.from(source), { start_line });
        assert.equal(result.details.total_lines, total);
        assert.equal(result.details.has_more, false);
        assert.equal(result.details.next_start_line, null);
        if (start_line === 10 || total === 0) assert.equal(result.details.start_line, null);
      }
    }
    const crlf = (await runFake(cwd, Buffer.from(" \t\r\nx\r\n"), { show_line_numbers: false })).result;
    assert.equal(text(crlf), " \t\r\nx\r\n\n[lines 1-2; next_start_line=null; eof=true]");
  });
});

test("structured line pages reconstruct the source and keep the existing display and details", async () => {
  await withDirectory(async (cwd) => {
    const lines = ["\uFEFFé\r\n", "\r\n", "😀\t\n", "last"];
    const source = lines.join("");
    const file = join(cwd, "source");
    await writeFile(file, source);
    await symlink("source", join(cwd, "alias"));
    const path = await realpath(file);
    const tool = createAgentReadTool();
    for (const display of [{}, { show_line_numbers: false }]) {
      const pages = [];
      let start_line = 1;
      while (start_line !== null) {
        assert.ok(start_line <= lines.length);
        const input = { path: "alias", start_line, max_lines: 1, ...display };
        const legacy = await execute(tool, input, cwd);
        const result = await execute(tool, { ...input, structured: true }, cwd);
        const page = result.structuredContent;
        assert.deepEqual(result.content, legacy.content);
        assert.deepEqual(result.details, legacy.details);
        assert.equal(legacy.structuredContent, text(legacy));
        assert.ok(Check(tool.outputSchema, page));
        assert.deepEqual(page, {
          ok: true,
          path,
          start_line,
          line_count: 1,
          text: lines[start_line - 1],
          next_line: start_line < lines.length ? start_line + 1 : null,
        });
        pages.push(page.text);
        start_line = page.next_line;
      }
      assert.deepEqual(Buffer.from(pages.join("")), await readFile(file));
    }
  });
});

test("structured empty line pages keep the requested start and existing empty display", async () => {
  await withDirectory(async (cwd) => {
    const tool = createAgentReadTool();
    const file = join(cwd, "source");
    const path = await realpath(file);
    for (const [source, start_line] of [["", 1], ["a\n", 10]]) {
      await writeFile(file, source);
      const input = { path: "source", start_line };
      const legacy = await execute(tool, input, cwd);
      const result = await execute(tool, { ...input, structured: true }, cwd);
      assert.deepEqual(result.content, legacy.content);
      assert.deepEqual(result.details, legacy.details);
      assert.equal(result.details.start_line, null);
      assert.deepEqual(result.structuredContent, { ok: true, path, start_line, line_count: 0, text: "", next_line: null });
    }
  });
});

test("read selects disjoint ranges in one forward scan and skips invalid bytes outside them", async () => {
  await withDirectory(async (cwd) => {
    const head = "\uFEFFfirst\r\n";
    const middle = "é\r\n\n";
    const gap = Buffer.alloc(100_000, 0xff);
    const source = Buffer.concat([Buffer.from(head), gap, Buffer.from(`\n${middle}skip\nlast`)]);
    const ranges = [{ start_line: 1, end_line: 1 }, { start_line: 3, end_line: 4 }, { start_line: 6, end_line: 10 }];
    const { result, state } = await runFake(cwd, source, { ranges, structured: true });
    assert.equal(state.stats, 2);
    assert.deepEqual(state.reads.map(({ position }) => position), [0, 65_536]);
    assert.equal(state.buffers.size, 1);
    assert.deepEqual(result.structuredContent, {
      ok: true, path: await realpath(join(cwd, "source")),
      ranges: [{ ...ranges[0], text: head }, { ...ranges[1], text: middle }, { start_line: 6, end_line: 6, text: "last" }],
      next_ranges: [],
    });
    assert.ok(Check(createAgentReadTool().outputSchema, result.structuredContent));
    assert.equal(result.details.source_bytes, Buffer.byteLength(head + middle + "last"));
    assert.equal(result.details.formatted_bytes, Buffer.byteLength(text(result)));
    assert.equal(result.details.total_lines, 6);
    assert.equal(result.details.limited_by, "none");
    assert.ok(text(result).includes(`3 │ é\r\n4 │ \n`));
    assert.ok(text(result).includes("6 │ last"));
    assert.ok(!text(result).includes("skip"));
    assert.ok(!JSON.stringify(result.details).includes("first"));
    const plain = await runFake(cwd, source, { ranges, show_line_numbers: false }, { shortRead: 777 });
    assert.equal(plain.result.structuredContent, text(plain.result));
    assert.ok(text(plain.result).includes(`[lines 3-4]\n${middle}`));
    const empty = await runFake(cwd, Buffer.from("a\n"), { ranges: ranges.slice(1), structured: true });
    assert.deepEqual(empty.result.structuredContent.ranges, []);
    assert.deepEqual(empty.result.structuredContent.next_ranges, []);
    assert.equal(empty.result.details.total_lines, 1);
  });
});

test("ranges share the byte and line limits and can resume within or between ranges", async () => {
  await withDirectory(async (cwd) => {
    const source = Buffer.from("a\nb\nskip\nc\nd\ne\n");
    const ranges = [{ start_line: 1, end_line: 2 }, { start_line: 4, end_line: 6 }];
    for (const max_bytes of [2, 3, 4, 6]) {
      const output = [];
      let pending = ranges;
      while (pending.length) {
        const { result } = await runFake(cwd, source, { ranges: pending, max_bytes, structured: true }, { shortRead: 1 });
        assert.equal(result.details.ok, true);
        assert.ok(result.details.source_bytes <= max_bytes);
        const { ranges: shown, next_ranges } = result.structuredContent;
        assert.ok(shown.length > 0);
        assert.equal(shown[0].start_line, pending[0].start_line);
        assert.deepEqual(result.details.next_ranges, next_ranges);
        assert.equal(result.details.limited_by, next_ranges.length ? "bytes" : "none");
        output.push(...shown.map((part) => part.text));
        assert.ok(output.length <= 5);
        pending = next_ranges;
      }
      assert.equal(output.join(""), "a\nb\nc\nd\ne\n");
    }
    const limited = await runFake(cwd, Buffer.from("x\n".repeat(5_000)), {
      ranges: [{ start_line: 1, end_line: 100 }, { start_line: 200, end_line: 3_000 }], structured: true,
    });
    assert.equal(limited.result.details.limited_by, "lines");
    assert.deepEqual(limited.result.structuredContent.next_ranges, [{ start_line: 2_100, end_line: 3_000 }]);
    const long = await runFake(cwd, Buffer.from("é\nxyz"), { ranges: [{ start_line: 2, end_line: 2 }], max_bytes: 2, structured: true });
    assert.equal(long.result.structuredContent.code, "LINE_TOO_LONG");
    assert.equal(long.result.structuredContent.line, 2);
    assert.equal(long.result.structuredContent.byte_offset, 3);
  });
});

test("tail keeps the last whole LF lines and reports the absolute byte offset", async () => {
  await withDirectory(async (cwd) => {
    for (const [raw, tail_lines, expected, count] of [
      ["", 3, "", 0], ["\n", 1, "\n", 1], ["a\n\n", 1, "\n", 1], ["a\nb", 1, "b", 1],
      ["a\nb\n", 1, "b\n", 1], ["skip\né\r\n😀", 2, "é\r\n😀", 2], ["\uFEFFx\r\n", 3, "\uFEFFx\r\n", 1],
    ]) {
      const { result } = await runFake(cwd, Buffer.from(raw), { tail_lines, structured: true }, { shortRead: 1 });
      assert.deepEqual(result.structuredContent, {
        ok: true, path: await realpath(join(cwd, "source")), start_byte: Buffer.byteLength(raw) - Buffer.byteLength(expected),
        line_count: count, text: expected, truncated: false,
      });
      assert.ok(Check(createAgentReadTool().outputSchema, result.structuredContent));
      assert.equal(result.details.source_bytes, Buffer.byteLength(expected));
      assert.equal(result.details.formatted_bytes, Buffer.byteLength(text(result)));
      assert.equal(result.details.limited_by, "none");
      if (count) assert.ok(text(result).includes("-1 │ "));
      const plain = await runFake(cwd, Buffer.from(raw), { tail_lines, show_line_numbers: false });
      assert.equal(plain.result.structuredContent, text(plain.result));
      assert.ok(text(plain.result).startsWith(expected));
    }
  });
});

test("tail uses only a bounded suffix, even for a huge file or final line", async () => {
  await withDirectory(async (cwd) => {
    const size = 2 ** 34;
    const suffix = Buffer.from("\né\r\nlast\n");
    const options = {
      size, readLimit: 12,
      fill(buffer, offset, count, position) {
        buffer.fill(0xff, offset, offset + count);
        const start = Math.max(position, size - suffix.length);
        suffix.copy(buffer, offset + start - position, start - (size - suffix.length), position + count - (size - suffix.length));
      },
    };
    for (const [max_bytes, expected] of [[9, "é\r\nlast\n"], [8, "last\n"], [5, "last\n"]]) {
      const { result, state } = await runFake(cwd, Buffer.alloc(0), { tail_lines: 2, max_bytes, structured: true }, options);
      assert.equal(state.reads.length, 1);
      assert.ok(state.reads[0].position >= size - max_bytes - 3);
      assert.equal(result.structuredContent.text, expected);
      assert.equal(result.structuredContent.start_byte, size - Buffer.byteLength(expected));
      assert.equal(result.structuredContent.truncated, max_bytes < 9);
      assert.equal(result.details.total_lines, null);
    }
    const { result, state } = await runFake(cwd, Buffer.alloc(0), { tail_lines: 1, max_bytes: 9, structured: true }, {
      size, readLimit: 12, fill: (buffer) => buffer.fill(65),
    });
    assert.equal(state.reads.length, 1);
    assert.equal(result.structuredContent.code, "LINE_TOO_LONG");
    assert.equal(result.structuredContent.byte_offset, size - 9);
    const utf8 = await runFake(cwd, Buffer.from("first\n😀!"), { tail_lines: 1, max_bytes: 2, structured: true });
    assert.equal(utf8.result.structuredContent.byte_offset, 6);
  });
});

test("range and tail output budgets keep whole lines at the correct end", async () => {
  await withDirectory(async (cwd) => {
    for (const [line, limit] of [["\u0000".repeat(16), "structured_bytes"], ["a".repeat(18), "formatted_bytes"]]) {
      const lines = Array.from({ length: 2_000 }, (_, i) => `${i % 10}${line}\n`);
      const source = Buffer.from(lines.join(""));
      for (const selector of [{ tail_lines: 2_000 }, { ranges: [{ start_line: 1, end_line: 2_000 }] }]) {
        const { result } = await runFake(cwd, source, { ...selector, max_bytes: 40_960, structured: true });
        assert.equal(result.details.limited_by, limit);
        assert.ok(Buffer.byteLength(text(result)) <= 48 * 1024);
        const output = result.structuredContent;
        assert.ok(Buffer.byteLength(JSON.stringify(output)) <= 48 * 1024);
        if (selector.tail_lines) {
          assert.ok(output.truncated);
          assert.equal(output.text, lines.slice(-output.line_count).join(""));
          assert.equal(output.start_byte, source.length - Buffer.byteLength(output.text));
        } else {
          const last = output.ranges[0].end_line;
          assert.equal(output.ranges[0].text, lines.slice(0, last).join(""));
          assert.deepEqual(output.next_ranges, [{ start_line: last + 1, end_line: 2_000 }]);
        }
      }
    }
  });
});

test("read rejects invalid or conflicting line selectors before opening a file", async () => {
  const tool = createAgentReadTool();
  const range = { start_line: 1, end_line: 2 };
  for (const selector of [
    { ranges: [] }, { ranges: [null] }, { ranges: [range, range] }, { ranges: [{ start_line: 2, end_line: 1 }] },
    { ranges: [{ start_line: 3, end_line: 4 }, range] }, { ranges: [{ ...range, surprise: null }] },
    { ranges: [{ start_line: 1 }] }, { ranges: [{ ...range, start_line: 1.2 }] }, { ranges: [{ ...range, end_line: 2 ** 31 }] },
    { ranges: Array.from({ length: 33 }, (_, i) => ({ start_line: i + 1, end_line: i + 1 })) },
    { ranges: [range], tail_lines: 1 }, { ranges: [range], start_line: 1 }, { ranges: [range], max_lines: 2 },
    { tail_lines: 1, max_lines: 200 }, { tail_lines: 1, start_line: 2 }, { tail_lines: 2, mode: "bytes" },
    { ranges: [range], mode: "bytes" },
  ]) {
    const args = { path: "does-not-exist", ...selector };
    assert.throws(() => tool.prepareArguments(args));
    const result = await execute(tool, args, process.cwd());
    assert.equal(result.details.error.code, "INVALID_INPUT", JSON.stringify(selector));
  }
});

test("read treats null and undefined structured flags as absent and rejects invalid flags", async () => {
  await withDirectory(async (cwd) => {
    const tool = createAgentReadTool();
    for (const mode of ["lines", "bytes"]) {
      const input = { path: "source", mode };
      const legacy = await execute(tool, input, cwd);
      for (const structured of [undefined, null, false]) {
        const args = { ...input, structured };
        const prepared = tool.prepareArguments(args);
        const expected = structured === false ? args : input;
        assert.deepEqual(prepared, expected);
        assert.deepEqual(args, { ...input, structured });
        assert.deepEqual(await execute(tool, args, cwd), legacy);
      }
    }
    const call = { id: "read", name: "read" };
    const enabled = { path: "source", structured: true };
    assert.deepEqual(validateToolArguments(tool, { ...call, arguments: tool.prepareArguments(enabled) }), enabled);
    for (const input of [
      { ...enabled, mode: "bytes" },
      { ...enabled, structured: "true" },
      { ...enabled, structured: 1 },
    ]) {
      assert.throws(() => tool.prepareArguments(input));
      const result = await execute(tool, input, cwd);
      assert.equal(result.details.error.code, "INVALID_INPUT");
      assert.equal(result.structuredContent, text(result));
    }
  });
});

test("read bounds structured JSON by shortening its page at complete lines", async () => {
  await withDirectory(async (cwd) => {
    const line = `${"\u0000\"\\é".repeat(1_000)}\r\n`;
    const source = line.repeat(8);
    await writeFile(join(cwd, "source"), source);
    const input = { path: "source", max_bytes: 40_960 };
    const tool = createAgentReadTool();
    const cap = 48 * 1024;
    const legacy = await execute(tool, input, cwd);
    assert.equal(legacy.details.end_line, 8);
    assert.ok(Buffer.byteLength(text(legacy)) <= cap);

    const pages = [];
    let start_line = 1;
    while (start_line !== null) {
      assert.ok(start_line <= 8);
      const result = await execute(tool, { ...input, structured: true, start_line }, cwd);
      assert.equal(result.details.ok, true);
      const page = result.structuredContent;
      assert.ok(page.line_count > 0);
      assert.equal(page.start_line, start_line);
      assert.equal(page.text, line.repeat(page.line_count));
      assert.equal(page.next_line, result.details.next_start_line);
      assert.equal(result.details.source_bytes, Buffer.byteLength(page.text));
      assert.ok(Buffer.byteLength(text(result)) <= cap);
      assert.ok(Buffer.byteLength(JSON.stringify(page)) <= cap);
      if (page.next_line !== null) {
        assert.equal(result.details.limited_by, "structured_bytes");
        assert.equal(page.next_line, start_line + page.line_count);
        const withNext = {
          ...page,
          text: page.text + line,
          line_count: page.line_count + 1,
          next_line: page.next_line < 8 ? page.next_line + 1 : null,
        };
        assert.ok(Buffer.byteLength(JSON.stringify(withNext)) > cap);
      }
      pages.push(page.text);
      start_line = page.next_line;
    }
    assert.ok(pages.length > 1);
    assert.equal(pages.join(""), source);
  });
});

test("read accepts an exact structured JSON fit and reports the raw offset if one byte over", async () => {
  await withDirectory(async (cwd) => {
    const name = "é \"escaped\"";
    const file = join(cwd, name);
    const prefix = "é\r\n";
    await writeFile(file, prefix);
    const path = await realpath(file);
    const cap = 48 * 1024;
    const page = { ok: true, path, start_line: 2, line_count: 1, text: "\u0000".repeat(8_000), next_line: null };
    page.text += "x".repeat(cap - Buffer.byteLength(JSON.stringify(page)));
    await writeFile(file, prefix + page.text);
    const input = { path: name, start_line: 2 };
    const tool = createAgentReadTool();
    const exact = await execute(tool, { ...input, structured: true }, cwd);
    assert.deepEqual(exact.structuredContent, page);
    assert.equal(Buffer.byteLength(JSON.stringify(exact.structuredContent)), cap);

    await writeFile(file, prefix + page.text + "x");
    assert.equal((await execute(tool, input, cwd)).details.end_line, 2);
    const result = await execute(tool, { ...input, structured: true }, cwd);
    assert.equal(result.details.error.code, "LINE_TOO_LONG");
    assert.equal(result.details.error.line, 2);
    assert.equal(result.details.error.byte_offset, Buffer.byteLength(prefix));
    assert.equal(result.isError, true);
    assert.deepEqual(result.structuredContent, { ok: false, ...result.details.error });
    assert.ok(Check(tool.outputSchema, result.structuredContent));
    assert.match(text(result), /; line=2; byte_offset=4\]$/);
  });
});

test("structured read failures keep legacy details and model-facing output", async () => {
  await withDirectory(async (cwd) => {
    const tool = createAgentReadTool();
    await writeFile(join(cwd, "source"), Buffer.from([0xff]));
    for (const [path, code] of [["missing", "NOT_FOUND"], ["source", "INVALID_ENCODING"]]) {
      const legacy = await execute(tool, { path }, cwd);
      const result = await execute(tool, { path, structured: true }, cwd);
      assert.equal(legacy.structuredContent, text(legacy));
      assert.notEqual(legacy.isError, true);
      assert.equal(result.isError, true);
      assert.deepEqual(result.details, legacy.details);
      assert.deepEqual(result.content, legacy.content);
      assert.equal(result.structuredContent.code, code);
      assert.deepEqual(result.structuredContent, { ok: false, ...legacy.details.error });
      assert.ok(Check(tool.outputSchema, result.structuredContent));
    }
  });
});

test("read reports a long requested line before scanning its remaining blocks", async () => {
  await withDirectory(async (cwd) => {
    const { result, state } = await runFake(cwd, Buffer.from(`é\n${"x".repeat(500_000)}`), { start_line: 2 });
    assert.equal(result.details.error.code, "LINE_TOO_LONG");
    assert.equal(result.details.error.line, 2);
    assert.equal(result.details.error.byte_offset, 3);
    assert.equal(state.reads.length, 1);
    const required = (await runFake(cwd, Buffer.from(`é\n${"x".repeat(50_000)}`), { start_line: 2 })).result;
    assert.equal(text(required), "[read error: LINE_TOO_LONG; The first requested line exceeds max_bytes; line=2; byte_offset=3]");
  });
});

test("read scans a skipped one-GiB line with fixed scratch and source allocations", async (t) => {
  await withDirectory(async (cwd) => {
    const skipped = 1_073_741_824;
    const suffix = Buffer.from("\nwanted\n");
    const allocations = [];
    const allocate = Buffer.allocUnsafe;
    t.mock.method(Buffer, "allocUnsafe", function (size) {
      allocations.push(size);
      return allocate(size);
    });
    const { result, state } = await runFake(cwd, Buffer.alloc(0), { start_line: 2, max_bytes: 7 }, {
      size: skipped + suffix.length,
      fill(buffer, offset, count, position) {
        buffer.fill(0xff, offset, offset + count);
        if (position + count > skipped) {
          const start = Math.max(position, skipped);
          suffix.copy(buffer, offset + start - position, start - skipped, start - skipped + count);
        }
      },
    });
    assert.equal(text(result), "2 │ wanted\n\n[lines 2-2; next_start_line=null; eof=true]");
    assert.equal(result.details.total_lines, 2);
    assert.equal(result.details.source_bytes, 7);
    assert.equal(state.reads.length, 16_385);
    assert.equal(state.buffers.size, 1);
    assert.equal([...state.buffers][0].length, 65_536);
    assert.ok(allocations.includes(8));
    assert.equal(allocations.filter((size) => size === 8).length, 1);
    assert.ok(allocations.every((size) => size <= 65_536));
  });
});

test("read locates late line pages across many positioned blocks", async () => {
  await withDirectory(async (cwd) => {
    const source = Buffer.from("x\n".repeat(100_000));
    const { result, state } = await runFake(cwd, source, { start_line: 99_999, max_lines: 1 });
    assert.equal(text(result), "99999 │ x\n\n[lines 99999-99999; next_start_line=100000; eof=false]");
    assert.equal(result.details.total_lines, null);
    assert.deepEqual(state.reads.map((read) => read.position), [0, 65_536, 131_072, 196_608]);
    assert.equal(state.buffers.size, 1);
  });
});

test("read selects sparse bytes above 64 MiB without reading byte zero", async () => {
  await withDirectory(async (cwd) => {
    const path = join(cwd, "source");
    await truncate(path, 67_108_865);
    const writer = await open(path, "r+");
    try { await writer.write(Buffer.from("END\n"), 0, 4, 67_108_861); }
    finally { await writer.close(); }
    const reads = [];
    let closes = 0;
    const tool = createAgentReadTool({
      async openFile(path, flags) {
        assert.equal(flags, constants.O_RDONLY | constants.O_NONBLOCK);
        const handle = await open(path, flags);
        return {
          stat: (options) => handle.stat(options),
          read(buffer, offset, length, position) {
            reads.push({ length, position });
            return handle.read(buffer, offset, length, position);
          },
          async close() { closes += 1; await handle.close(); },
        };
      },
    });
    const result = await execute(tool, { path: "source", mode: "bytes", start_byte: 67_108_861 }, cwd);
    assert.equal(text(result), "END\n");
    assert.equal(result.details.total_bytes, 67_108_865);
    assert.equal(result.details.has_more, false);
    assert.deepEqual(reads, [{ length: 4, position: 67_108_861 }]);
    assert.equal(closes, 1);
  });
});

test("read permits safe byte offsets and rejects unsafe offsets in preparation and execution", async () => {
  await withDirectory(async (cwd) => {
    const tool = createAgentReadTool();
    const input = { path: "source", mode: "bytes", start_byte: Number.MAX_SAFE_INTEGER };
    assert.deepEqual(validateToolArguments(tool, { id: "read", name: "read", arguments: tool.prepareArguments(input) }), input);
    assert.equal((await execute(tool, input, cwd)).details.start_byte, 9);
    assert.equal(tool.parameters.properties.start_byte.maximum, Number.MAX_SAFE_INTEGER);
    const invalid = { ...input, start_byte: Number.MAX_SAFE_INTEGER + 1 };
    assert.throws(() => tool.prepareArguments(invalid));
    assert.equal((await execute(tool, invalid, cwd)).details.error.code, "INVALID_INPUT");
    const oversized = await runFake(cwd, Buffer.alloc(0), {}, { size: 9_007_199_254_740_992n });
    assert.equal(oversized.result.details.error.code, "RESOURCE_LIMIT");
    assert.equal(oversized.state.reads.length, 0);
  });
});

test("read confines UTF-8 validation to emitted lines and selected byte pages", async () => {
  await withDirectory(async (cwd) => {
    const source = Buffer.from([0x6f, 0x6b, 10, 0xff]);
    const first = (await runFake(cwd, source, { max_lines: 1 })).result;
    assert.equal(text(first), "1 │ ok\n\n[lines 1-1; next_start_line=2; eof=false]");
    assert.equal(first.details.total_lines, null);
    const excluded = (await runFake(cwd, source, { max_bytes: 3 })).result;
    assert.equal(excluded.details.ok, true);
    assert.equal(excluded.details.limited_by, "bytes");
    for (const input of [{ start_line: 2 }, { mode: "bytes", start_byte: 3 }]) {
      assert.equal((await runFake(cwd, source, input)).result.details.error.code, "INVALID_ENCODING");
    }
    const bytes = (await runFake(cwd, source, { mode: "bytes", max_bytes: 3 }, { readLimit: 6 })).result;
    assert.equal(text(bytes), "ok\n");
    const base64 = (await runFake(cwd, source, { mode: "bytes", start_byte: 3, encoding: "base64" })).result;
    assert.equal(text(base64), "/w==");
    const skipped = (await runFake(cwd, Buffer.from([0xff, 10, 0x6f, 0x6b, 10]), { start_line: 2 })).result;
    assert.equal(text(skipped), "2 │ ok\n\n[lines 2-2; next_start_line=null; eof=true]");
    const skippedBytes = (await runFake(cwd, Buffer.from([0xff, 10, 0x6f, 0x6b, 10]), { mode: "bytes", start_byte: 2 })).result;
    assert.equal(text(skippedBytes), "ok\n");
    const laterExcluded = (await runFake(cwd, Buffer.from([0x6f, 0x6b, 10, 0xff, 0xff, 0xff, 10]), { max_bytes: 5 })).result;
    assert.equal(laterExcluded.details.ok, true);
    assert.equal(laterExcluded.details.next_start_line, 2);
  });
});

test("invalid UTF-8 does not count as extra source bytes or hide an encoding error", async () => {
  await withDirectory(async (cwd) => {
    const invalid = Buffer.alloc(16_384, 0xff);
    for (const input of [{}, { ranges: [{ start_line: 1, end_line: 2 }] }, { tail_lines: 2 }]) {
      for (const structured of [false, true]) {
        const { result } = await runFake(cwd, invalid, { ...input, structured });
        assert.equal(result.details.error.code, "INVALID_ENCODING");
      }
    }
    const later = Buffer.concat([Buffer.from("ok\n"), invalid]);
    const { result } = await runFake(cwd, later, { max_bytes: later.length });
    assert.equal(result.details.error.code, "INVALID_ENCODING");
  });
});

test("read validates only formatted-cap selected lines", async () => {
  await withDirectory(async (cwd) => {
    const source = Buffer.from(`${"x".repeat(19)}\n`.repeat(2_000));
    source[39_980] = 0xff;
    const { result } = await runFake(cwd, source, { max_lines: 2_000, max_bytes: 40_960 });
    assert.equal(result.details.ok, true);
    assert.equal(result.details.limited_by, "formatted_bytes");
    assert.ok(result.details.end_line < 2_000);
    assert.equal(result.details.total_lines, 2_000);
    assert.equal(result.details.has_more, true);
    assert.equal(result.details.formatted_bytes, Buffer.byteLength(text(result)));
    assert.ok(result.details.formatted_bytes <= 49_152);
    const structured = (await runFake(cwd, source, { max_lines: 2_000, max_bytes: 40_960, structured: true })).result;
    assert.deepEqual(structured.details, result.details);
    assert.deepEqual(structured.content, result.content);
    assert.equal(structured.structuredContent.line_count, result.details.end_line);
    assert.equal(structured.structuredContent.next_line, result.details.next_start_line);
    assert.ok(Buffer.byteLength(JSON.stringify(structured.structuredContent)) <= 49_152);
    const emitted = (await runFake(cwd, source, { start_line: 2_000 })).result;
    assert.equal(emitted.details.error.code, "INVALID_ENCODING");
  });
});

test("read retains exact UTF-8, Base64, BOM, and raw byte offsets", async () => {
  await withDirectory(async (cwd) => {
    const source = Buffer.from("Aé😀B");
    const page = (await runFake(cwd, source, { mode: "bytes", start_byte: 1, max_bytes: 2 }, { readLimit: 5 })).result;
    assert.equal(text(page), "é");
    assert.equal(page.details.start_byte, 1);
    assert.equal(page.details.end_byte, 3);
    assert.equal(page.details.next_start_byte, 3);
    assert.equal((await runFake(cwd, source, { mode: "bytes", start_byte: 2 })).result.details.error.code, "INVALID_BYTE_BOUNDARY");
    assert.equal((await runFake(cwd, source, { mode: "bytes", start_byte: 1, max_bytes: 1 }, { readLimit: 4 })).result.details.error.code, "BYTE_PAGE_TOO_SMALL");
    const bom = (await runFake(cwd, Buffer.from("\uFEFFx\r\n"), { mode: "bytes", max_bytes: 3 }, { readLimit: 6 })).result;
    assert.equal(text(bom), "\uFEFF");
    const raw = (await runFake(cwd, Buffer.from("\uFEFFx\r\n"), { show_line_numbers: false })).result;
    assert.equal(text(raw), "\uFEFFx\r\n\n[lines 1-1; next_start_line=null; eof=true]");
    const binary = (await runFake(cwd, source, { mode: "bytes", start_byte: 2, max_bytes: 3, encoding: "base64" }, { readLimit: 3 })).result;
    assert.equal(text(binary), `${source.subarray(2, 5).toString("base64")}`);
  });
});

test("read keeps valid prefixes when malformed bytes start at the byte cap", async () => {
  await withDirectory(async (cwd) => {
    for (const invalid of [0x80, 0xbf, 0xc0, 0xff, 0xf5]) {
      for (const prefix of ["A", "é", "😀"]) {
        const source = Buffer.concat([Buffer.from(prefix), Buffer.from([invalid, 0x42])]);
        const max_bytes = Buffer.byteLength(prefix);
        const { result } = await runFake(cwd, source, { mode: "bytes", max_bytes }, { readLimit: max_bytes + 3 });
        assert.equal(text(result), `${prefix}`);
        assert.equal(result.details.end_byte, max_bytes);
        assert.equal(result.details.has_more, true);
        const page = decodeBytePage(source, { totalBytes: source.length, startByte: 0, maxBytes: max_bytes, encoding: "utf8" });
        assert.equal(page.content, prefix);
        assert.equal(page.end_byte, max_bytes);
        assert.equal(page.next_start_byte, max_bytes);
        const selected = (await runFake(cwd, source, { mode: "bytes", max_bytes: max_bytes + 1 }, { readLimit: max_bytes + 4 })).result;
        assert.equal(selected.details.error.code, "INVALID_ENCODING");
      }
    }
    const boundary = (await runFake(cwd, Buffer.from([0x41, 0x80, 0x42]), { mode: "bytes", start_byte: 1, max_bytes: 1 })).result;
    assert.equal(boundary.details.error.code, "INVALID_BYTE_BOUNDARY");
  });
});

test("read backs up only for complete valid code points that cross the byte cap", async () => {
  await withDirectory(async (cwd) => {
    for (const point of ["é", "€", "😀"]) {
      const width = Buffer.byteLength(point);
      const source = Buffer.from(`A${point}B`);
      for (let max_bytes = 1; max_bytes <= width + 1; max_bytes += 1) {
        const expectedEnd = max_bytes <= width ? 1 : width + 1;
        const expectedText = max_bytes <= width ? "A" : `A${point}`;
        const { result } = await runFake(cwd, source, { mode: "bytes", max_bytes }, { readLimit: max_bytes + 3 });
        assert.equal(text(result), `${expectedText}`);
        assert.equal(result.details.end_byte, expectedEnd);
        assert.equal(result.details.has_more, true);
        if (max_bytes < width) {
          const small = (await runFake(cwd, source, { mode: "bytes", start_byte: 1, max_bytes }, { readLimit: max_bytes + 3 })).result;
          assert.equal(small.details.error.code, "BYTE_PAGE_TOO_SMALL");
        }
      }
    }
  });
});

test("read rejects malformed and EOF-truncated code points rather than zero-byte success", async () => {
  await withDirectory(async (cwd) => {
    for (const bytes of [[0xc2], [0xe2, 0x82], [0xf0, 0x90, 0x80], [0xc0, 0x80], [0xed, 0xa0, 0x80], [0xf4, 0x90, 0x80, 0x80]]) {
      for (const max_bytes of [1, 4]) {
        const { result } = await runFake(cwd, Buffer.from(bytes), { mode: "bytes", max_bytes }, { readLimit: max_bytes + 3 });
        assert.equal(result.details.error.code, "INVALID_ENCODING", `${bytes}; max_bytes=${max_bytes}`);
      }
    }
    const malformed = Buffer.from([65, 0xe2, 0x82, 0xff]);
    const outside = (await runFake(cwd, malformed, { mode: "bytes", max_bytes: 1 }, { readLimit: 4 })).result;
    assert.equal(text(outside), "A");
    const partial = (await runFake(cwd, malformed, { mode: "bytes", max_bytes: 2 }, { readLimit: 5 })).result;
    assert.equal(partial.details.error.code, "INVALID_ENCODING");
    const selected = (await runFake(cwd, Buffer.from([65, 0xc2, 65]), { mode: "bytes", max_bytes: 2 }, { readLimit: 5 })).result;
    assert.equal(selected.details.error.code, "INVALID_ENCODING");
  });
});

test("read rejects snapshot metadata changes without publishing source text", async () => {
  await withDirectory(async (cwd) => {
    for (const field of ["dev", "ino", "size", "mtimeNs", "ctimeNs"]) {
      for (const input of [{}, { mode: "bytes" }, { tail_lines: 2 }, { ranges: [{ start_line: 1, end_line: 2 }] }]) {
        const { result, state } = await runFake(cwd, Buffer.from("ok\n"), input, {
          stat: (state) => state.reads.length ? { [field]: 99n } : {},
        });
        assert.equal(text(result), "[read error: FILE_CHANGED; The file changed during read]");
        assert.equal(state.stats, 2);
        assert.equal(result.details.ok, false);
      }
    }
    for (const input of [{}, { mode: "bytes" }]) {
      const zero = await runFake(cwd, Buffer.from("ok\n"), input, { zeroRead: true });
      assert.equal(zero.result.details.error.code, "FILE_CHANGED");
      assert.equal(zero.state.reads.length, 1);
    }
  });
});

test("read gives cancellation priority and closes without another positioned read", async () => {
  await withDirectory(async (cwd) => {
    for (const reject of [false, true]) {
      const controller = new AbortController();
      const { result, state } = await runFake(cwd, Buffer.alloc(200_000, 65), { start_line: 2 }, {
        async afterRead() {
          controller.abort();
          if (reject) throw new Error("injected read failure");
        },
      }, controller.signal);
      assert.equal(text(result), "[read error: CANCELLED; Read was cancelled]");
      assert.equal(state.reads.length, 1);
      assert.equal(state.stats, 1);
    }
    const controller = new AbortController();
    const result = await runFake(cwd, Buffer.from("ok\n"), {}, {
      stat: (state) => {
        if (state.stats === 2) controller.abort();
        return { mtimeNs: 99n };
      },
    }, controller.signal);
    assert.equal(result.result.details.error.code, "CANCELLED");
    const closing = new AbortController();
    const afterClose = await runFake(cwd, Buffer.from("ok\n"), {}, { afterClose: () => closing.abort() }, closing.signal);
    assert.equal(afterClose.result.details.error.code, "CANCELLED");
  });
});

test("read handles positive short reads across lines and code points", async () => {
  await withDirectory(async (cwd) => {
    const source = Buffer.from("skip\né\n😀\r\nlast");
    for (const input of [{ start_line: 2 }, { mode: "bytes", start_byte: 5, max_bytes: 5 }, { mode: "bytes", encoding: "base64", max_bytes: 10 }]) {
      const normal = (await runFake(cwd, source, input)).result;
      const { result, state } = await runFake(cwd, source, input, { shortRead: 1 });
      assert.deepEqual(result, normal);
      assert.ok(state.reads.length > 1);
      assert.deepEqual(state.reads.map((read) => read.position), Array.from({ length: state.reads.length }, (_, i) => (input.start_byte ?? 0) + i));
    }
  });
});

test("read closes invalid text and I/O failures and maps permission errors", async () => {
  await withDirectory(async (cwd) => {
    const denied = Object.assign(new Error("denied"), { code: "EACCES" });
    const tool = createAgentReadTool({ openFile: async () => { throw denied; } });
    assert.equal((await execute(tool, { path: "source" }, cwd)).details.error.code, "NOT_READABLE");
    const invalid = await runFake(cwd, Buffer.from([0xff]));
    assert.equal(invalid.result.details.error.code, "INVALID_ENCODING");
    const failed = await runFake(cwd, Buffer.from("ok"), {}, { throwRead: denied });
    assert.equal(failed.result.details.error.code, "NOT_READABLE");
    await symlink("source", join(cwd, "alias"));
    const linked = await runFake(cwd, Buffer.from("ok"), { path: "alias" }, { throwRead: denied });
    assert.equal(linked.result.details.error.path, await realpath(join(cwd, "source")));
  });
});

test("read closes handles when open-time stat fails or cancellation occurs", async () => {
  await withDirectory(async (cwd) => {
    for (const stage of ["open", "stat", "stat-error"]) {
      const controller = new AbortController();
      const fake = fakeFile(Buffer.from("ok\n"));
      const initialStat = fake.handle.stat;
      fake.handle.stat = async (options) => {
        if (stage === "stat-error") throw new Error("injected stat failure");
        if (stage === "stat") controller.abort();
        return initialStat(options);
      };
      const tool = createAgentReadTool({
        async openFile(path, flags) {
          const handle = await fake.openFile(path, flags);
          if (stage === "open") controller.abort();
          return handle;
        },
      });
      const result = await execute(tool, { path: "source" }, cwd, controller.signal);
      assert.equal(result.details.error.code, stage === "stat-error" ? "INTERNAL_ERROR" : "CANCELLED");
      assert.equal(fake.state.closes, 1);
      assert.equal(fake.state.reads.length, 0);
    }
  });
});

test("read rejects FIFO preflight without opening it", async () => {
  await withDirectory(async (cwd) => {
    const path = join(cwd, "fifo");
    execFileSync("mkfifo", [path]);
    let opens = 0;
    const tool = createAgentReadTool({ openFile: async () => { opens += 1; throw new Error("must not open"); } });
    const result = await execute(tool, { path: "fifo" }, cwd);
    assert.equal(result.details.error.code, "UNSUPPORTED_FILE_TYPE");
    assert.equal(opens, 0);
  });
});

test("read opens a FIFO replacement with O_NONBLOCK and closes its rejected handle", async () => {
  await withDirectory(async (cwd) => {
    let closes = 0;
    const tool = createAgentReadTool({
      async openFile(path, flags) {
        assert.equal(flags, constants.O_RDONLY | constants.O_NONBLOCK);
        await rm(path);
        execFileSync("mkfifo", [path]);
        const handle = await open(path, flags);
        return {
          stat: (options) => handle.stat(options),
          read() { throw new Error("must not read a FIFO"); },
          async close() { closes += 1; await handle.close(); },
        };
      },
    });
    const result = await execute(tool, { path: "source" }, cwd);
    assert.equal(result.details.error.code, "UNSUPPORTED_FILE_TYPE");
    assert.equal(closes, 1);
  });
});

test("reusable byte pages freeze a growing prefix without a whole-file metadata gate", async () => {
  const reader = fakeFile(Buffer.from("é😀APPENDED"), { readLimit: 9 });
  const page = await readBytePage(reader.handle, { totalBytes: 6, startByte: 0, maxBytes: 6, encoding: "utf8" });
  assert.equal(page.content, "é😀");
  assert.equal(page.end_byte, 6);
  assert.deepEqual(reader.state.reads, [{ offset: 0, length: 6, position: 0 }]);
  assert.equal(reader.state.stats, 0);
  assert.equal(reader.state.closes, 0);
});

test("reusable live byte decoding withholds only a valid partial trailing code point", async () => {
  for (const source of [Buffer.from([0xc2]), Buffer.from([0xe2, 0x82]), Buffer.from([0xf0, 0x90, 0x80])]) {
    for (const prefix of [Buffer.alloc(0), Buffer.from("ok")]) {
      const bytes = Buffer.concat([prefix, source]);
      const options = { totalBytes: bytes.length, startByte: 0, maxBytes: 20, encoding: "utf8" };
      assert.throws(() => decodeBytePage(bytes, options), { code: "INVALID_ENCODING" });
      const live = decodeBytePage(bytes, { ...options, allowIncompleteUtf8: true });
      assert.equal(live.content, prefix.toString());
      assert.equal(live.end_byte, prefix.length);
      assert.equal(live.next_start_byte, prefix.length);
      assert.equal(live.has_more, true);
      const reader = fakeFile(bytes);
      assert.deepEqual(await readBytePage(reader.handle, { ...options, allowIncompleteUtf8: true }), live);
    }
  }
  assert.throws(() => decodeBytePage(Buffer.from([0xe0, 0x80]), {
    totalBytes: 2, startByte: 0, maxBytes: 20, encoding: "utf8", allowIncompleteUtf8: true,
  }), { code: "INVALID_ENCODING" });
  const complete = decodeBytePage(Buffer.from("é"), { totalBytes: 2, startByte: 0, maxBytes: 20, encoding: "utf8", allowIncompleteUtf8: true });
  assert.equal(complete.end_byte, 2);
  assert.equal(complete.has_more, false);
});

test("reusable byte decoding rejects incomplete buffers and unsafe options", async () => {
  const options = { totalBytes: 10, startByte: 0, maxBytes: 4, encoding: "utf8" };
  assert.throws(() => decodeBytePage(Buffer.alloc(4), options), { code: "INVALID_INPUT" });
  assert.throws(() => decodeBytePage(Buffer.alloc(10), { ...options, startByte: Number.MAX_SAFE_INTEGER + 1 }), { code: "INVALID_INPUT" });
  assert.throws(() => decodeBytePage(Buffer.alloc(10), { ...options, encoding: "unknown" }), { code: "INVALID_INPUT" });
  const fake = fakeFile(Buffer.from("ok"));
  await assert.rejects(readBytePage(fake.handle, { ...options, encoding: "unknown" }), { code: "INVALID_INPUT" });
  assert.equal(fake.state.reads.length, 0);
});

test("read source has no whole-file read or decode path", async () => {
  const source = await readFile(new URL("../../extensions/agent-tools/read.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /readFile|loadFileBuffer|countLogicalLines|findNextLineSpan|MAX_FILE_BYTES/);
  assert.match(source, /Buffer\.allocUnsafe\(input\.maxBytes \+ 1\)/);
});

test("byte mode accepts absent and inert line defaults without mixing pagination into bytes", async () => {
  await withDirectory(async (cwd) => {
    for (const show_line_numbers of [null, false, true]) {
      const tool = createAgentReadTool();
      const input = { path: "source", mode: "bytes", start_line: 1, max_lines: 200, show_line_numbers, start_byte: null, encoding: null };
      tool.prepareArguments(input);
      const result = await execute(tool, input, cwd);
      assert.equal(text(result), "preflight");
      assert.deepEqual(result.structuredContent, {
        content: "preflight",
        page: { encoding: "utf8", total_bytes: 9, start_byte: 0, end_byte: 9, next_start_byte: null, has_more: false },
      });
      assert.equal(result.details.end_byte, 9);
      assert.equal(result.details.next_start_byte, null);
      assert.equal(result.details.has_more, false);
    }
    const lines = await execute(createAgentReadTool(), { path: "source", start_byte: 0, encoding: "utf8" }, cwd);
    assert.equal(lines.details.ok, true);
    const rejected = await execute(createAgentReadTool(), { path: "source", mode: "bytes", max_lines: 201 }, cwd);
    assert.equal(rejected.details.error.code, "INVALID_INPUT");
  });
});
