import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { SubagentRpcClient } from "../../extensions/subagents/rpc.ts";

const childScript = `
  const { createInterface } = require("node:readline");
  createInterface({ input: process.stdin }).on("line", (line) => {
    const { type, id } = JSON.parse(line);
    process.stdout.write(JSON.stringify({ type: "response", id, command: type, success: true, data: {} }) + "\\n");
  });
`;

test("RPC stdout delivers fragmented records and the final record at EOF", { timeout: 8_000 }, async (t) => {
  const outputs = [];
  let child;
  let closed;
  const client = new SubagentRpcClient({
    cwd: process.cwd(),
    args: [],
    invocation: { command: process.execPath, args: ["--input-type=commonjs", "--eval", childScript] },
    onProcess(process) {
      child = process;
      closed = once(process, "close");
    },
    onOutput(output) { outputs.push(output); },
    onExit() {},
  });
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  });
  await client.start();
  assert.deepEqual(outputs, [], "the matching startup response does not go to onOutput");

  // Inject chunks because the pipe can combine separate writes into one chunk.
  const writeChunk = (chunk) => child.stdout.emit("data", chunk);
  const block = Buffer.from("x".repeat(1024));
  const blockCount = 2048;
  const character = "📦";
  writeChunk(Buffer.from('{"type":"message","text":"'));
  for (let i = 0; i < blockCount; i++) writeChunk(block);
  for (const byte of Buffer.from(character)) writeChunk(Buffer.from([byte]));
  writeChunk(Buffer.from('"}\r'));
  assert.deepEqual(outputs, [], "CR does not complete a record before LF");

  writeChunk(Buffer.from('\n\nnot JSON\n[]\n{"type":"next"}\n{"type":"response","id":"unknown"}\n{"type":"tail",'));
  writeChunk(Buffer.from('"text":"no LF"}\r'));
  assert.equal(outputs.length, 3);
  assert.equal(outputs[0].type, "message");
  assert.ok(outputs[0].text === block.toString().repeat(blockCount) + character, "the large record keeps all text");
  assert.deepEqual(outputs.slice(1), [{ type: "next" }, { type: "response", id: "unknown" }]);

  child.stdin.end();
  const [code, signal] = await closed;
  assert.equal(code, 0);
  assert.equal(signal, null);
  assert.deepEqual(outputs.slice(3), [{ type: "tail", text: "no LF" }]);
});
