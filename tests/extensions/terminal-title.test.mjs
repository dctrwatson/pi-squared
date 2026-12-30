import assert from "node:assert/strict";
import test from "node:test";
import terminalTitle from "../../extensions/terminal-title.ts";

function setup() {
  const tools = new Map();
  const titles = [];
  terminalTitle({ registerTool: (tool) => tools.set(tool.name, tool) });
  const ctx = { hasUI: true, ui: { setTitle: (title) => titles.push(title) } };
  const execute = (title, context = ctx) =>
    tools.get("set_terminal_title").execute("test", { title }, undefined, undefined, context);
  return { execute, titles };
}

test("terminal title is sent to Pi's UI as the unchanged string", async () => {
  const { execute, titles } = setup();
  const input = ["repo#123", "  Résumé 👩‍💻  ", ""];
  for (const title of input) {
    assert.equal((await execute(title)).details.sent, true);
  }
  assert.deepEqual(titles, input);
});

test("terminal title rejects C0, DEL, and C1 control characters without calling the UI", async () => {
  const { execute, titles } = setup();
  for (const title of ["A\x00B", "A\x07B", "A\x1b\\B", "A\nB", "A\x7fB", "A\x9cB", "A\x9dB"]) {
    await assert.rejects(execute(title));
  }
  assert.deepEqual(titles, []);
});

test("terminal title tool does not access the UI when Pi has no UI", async () => {
  const { execute } = setup();
  const result = await execute("repo#123", { hasUI: false });
  assert.equal(result.details.sent, false);
});
