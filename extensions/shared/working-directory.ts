import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const WORKING_DIRECTORY_ENTRY = "session-working-directory";

/** Read only the active branch. A removed directory must not reset the selection. */
export function getWorkingDirectory(ctx: Pick<ExtensionContext, "cwd" | "sessionManager">): string {
  const entries = ctx.sessionManager?.getBranch?.() ?? [];
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry?.type !== "custom" || entry.customType !== WORKING_DIRECTORY_ENTRY) continue;
    const data: unknown = entry.data;
    if (typeof data === "object" && data !== null && "cwd" in data && typeof data.cwd === "string") return data.cwd;
  }
  return ctx.cwd;
}

export function resolveWorkingPath(base: string, value: string): string {
  const path = value.startsWith("@") ? value.slice(1) : value;
  if (path === "~") return homedir();
  return resolve(base, path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);
}

function withWorkingContext<T extends ExtensionContext>(ctx: T): T {
  const cwd = getWorkingDirectory(ctx);
  if (cwd === ctx.cwd) return ctx;
  // Keep non-enumerable tool APIs and guarded getters on the original context.
  return Object.create(ctx, { cwd: { value: cwd, enumerable: true } });
}

/** Give tool and command handlers the selected cwd, including search result paths. */
export function withWorkingDirectory(pi: ExtensionAPI): ExtensionAPI {
  return {
    ...pi,
    registerTool(tool) {
      pi.registerTool({
        ...tool,
        execute(id, params, signal, onUpdate, ctx) {
          return tool.execute(id, params, signal, onUpdate, withWorkingContext(ctx));
        },
      });
    },
    registerCommand(name, command) {
      pi.registerCommand(name, {
        ...command,
        handler: (args, ctx) => command.handler(args, withWorkingContext(ctx)),
      });
    },
  };
}
