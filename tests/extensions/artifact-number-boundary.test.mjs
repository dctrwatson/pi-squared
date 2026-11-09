import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createArtifactReadTool } from "../../extensions/agent-tools/artifact-read.ts";

for (const encoding of ["utf8", "base64"]) {
  test(`structured ${encoding} byte pages reconstruct JSON across numeric and Unicode boundaries`, async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-artifact-number-boundary-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const path = join(cwd, "stdout");
    const source = '{"value":12345.6789,"label":"é😀"}';
    const bytes = Buffer.from(source);
    await writeFile(path, bytes);
    const id = "123e4567-e89b-42d3-a456-426614174000";
    const tool = createArtifactReadTool({ resolveArtifact: async (selected) => {
      assert.equal(selected, id);
      return { path, provenance: { capture: { state: "complete" } } };
    } });
    const chunks = [];
    let cursor = 0;
    let splitNumber = false;
    const numberStart = source.indexOf("12345");
    const numberEnd = source.indexOf(",");
    while (true) {
      const result = await tool.execute("numeric-boundary", {
        artifact_id: id, mode: "bytes", encoding, start_byte: cursor, max_bytes: 5,
      }, undefined, undefined, { cwd, mode: "json", hasUI: false });
      const page = result.structuredContent;
      assert.equal(page.ok, true);
      assert.equal(page.page.start_byte, cursor);
      const chunk = Buffer.from(page.data, encoding === "base64" ? "base64" : "utf8");
      assert.equal(chunk.length, page.page.end_byte - cursor);
      chunks.push(chunk);
      splitNumber ||= page.page.end_byte > numberStart && page.page.end_byte < numberEnd;
      if (!page.page.has_more) break;
      assert.ok(page.page.next_start_byte > cursor);
      cursor = page.page.next_start_byte;
    }
    assert.equal(splitNumber, true);
    assert.deepEqual(Buffer.concat(chunks), bytes);
    assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString("utf8")), JSON.parse(source));
  });
}
