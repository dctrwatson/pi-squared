import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const [directory, mode] = process.argv.slice(2);
let stopping = false;
let signals = 0;
const keepAlive = setInterval(() => {}, 1_000);

function shutdown() {
  if (mode === "unresponsive" || stopping) return;
  stopping = true;
  setTimeout(() => {
    writeFileSync(join(directory, "credentials.json"), JSON.stringify({ persisted: true }));
    clearInterval(keepAlive);
    process.exit(0);
  }, mode === "cleanup" ? 1_300 : 0);
}

// Match RPC: EOF and one signal permit cleanup; a repeated signal forces exit.
process.on("SIGTERM", () => {
  signals++;
  if (signals > 1) process.exit(2);
  shutdown();
});
process.stdin.on("end", () => {
  writeFileSync(join(directory, "stdin-closed"), "");
  shutdown();
});
const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  const request = JSON.parse(line);
  if (mode === "startup") {
    process.stdout.write(`${JSON.stringify({ type: "startup_waiting" })}\n`);
    return;
  }
  process.stdout.write(`${JSON.stringify({ type: "response", id: request.id, success: true, data: {} })}\n`);
});
