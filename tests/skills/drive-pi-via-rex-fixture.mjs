import childProcess from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import timers from "node:timers/promises";
import { Editor } from "@earendil-works/pi-tui";

// Preload only in the worker CLI subprocess. Simulate Rex and elapsed time, not Pi's editor.
const state = JSON.parse(readFileSync("rex.json", "utf8"));
process.on("exit", () => writeFileSync("rex.json", JSON.stringify(state)));
state.elapsed = 0;
Object.defineProperty(performance, "now", { value: () => state.elapsed });
timers.setTimeout = async (ms) => {
  state.elapsed += ms;
};

const editor = new Editor(
  { terminal: { rows: 24 }, requestRender() {} },
  { borderColor: (s) => s },
  { paddingX: state.padding },
);
editor.onSubmit = (text) => {
  state.submitted = text;
};
if (state.draft) editor.setText(state.draft);

function respond(command, args, input) {
  switch (command) {
    case "run":
      return { block_ids: [state.pane] };
    case "program_status": {
      if (state.submitted && state.polls.length) state.root = state.polls.shift();
      if (state.input && !state.submitted && state.afterPaste) state.root = state.afterPaste;
      const child = { ...state.root, id: "child", app: "pi", state: "done" };
      return { records: state.root ? [state.root, child] : [child] };
    }
    case "modes":
      return { modes: [{ name: "bracketed_paste", set: !state.disablePaste }] };
    case "process":
      return { foreground: state.foreground ?? state.root.owner };
    case "send":
      state.input = input;
      editor.handleInput(state.received ?? input);
      return "";
    case "send-key":
      if (args.at(-1) !== "enter") throw new Error("Unexpected key");
      editor.handleInput("\r");
      return "";
    case "capture": {
      const rows = [state.startup?.shift() ?? state.history];
      if (state.submitted) rows.push(state.reply);
      // Rex removes the cursor markup and trailing spaces from each row.
      rows.push(...editor.render(80).map((line) => line.replace(/\x1b_pi:\/?fc\x07/g, "").trimEnd()));
      if (state.input && state.menu) rows.push("menu");
      return [...rows, "footer", ""].join("\n");
    }
    default:
      throw new Error(`Unexpected Rex command: ${command}`);
  }
}

childProcess.spawnSync = (executable, args, options) => {
  if (executable !== "rex" || options.shell) throw new Error("Expected a direct Rex invocation");
  state.calls.push(args);
  const command = args[0] === "block" && args[1] === "call" ? args.at(-1) : args[0];
  const result = respond(command, args, options.input);
  const stdout = typeof result === "string" ? result : JSON.stringify(result);
  return { status: command === state.fail ? 1 : 0, stdout, stderr: "" };
};
syncBuiltinESMExports();
