import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

let executable = "rex";
const bundledRex = "/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex";

function rex(args: string[], input?: string): string {
  const result = spawnSync(executable, args, { encoding: "utf8", input, timeout: 10_000, maxBuffer: 80 * 1024 * 1024 });
  const error: NodeJS.ErrnoException | undefined = result.error;
  if (process.platform === "darwin" && executable === "rex" && error?.code === "ENOENT") {
    executable = bundledRex;
    return rex(args, input);
  }
  if (error) throw error;
  if (result.status !== 0) throw new Error(result.stderr.trim().slice(0, 500) || `rex ${args[0]} failed`);
  return result.stdout;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function id(kind: "session" | "block", value: unknown): string {
  if (typeof value !== "string" || !new RegExp(`^${kind}:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$`).test(value)) {
    throw new Error(`Use a full Rex ${kind} ID.`);
  }
  return value;
}

// Rex accepts a full block ID as the session selector, even after a tab moves.
function target(pane: string): string[] {
  return ["-s", pane, "-b", pane];
}

function call(pane: string, method: string): unknown {
  return JSON.parse(rex(["block", "call", ...target(pane), method]));
}

interface Status {
  state: string;
  stamp: string;
  owner: unknown;
}

function status(pane: string): Status | undefined {
  const data = call(pane, "program_status");
  if (!object(data) || !Array.isArray(data.records)) throw new Error("Invalid Rex status.");
  const roots = data.records.filter((item: unknown) => object(item) && !("id" in item));
  const root: unknown = roots[0];
  if (roots.length === 0) return undefined;
  if (
    roots.length !== 1 ||
    !object(root) ||
    root.app !== "pi" ||
    typeof root.state !== "string" ||
    typeof root.updated_at !== "string" ||
    !Number.isFinite(Date.parse(root.updated_at))
  ) {
    throw new Error("No unique Pi root status. Inspect the pane manually.");
  }
  return { state: root.state, stamp: root.updated_at, owner: root.owner };
}

// A suspended Pi can leave its status in a pane that now accepts shell input.
function inForeground(pane: string, owner: unknown): boolean {
  const info = call(pane, "process");
  return (
    object(owner) &&
    typeof owner.pid === "number" &&
    object(info) &&
    object(info.foreground) &&
    info.foreground.pid === owner.pid &&
    info.foreground.name === owner.name
  );
}

function capture(pane: string): string {
  return rex(["capture", ...target(pane), "--trim", "--unwrap"]);
}

// Bind the agent's check of the empty Pi editor to this pane, turn, and screen.
function editor(pane: string, current: Status, screen: string) {
  if (!object(current.owner) || !["idle", "done", "error"].includes(current.state)) return undefined;
  const rows = screen.split("\n");
  const bottom = rows.findLastIndex((row) => /^─+$/.test(row));
  const border = rows[bottom];
  if (!border || rows[bottom - 1] !== "" || rows[bottom - 2] !== border) return undefined;
  const token = createHash("sha256")
    .update(JSON.stringify([pane, current]))
    .update(screen)
    .digest("hex")
    .slice(0, 16);
  const offset = screen.length - rows.slice(bottom - 1).join("\n").length;
  const history = screen.slice(0, offset - border.length - 1);
  return { token, width: border.length, offset, history };
}

function preview(screen: string) {
  const tail = Buffer.from(screen.slice(-6000).split("\n").slice(-81).join("\n")).subarray(-6000).toString();
  process.stdout.write(tail === screen ? tail : `[earlier output omitted]\n${tail}`);
}

function show(pane: string, current: Status | undefined, screen: string, previous?: string) {
  const ready = current && editor(pane, current, screen);
  let next = pane;
  if (ready) next = `ask ${pane} ${ready.token}`;
  else if (current?.state === "working") next = `wait ${pane} ${current.stamp}`;
  else if (current && !current.owner) next = `${pane} (no process ID)`;
  console.log(`${current?.state ?? "no status"} | ${next}`);
  preview(previous && screen.startsWith(previous) ? screen.slice(previous.length) : screen);
}

async function wait(pane: string, stamp: string, previous?: string) {
  const start = performance.now();
  for (let delay = 150; performance.now() - start < 90_000; delay = Math.min(2000, delay * 2)) {
    await sleep(delay);
    const current = status(pane);
    if (current?.state === "working") continue;
    // A fast turn can skip working. The old done record cannot confirm submission.
    if (current?.stamp === stamp && current.state !== "blocked") {
      if (previous === undefined || performance.now() - start < 5000) continue;
      break;
    }
    // Let Pi draw the reply. Pre-turn compaction can briefly restore the last resting state.
    await sleep(150);
    const screen = capture(pane);
    if (current && ["done", "idle"].includes(current.state) && !isDeepStrictEqual(current, status(pane))) continue;
    if (current?.state !== "done") {
      preview(screen);
      throw new Error(`${pane} ${current?.state ?? "lost Pi status"}. No confirmed reply.`);
    }
    show(pane, current, screen, previous);
    return;
  }
  preview(capture(pane));
  throw new Error(`${pane} timed out. Do not resend. To continue: wait ${pane} ${stamp}`);
}

async function ask(pane: string, token: string) {
  const input = readFileSync(0, "utf8").replaceAll("\r\n", "\n");
  const prompt = input.trim().replaceAll("\t", "    ");
  if (!prompt || /^[!/]/.test(prompt) || /[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(input)) {
    throw new Error("Use plain prompt text without commands or control characters.");
  }
  const screen = capture(pane);
  const current = status(pane);
  const before = current && editor(pane, current, screen);
  if (!current || !before || before.token !== token || !inForeground(pane, current.owner)) {
    throw new Error(`${pane} not ready or changed. No input sent. Run inspect again.`);
  }
  const modes = call(pane, "modes");
  if (
    !object(modes) ||
    !Array.isArray(modes.modes) ||
    !modes.modes.some((mode: unknown) => object(mode) && mode.name === "bracketed_paste" && mode.set === true)
  ) {
    throw new Error(`${pane} does not have bracketed paste enabled. No input sent.`);
  }
  // Keep the editor on one row. Pi shows a marker for >10 lines, then expands it and
  // trims the blank lines on submission. A literal final backslash would escape Enter.
  // Allow up to three columns of Pi editor padding on each side.
  const compact = prompt.includes("\n") || Buffer.byteLength(prompt) >= before.width - 6 || prompt.endsWith("\\");
  const paste = compact ? prompt + "\n".repeat(10) : prompt;
  rex(["send", ...target(pane)], `\x1b[200~${paste}\x1b[201~`);
  for (const delay of [100, 200, 400, 800]) {
    await sleep(delay);
    const staged = capture(pane);
    if (staged === screen) continue;
    const row = staged.slice(before.offset, staged.indexOf("\n", before.offset));
    const text = row.replace(/^ {1,3}/, "");
    const match = compact
      ? Number(/^\[paste #\d+ \+(\d+) lines\]$/.exec(text)?.[1]) === paste.split("\n").length
      : text === prompt;
    const onlyEditorChanged = staged === screen.slice(0, before.offset) + row + screen.slice(before.offset);
    if (match && onlyEditorChanged && isDeepStrictEqual(status(pane), current) && inForeground(pane, current.owner)) {
      rex(["send-key", ...target(pane), "enter"]);
      return wait(pane, current.stamp, before.history);
    }
    preview(staged);
    break;
  }
  throw new Error(`${pane} paste not verified. No Enter sent. Inspect the pane. Do not paste again.`);
}

function list(session?: string) {
  const result: unknown = JSON.parse(
    rex(session ? ["block", "ls", "-s", id("session", session), "--json"] : ["ls", "--json"]),
  );
  const items = object(result) && (session ? result.blocks : result.sessions);
  if (!Array.isArray(items)) throw new Error("Invalid Rex listing.");
  for (const item of items) {
    if (object(item)) console.log(session ? item.block_id : item.session_id, item.label ?? "");
  }
}

async function start(dir: string, args: string[]) {
  if (args[0] === "--" && !process.env.REX_BLOCK) {
    list();
    throw new Error("Outside Rex, specify the session ID after DIR.");
  }
  const session = args[0] === "--" ? id("block", process.env.REX_BLOCK) : id("session", args.shift());
  if (args.shift() !== "--" || !args[0]) throw new Error("Use start DIR [SESSION] -- COMMAND.");
  if (!statSync(dir).isDirectory()) throw new Error("Specify a working directory.");
  const result: unknown = JSON.parse(
    rex(["run", "-s", session, "-c", resolve(dir), "--label", "pi-worker", "--focus=false", "--json", "--", ...args]),
  );
  const pane = id("block", object(result) && Array.isArray(result.block_ids) && result.block_ids[0]);
  console.log(`Started ${pane}`);
  const deadline = performance.now() + 10_000;
  // Pi reports idle before it finishes startup. Wait for the initial redraws to stop.
  let previous: string | undefined;
  while (performance.now() < deadline) {
    const current = status(pane);
    if (current) {
      const screen = capture(pane);
      if (current.state !== "idle" || (screen && screen === previous)) return show(pane, current, screen);
      previous = screen;
    }
    await sleep(300);
  }
  preview(capture(pane));
  throw new Error(`Startup not confirmed. Inspect ${pane} before you continue.`);
}

const usage =
  "worker.ts: list [SESSION], start DIR [SESSION] -- COMMAND, inspect BLOCK, ask BLOCK CHECK, wait BLOCK STAMP";

async function main([command, arg, ...args]: string[]) {
  if (!command || command === "--help") return console.log(usage);
  if (command === "list" && !args.length) return list(arg);
  if (command === "start" && arg) return start(arg, args);
  const pane = id("block", arg);
  if (pane === process.env.REX_BLOCK) throw new Error("Do not use your own pane.");
  if (args.length === 1 && args[0]) {
    if (command === "ask") return ask(pane, args[0]);
    if (command === "wait" && Number.isFinite(Date.parse(args[0]))) return wait(pane, args[0]);
  }
  if (command !== "inspect" || args.length) throw new Error(usage);
  const screen = capture(pane);
  show(pane, status(pane), screen);
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
