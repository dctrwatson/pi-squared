import { globSync } from "node:fs";
import { availableParallelism } from "node:os";
import { basename, resolve } from "node:path";
import { run } from "node:test";
import { spec } from "node:test/reporters";

// Start long Git workflows and process tests before short files. The npm
// script's glob determines suite membership, not these scheduling hints.
function priority(file: string): number {
  const name = basename(file).replace(/\.test\.(mjs|ts)$/, "");
  if (name === "workspace-prune" || name === "publish-pr-publish") return 0;
  if (name === "workspace-pr-link" || name === "workspace-session-state") return 1;
  if (name.startsWith("publish-pr-") || name.startsWith("address-pr-feedback-")) return 2;
  if (name.startsWith("workspace-")) return 3;
  if (name === "agent-tools-search-protocol" || name === "codemode-capture-guide") return 4;
  return 5;
}

const files = globSync(process.argv.slice(2));
if (!files.length) throw new Error("No test files matched");
files.sort((a, b) => priority(a) - priority(b) || a.localeCompare(b));

// Each file has its own process. Share compiled modules, not mutable state.
process.env.NODE_COMPILE_CACHE ??= resolve("node_modules/.cache/node");
// Do not sign fixture commits or apply the user's URL rewrites.
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

// Git integration tests start many child processes. More workers increase contention.
const tests = run({ files, concurrency: Math.min(8, availableParallelism()) });
if (process.env.TEST_TIMINGS === "1") {
  // The file completion time includes process startup and module loading.
  tests.on("test:complete", ({ name, details }) => {
    if (files.includes(name)) console.error(`${Math.round(details.duration_ms)} ms\t${name}`);
  });
}
tests.on("test:summary", ({ success }) => {
  if (!success) process.exitCode = 1;
});
tests.pipe(new spec()).pipe(process.stdout);
