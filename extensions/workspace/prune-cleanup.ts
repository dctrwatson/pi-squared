import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { WorkspacePmRoot } from "../shared/workspace-pm.ts";
import { retainWorkspacePm } from "./pm.ts";
import { WorkspaceError } from "./process.ts";
import type { WorkspaceConfigSnapshot, WorkspaceState } from "./state.ts";

const CLEANUP_KEY = "pi-workspace.prune-cleanup";
const RETAINED_PM = "pi-workspace-retained-pm";

interface PruneCleanup {
  branch: string;
  cwd: string;
  session: string;
  pm: WorkspacePmRoot;
}

export async function prunePathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

export async function readPruneCleanup(state: WorkspaceState): Promise<PruneCleanup | undefined> {
  return parsePruneCleanup(await state.getConfigValues(CLEANUP_KEY));
}

export function assertNoPendingPrune(config: WorkspaceConfigSnapshot, branch: string): void {
  if (parsePruneCleanup(config.getAll(CLEANUP_KEY))?.branch === branch) {
    throw new WorkspaceError(`Run piw prune to finish cleanup for ${branch} before you change this workspace`);
  }
}

function parsePruneCleanup(values: string[]): PruneCleanup | undefined {
  if (!values.length) return undefined;
  try {
    const entry = JSON.parse(values[0] ?? "") as Partial<PruneCleanup> | null;
    if (
      values.length === 1 &&
      entry &&
      typeof entry.branch === "string" &&
      entry.branch &&
      typeof entry.cwd === "string" &&
      isAbsolute(entry.cwd) &&
      typeof entry.session === "string" &&
      isAbsolute(entry.session) &&
      entry.pm?.source === entry.cwd &&
      typeof entry.pm.alias === "string" &&
      isAbsolute(entry.pm.alias) &&
      typeof entry.pm.root === "string" &&
      isAbsolute(entry.pm.root)
    ) {
      return { branch: entry.branch, cwd: entry.cwd, session: entry.session, pm: entry.pm };
    }
  } catch {
    // Do not use a record with invalid data to clear workspace state.
  }
  throw new WorkspaceError("Invalid prune cleanup record in local Git config");
}

export async function recordPruneCleanup(state: WorkspaceState, entry: PruneCleanup): Promise<void> {
  if (await readPruneCleanup(state)) throw new WorkspaceError("An earlier prune needs cleanup. Run piw prune again");
  // Write this record before removing the checkout. A config write error must leave the checkout intact.
  await state.setConfig(CLEANUP_KEY, JSON.stringify(entry));
}

export async function canReuseRetainedPm(state: WorkspaceState, branch: string): Promise<boolean> {
  const marker = join(state.workspacePath(branch), RETAINED_PM);
  const pm = state.workspacePmPath(branch);
  if (
    !(await prunePathExists(marker)) ||
    !(await lstat(marker)).isFile() ||
    (await readFile(marker, "utf8")) !== branch ||
    !(await prunePathExists(pm)) ||
    (await realpath(pm)) !== pm
  ) {
    return false;
  }
  const top = await state.git.tryRun(["rev-parse", "--show-toplevel"], pm);
  return top.ok && top.stdout.trim() === pm;
}

export async function finishPruneCleanup(state: WorkspaceState, entry: PruneCleanup): Promise<boolean> {
  const { branch, cwd, session, pm } = entry;
  const worktrees = await state.git.worktrees();
  const registered = worktrees.find((worktree) => worktree.cwd === cwd);
  if (await prunePathExists(cwd)) {
    if (registered?.branch !== branch) throw new WorkspaceError("The checkout path changed since prune");
    // Git did not remove the checkout. Keep all binding data and check eligibility again before any removal.
    await state.unsetConfig(CLEANUP_KEY);
    return false;
  }
  if (registered || worktrees.some((worktree) => worktree.branch === branch)) {
    throw new WorkspaceError("A checkout is still registered for this prune. Check git worktree list");
  }
  if (cwd === state.worktreePath(branch) && pm.root === state.workspacePmPath(branch) && pm.alias === pm.root) {
    const marker = join(state.workspacePath(branch), RETAINED_PM);
    if (!(await prunePathExists(marker)) && (await realpath(pm.root)) === pm.root) {
      // Mark this path for reuse. Do not initialize or move the retained Git repository.
      await writeFile(marker, branch, { flag: "wx", mode: 0o600 });
    }
  }
  const config = await state.readWorkspaceConfig();
  const bindings = config.getAll(state.sessionKey(branch));
  if (bindings.length) {
    const binding = await state.getWorkspaceSnapshot(branch, config);
    if (bindings.length !== 1 || bindings[0] !== session || binding?.record.cwd !== cwd) {
      throw new WorkspaceError("The workspace binding changed since prune");
    }
    const lease = await state.readLease(session, true);
    if (lease && (await state.processIsLive(lease))) throw new WorkspaceError("Workspace is active");
    await state.removeKnownStaleLease(session);
    await state.removeWorkspace(branch);
  }
  await retainWorkspacePm(pm);
  await state.unsetConfig(CLEANUP_KEY);
  return true;
}
