import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import type { WorkspacePmRoot } from "../shared/workspace-pm.ts";
import { WorkspaceError } from "./process.ts";
import { publishWorkspaceFile, stableHash, type WorkspaceState } from "./state.ts";
import type { WorkspaceRecord } from "./types.ts";

// Git removes this directory with the worktree. A new checkout at the same path must not inherit ownership.
async function markerPath(state: WorkspaceState, cwd: string): Promise<string> {
  const directory = await state.git.absoluteGitDir(cwd);
  if (dirname(directory) !== join(state.commonDir, "worktrees")) {
    throw new WorkspaceError("The checkout is not a linked worktree of this repository");
  }
  return join(directory, "pi-workspace-id");
}

const OPEN_PREFIX = "pi-workspace-open-";

// A peer can adopt a linked checkout after plain Pi starts. The guard does not grant workspace tools.
export async function protectPlainCheckout(
  state: WorkspaceState,
  sessionId?: string,
): Promise<(() => Promise<void>) | undefined> {
  if (state.currentCwd === state.primaryCwd) return undefined;
  // Reload replaces the extension instance. The new instance must find the same guard without a gap.
  const owner = JSON.stringify({ pid: process.pid, hostname: hostname() });
  const id = sessionId ? stableHash(`${owner}:${sessionId}`, 32) : randomUUID();
  return state.withMutationLock(async () => {
    const directory = dirname(await markerPath(state, state.currentCwd));
    const path = join(directory, OPEN_PREFIX + id);
    await publishWorkspaceFile(path, owner, true);
    return () => unlink(path).catch(() => undefined);
  });
}

export async function assertNoPlainSession(state: WorkspaceState, cwd: string): Promise<void> {
  const directory = dirname(await markerPath(state, cwd));
  for (const name of await readdir(directory)) {
    if (!name.startsWith(OPEN_PREFIX)) continue;
    const path = join(directory, name);
    let owner: unknown;
    try {
      if (!(await lstat(path)).isFile()) throw new WorkspaceError("Not a regular file");
      owner = JSON.parse(await readFile(path, "utf8"));
    } catch (error) {
      // The Pi process can close after readdir().
      if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
      throw new WorkspaceError(`Cannot verify the checkout guard at ${path}`);
    }
    if (
      !owner ||
      typeof owner !== "object" ||
      !("pid" in owner) ||
      !("hostname" in owner) ||
      typeof owner.pid !== "number" ||
      typeof owner.hostname !== "string" ||
      (await state.processIsLive({ pid: owner.pid, hostname: owner.hostname }))
    ) {
      throw new WorkspaceError("Pi can still be open in this checkout");
    }
  }
}

export async function claimWorktree(state: WorkspaceState, cwd: string): Promise<{ id: string; marker: string }> {
  const marker = await markerPath(state, cwd);
  const id = randomUUID();
  try {
    await writeFile(marker, id, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    if (!(await lstat(marker)).isFile()) throw new WorkspaceError("Invalid workspace marker");
    const previous = await readFile(marker, "utf8");
    assertWorktreeId(previous);
    const config = await state.readWorkspaceConfig();
    const owner = config.sessionBranches.find((branch) => config.get(state.worktreeIdKey(branch)) === previous);
    if (owner)
      throw new WorkspaceError(
        `This checkout belongs to ${owner}. Switch back to that branch or use another worktree.`,
      );
    // A deleted branch or interrupted adoption can leave an unused marker. Keep its PM data separate.
    await unlink(marker);
    await writeFile(marker, id, { flag: "wx", mode: 0o600 });
  }
  return { id, marker };
}

function assertWorktreeId(id: string): void {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) {
    throw new WorkspaceError("Invalid workspace ID");
  }
}

export function durablePmPath(state: WorkspaceState, id: string): string {
  assertWorktreeId(id);
  return join(state.root, "pm", id);
}

export async function workspacePmRoot(
  state: WorkspaceState,
  record: WorkspaceRecord,
): Promise<WorkspacePmRoot | undefined> {
  const { worktreeId: id } = record;
  const source = await realpath(record.cwd);
  const managed = await state.git.isManagedWorktree(source, state);
  // Older Pi worktrees have the reserved src/pm layout but no ID. Never infer ownership from an ordinary sibling.
  let alias: string;
  if (managed) {
    if (id !== undefined) assertWorktreeId(id);
    alias = join(dirname(source), "pm");
  } else {
    if (id === undefined) return undefined;
    alias = durablePmPath(state, id);
  }
  // Recovery into the primary checkout can reuse the records, but never makes that checkout removable.
  if (source !== state.primaryCwd) {
    const marker = await markerPath(state, source);
    const saved = await readFile(marker, "utf8").catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
      throw error;
    });
    if (saved !== id) throw new WorkspaceError("The worktree no longer matches the workspace ID");
  }
  const root = await realpath(alias);
  if (
    (!managed && root !== alias) ||
    (await realpath(await state.git.run(["rev-parse", "--show-toplevel"], root))) !== root
  ) {
    throw new WorkspaceError("Workspace PM is not a Git worktree root");
  }
  return { source, alias, root };
}

export async function retainWorkspacePm(state: WorkspaceState, pm: WorkspacePmRoot): Promise<string> {
  const workspace = dirname(pm.source);
  if (pm.alias !== join(workspace, "pm")) return pm.root;
  let retained = pm.root;
  try {
    if ((await lstat(pm.alias)).isSymbolicLink()) {
      await unlink(pm.alias);
    } else {
      const archive = durablePmPath(state, randomUUID());
      await mkdir(dirname(archive), { recursive: true });
      await rename(pm.alias, archive);
      retained = archive;
    }
    await rmdir(workspace);
  } catch {
    // A legacy PM repository can be on another volume. Keep it in place. Never remove the parent recursively.
  }
  return retained;
}
