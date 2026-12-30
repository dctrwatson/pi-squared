import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const OWNERSHIP_ENTRY = "rex-pr-ownership";
const BUNDLED_REX = "/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex";
const rexStatuses = new Set(["focused", "found", "not_found", "ambiguous"]);
const runFile = promisify(execFile);

function normalizePr(input: string): string | undefined {
  const id = input.trim().replace(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/([1-9][0-9]*)\/?$/i, "$1#$2");
  if (/^[a-z0-9-]+\/[a-z0-9_.-]+#[1-9][0-9]*$/i.test(id)) return id.toLowerCase();
  return undefined;
}

function restoreOwnership(ctx: ExtensionContext): string[] {
  const sessionId = ctx.sessionManager.getSessionId();
  // Ownership applies to the whole session, not to the active conversation branch.
  for (const entry of ctx.sessionManager.getEntries().reverse()) {
    if (entry.type !== "custom" || entry.customType !== OWNERSHIP_ENTRY) continue;
    const data = entry.data;
    // A fork can copy entries from its parent session.
    if (typeof data !== "object" || data === null || !("sessionId" in data) || data.sessionId !== sessionId) continue;
    if (!("prs" in data) || !Array.isArray(data.prs)) continue;
    const prs: unknown[] = data.prs;
    if (prs.every((pr): pr is string => typeof pr === "string" && normalizePr(pr) === pr)) {
      return [...new Set(prs)];
    }
  }
  return [];
}

async function findWindow(query: string, focus: boolean, signal: AbortSignal | undefined): Promise<string> {
  const args = ["do", "find_window", "--args", JSON.stringify({ query, focus }), "--json", "--autostart=false"];
  const options = { encoding: "utf8", signal, timeout: 5000, killSignal: "SIGKILL", maxBuffer: 65_536 } as const;
  try {
    try {
      return (await runFile("rex", args, options)).stdout;
    } catch (error) {
      if (process.platform !== "darwin" || !(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
      return (await runFile(BUNDLED_REX, args, options)).stdout;
    }
  } catch (error) {
    if (signal?.aborted) signal.throwIfAborted();
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new Error("Rex CLI not found.");
    }
    const stderr = error instanceof Error && "stderr" in error && typeof error.stderr === "string" ? error.stderr : "";
    throw new Error(stderr.trim().slice(0, 400) || "Rex window lookup failed.");
  }
}

export default function rexPr(pi: ExtensionAPI): void {
  const block = process.env.REX_BLOCK;
  const directory = join(homedir(), ".local", "state", "rex-pr");
  const record = join(directory, `${process.pid}.json`);
  let prs: string[] = [];

  function publish(): string | undefined {
    if (!block) return;
    const temp = `${record}.${randomUUID()}.tmp`;
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeFileSync(temp, JSON.stringify({ pid: process.pid, block, prs }), { flag: "wx", mode: 0o600 });
      renameSync(temp, record);
    } catch {
      try {
        rmSync(temp, { force: true });
        rmSync(record, { force: true });
      } catch {
        // The registry can be inaccessible. Keep the session entry for the next retry.
      }
      return "Could not publish PR ownership to Rex.";
    }
    return undefined;
  }

  pi.on("session_start", (_event, ctx) => {
    prs = restoreOwnership(ctx);
    const warning = publish();
    if (warning && ctx.hasUI) ctx.ui.notify(warning, "warning");
  });

  pi.on("session_shutdown", (_event, ctx) => {
    if (!block) return;
    try {
      rmSync(record, { force: true });
    } catch {
      if (ctx.hasUI) ctx.ui.notify("Could not remove PR ownership from Rex.", "warning");
    }
  });

  pi.registerTool({
    name: "rex_pr_ownership",
    label: "Rex PR Ownership",
    description: "Claim or disown a GitHub PR for this Pi session. Do not claim PRs for review only.",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("claim"), Type.Literal("disown")]),
      pr: Type.String({ description: "GitHub PR URL or owner/repo#123" }),
    }),
    async execute(_id, { action, pr: input }, _signal, _onUpdate, ctx) {
      const pr = normalizePr(input);
      if (!pr) throw new Error("Use a GitHub PR URL or owner/repo#123.");
      if (prs.includes(pr) !== (action === "claim")) {
        const next = action === "claim" ? [...prs, pr] : prs.filter((owned) => owned !== pr);
        pi.appendEntry(OWNERSHIP_ENTRY, { sessionId: ctx.sessionManager.getSessionId(), prs: next });
        prs = next;
      }
      const warning = publish();
      const text = `${action === "claim" ? "Claimed" : "Disowned"} ${pr}.${warning ? ` ${warning}` : ""}`;
      return { content: [{ type: "text", text }], details: undefined };
    },
  });

  pi.registerTool({
    name: "rex_find_window",
    label: "Find Rex Window",
    description: "Find a Rex window by title or PR. Focus it only if the match is unique (default).",
    parameters: Type.Object({
      query: Type.String({ minLength: 1 }),
      focus: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, { query, focus = true }, signal) {
      if (!query.trim()) throw new Error("Use a nonempty window query.");
      const stdout = await findWindow(query, focus, signal);
      let result: unknown;
      try {
        result = JSON.parse(stdout);
      } catch {
        throw new Error("Invalid Rex window lookup response.");
      }
      if (
        typeof result !== "object" ||
        result === null ||
        !("status" in result) ||
        typeof result.status !== "string" ||
        !rexStatuses.has(result.status)
      ) {
        throw new Error("Invalid Rex window lookup status.");
      }
      return { content: [{ type: "text", text: stdout.trim() }], details: undefined };
    },
  });
}
