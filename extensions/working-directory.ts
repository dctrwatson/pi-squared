import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { createLocalBashOperations, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createInteractiveShellHandler } from "./interactive-shell.ts";
import { getWorkingDirectory, resolveWorkingPath, WORKING_DIRECTORY_ENTRY } from "./shared/working-directory.ts";

const PATH_TOOLS = new Set(["read", "write", "edit", "find", "grep", "ls"]);
const CWD_TOOLS = new Set(["bash", "git", "gh", "launch_pi", "create_workspace"]);

export default function workingDirectory(pi: ExtensionAPI): void {
  const showStatus = (ctx: ExtensionContext) => {
    if (!ctx.hasUI) return;
    const cwd = getWorkingDirectory(ctx);
    if (cwd === ctx.cwd) {
      ctx.ui.setStatus("working-directory", undefined);
      return;
    }
    const home = homedir();
    const path = cwd === home ? "~" : cwd.startsWith(`${home}/`) ? `~${cwd.slice(home.length)}` : cwd;
    const display = /\p{Cc}/u.test(path) ? JSON.stringify(path) : path;
    ctx.ui.setStatus("working-directory", `cwd: ${display}`);
  };
  const select = (path: string, ctx: ExtensionContext) => {
    if (!path || path.includes("\0")) throw new Error("Supply a nonempty directory path without NUL.");
    const cwd = realpathSync(resolveWorkingPath(getWorkingDirectory(ctx), path));
    if (!statSync(cwd).isDirectory()) throw new Error(`Not a directory: ${path}`);
    pi.appendEntry(WORKING_DIRECTORY_ENTRY, { cwd });
    showStatus(ctx);
    return cwd;
  };

  pi.registerTool({
    name: "set_working_directory",
    label: "Set Working Directory",
    description: "Switch the session directory for file tools, shell commands, and user ! / !! commands.",
    promptSnippet: "Switch the session working directory",
    promptGuidelines: [
      "Use set_working_directory when you start work in a worktree. Worktree creation does not switch directories.",
    ],
    executionMode: "sequential",
    exposure: "model-only",
    parameters: Type.Object({
      path: Type.String({ description: "Directory, relative to the current session directory" }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const cwd = select(params.path, ctx);
      return { content: [{ type: "text", text: `Working directory: ${JSON.stringify(cwd)}` }], details: { cwd } };
    },
  });

  pi.registerCommand("cwd", {
    description: "Show or switch the session working directory: /cwd [path]",
    handler: async (args, ctx) => {
      await ctx.waitForIdle();
      try {
        const cwd = args.trim() ? select(args.trim(), ctx) : getWorkingDirectory(ctx);
        ctx.ui.notify(`Working directory: ${JSON.stringify(cwd)}`, "info");
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    },
  });

  pi.on("session_start", (_event, ctx) => showStatus(ctx));
  pi.on("session_tree", (_event, ctx) => showStatus(ctx));
  pi.on("before_agent_start", (event, ctx) => {
    event.systemPromptOptions.cwd = getWorkingDirectory(ctx);
  });

  pi.on("tool_call", (event, ctx) => {
    const cwd = getWorkingDirectory(ctx);
    if (cwd === ctx.cwd) return;
    const input: Record<string, unknown> = event.input;
    if (PATH_TOOLS.has(event.toolName)) {
      if (typeof input.path === "string") input.path = resolveWorkingPath(cwd, input.path);
      else if (["find", "grep", "ls"].includes(event.toolName)) input.path = cwd;
    } else if (CWD_TOOLS.has(event.toolName)) {
      const requested = typeof input.cwd === "string" ? input.cwd : undefined;
      const path =
        event.toolName === "launch_pi" || event.toolName === "create_workspace" ? requested?.trim() : requested;
      const target = path === undefined ? cwd : resolveWorkingPath(cwd, path);
      const schema = pi.getAllTools().find((tool) => tool.name === event.toolName)?.parameters;
      const properties = schema && "properties" in schema ? schema.properties : undefined;
      const supportsCwd = typeof properties === "object" && properties !== null && "cwd" in properties;
      if (event.toolName === "bash" && !supportsCwd) {
        // Built-in Bash has no cwd parameter. Fail closed if the directory is gone.
        if (typeof input.command === "string")
          input.command = `cd -- '${target.replaceAll("'", "'\\''")}' && {\n${input.command}\n}`;
      } else {
        input.cwd = target;
      }
    }
  });

  const interactive = createInteractiveShellHandler();
  pi.on("user_bash", (event, ctx) => {
    if (event.excludeFromContext && ctx.mode === "tui") return interactive(event, ctx);
    const cwd = getWorkingDirectory(ctx);
    if (cwd === ctx.cwd) return;
    let shellPath = pi.getSettings().shellPath;
    if (shellPath === "~" || shellPath?.startsWith("~/")) shellPath = resolveWorkingPath(ctx.cwd, shellPath);
    else if (shellPath?.startsWith("file://")) shellPath = fileURLToPath(shellPath);
    const local = createLocalBashOperations({ shellPath });
    return { operations: { exec: (command, _cwd, options) => local.exec(command, cwd, options) } };
  });
}
