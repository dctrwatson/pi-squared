import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { GitRepository } from "./git.ts";
import { normalizeWorkspaceLabels, workspaceLabelText } from "./labels.ts";
import { conciseProcessError, WorkspaceError } from "./process.ts";
import { rememberWorkspaceRepository } from "./registry.ts";
import { readWorkspaceSession, type WorkspaceSessionSnapshot } from "./sessions.ts";
import type { LeaseRecord, WorkspaceLabels, WorkspaceRecord } from "./types.ts";

const CONFIG_PREFIX = "pi-workspace";
const MUTATION_LOCK_REF = "refs/pi-workspace/mutation-lock";
const MUTATION_LOCK_WAIT_MS = 5_000;

// Readers ignore the staging file. A hard link publishes a new record without replacing an existing one.
export async function publishWorkspaceFile(path: string, content: string, replace = false): Promise<void> {
  const temporary = join(dirname(path), `.pi-workspace-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
    if (replace) await rename(temporary, path);
    else await link(temporary, path);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

export interface WorkspaceRecordSnapshot {
  record: WorkspaceRecord;
  session: WorkspaceSessionSnapshot | undefined;
}

// Preserve all raw values for rollback. Git uses the last value for a single-key lookup.
export class WorkspaceConfigSnapshot {
  readonly sessionBranches: string[] = [];
  private readonly values = new Map<string, string[]>();

  constructor(output: string) {
    for (const entry of output.split("\0")) {
      if (!entry) continue;
      const separator = entry.indexOf("\n");
      const key = separator === -1 ? entry : entry.slice(0, separator);
      const values = this.values.get(key) ?? [];
      values.push(separator === -1 ? "" : entry.slice(separator + 1));
      this.values.set(key, values);
      const branch = /^branch\.(.+)\.pi-workspace-session$/s.exec(key)?.[1];
      if (branch) this.sessionBranches.push(branch);
    }
  }

  get(key: string): string | undefined {
    return this.values.get(key)?.at(-1)?.trim();
  }

  getAll(key: string): string[] {
    return this.values.get(key) ?? [];
  }

  snapshot(keys: readonly string[]): Map<string, string[]> {
    return new Map(keys.map((key) => [key, this.getAll(key)]));
  }
}

interface MutationLockOwner {
  version: 1;
  pid: number;
  hostname: string;
  token: string;
  startedAt: string;
}

function now(): string {
  return new Date().toISOString();
}

export function stableHash(value: string, length = 12): string {
  return createHash("sha256").update(value).digest("hex").slice(0, length);
}

function processIsLive(pid: number, ownerHost: string): boolean {
  if (ownerHost !== hostname() || !Number.isSafeInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

function sameUrl(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

export class WorkspaceState {
  readonly git: GitRepository;
  readonly commonDir: string;
  readonly primaryCwd: string;
  readonly currentCwd: string;

  constructor(git: GitRepository, commonDir: string, primaryCwd: string, currentCwd = primaryCwd) {
    this.git = git;
    this.commonDir = commonDir;
    this.primaryCwd = primaryCwd;
    this.currentCwd = currentCwd;
  }

  get root(): string {
    return join(this.commonDir, "pi-workspaces");
  }

  get stateRoot(): string {
    return join(this.root, ".state");
  }

  get leasesRoot(): string {
    return join(this.stateRoot, "leases");
  }

  get mutationLockRef(): string {
    return MUTATION_LOCK_REF;
  }

  workspacePath(branch: string): string {
    return join(this.root, stableHash(branch));
  }

  worktreePath(branch: string): string {
    return join(this.workspacePath(branch), "src");
  }

  workspacePmPath(branch: string): string {
    return join(this.workspacePath(branch), "pm");
  }

  sessionKey(branch: string): string {
    return `branch.${branch}.pi-workspace-session`;
  }

  nameKey(branch: string): string {
    return `branch.${branch}.pi-workspace-name`;
  }

  descriptionKey(branch: string): string {
    return `branch.${branch}.pi-workspace-description`;
  }

  prKey(branch: string): string {
    return `branch.${branch}.pi-workspace-pr`;
  }

  baseKey(branch: string): string {
    return `branch.${branch}.pi-workspace-base`;
  }

  baseOidKey(branch: string): string {
    return `branch.${branch}.pi-workspace-base-oid`;
  }

  worktreeIdKey(branch: string): string {
    return `branch.${branch}.pi-workspace-id`;
  }

  workspaceKeys(branch: string): string[] {
    return [
      this.prKey(branch),
      this.nameKey(branch),
      this.descriptionKey(branch),
      this.baseKey(branch),
      this.baseOidKey(branch),
      this.worktreeIdKey(branch),
      this.lastKey,
      this.sessionKey(branch),
    ];
  }

  get lastKey(): string {
    return `${CONFIG_PREFIX}.last`;
  }

  async getConfig(key: string): Promise<string | undefined> {
    const result = await this.git.tryRun(["config", "--local", "--get", key]);
    return result.ok ? result.stdout.trim() : undefined;
  }

  async getConfigValues(key: string): Promise<string[]> {
    const args = ["config", "--local", "--null", "--get-all", "--", key];
    const result = await this.git.runner.run("git", args, { cwd: this.git.cwd });
    if (result.code === 0) return result.stdout.split("\0").slice(0, -1);
    if (result.code === 1 && !result.stderr) return [];
    throw conciseProcessError("git", args, result);
  }

  async setConfig(key: string, value: string): Promise<void> {
    await this.git.run(["config", "--local", "--", key, value]);
  }

  async setConfigValues(key: string, values: readonly string[]): Promise<void> {
    const current = await this.getConfigValues(key);
    if (current.length <= values.length && current.every((value, index) => value === values[index])) {
      for (const value of values.slice(current.length)) {
        await this.git.run(["config", "--local", "--add", "--", key, value]);
      }
      return;
    }
    const [first, ...rest] = values;
    if (first === undefined) {
      await this.unsetConfig(key);
      return;
    }
    await this.git.run(["config", "--local", "--replace-all", "--", key, first]);
    for (const value of rest) await this.git.run(["config", "--local", "--add", "--", key, value]);
  }

  async unsetConfig(key: string): Promise<void> {
    const result = await this.git.tryRun(["config", "--local", "--unset-all", key]);
    if (!result.ok && result.stderr.trim() && !/no such section|no such key/i.test(result.stderr)) {
      throw new WorkspaceError(`Could not clear workspace state: ${result.stderr.trim()}`);
    }
  }

  async getWorkspaceLabels(branch: string, config?: WorkspaceConfigSnapshot): Promise<WorkspaceLabels> {
    const snapshot = config ?? (await this.readWorkspaceConfig());
    const name = workspaceLabelText(snapshot.get(this.nameKey(branch)));
    const description = workspaceLabelText(snapshot.get(this.descriptionKey(branch)));
    return { ...(name ? { name } : {}), ...(description ? { description } : {}) };
  }

  async putWorkspaceLabels(branch: string, labels: WorkspaceLabels): Promise<void> {
    const normalized = normalizeWorkspaceLabels(labels);
    for (const [key, value] of [
      [this.nameKey(branch), normalized.name],
      [this.descriptionKey(branch), normalized.description],
    ] as const) {
      if (value === undefined) continue;
      if (value) await this.setConfig(key, value);
      else await this.unsetConfig(key);
    }
  }

  async getWorkspace(branch: string): Promise<WorkspaceRecord | undefined> {
    return (await this.getWorkspaceSnapshot(branch, await this.readWorkspaceConfig()))?.record;
  }

  async getWorkspaceSnapshot(
    branch: string,
    config: WorkspaceConfigSnapshot,
  ): Promise<WorkspaceRecordSnapshot | undefined> {
    const session = config.get(this.sessionKey(branch));
    if (!session) return undefined;
    // Keep the checkout and links for diagnostics and explicit recovery, never for automatic resume.
    const stored = await readWorkspaceSession(session, true);
    const prUrls = config.getAll(this.prKey(branch));
    const baseBranch = config.get(this.baseKey(branch));
    const baseOid = config.get(this.baseOidKey(branch));
    const worktreeId = config.get(this.worktreeIdKey(branch));
    const labels = await this.getWorkspaceLabels(branch, config);
    const metadata = stored?.metadata;
    const prs = metadata?.prs?.filter((pr) => prUrls.some((url) => sameUrl(pr.url, url)));
    return {
      record: {
        version: 2,
        repository: metadata?.repository ?? this.commonDir,
        branch,
        ...(baseBranch ? { baseBranch } : {}),
        ...(baseOid ? { baseOid } : {}),
        ...(worktreeId !== undefined ? { worktreeId } : {}),
        ...labels,
        session,
        cwd: metadata?.cwd ?? stored?.header.cwd ?? this.commonDir,
        ...(prs?.length ? { prs } : {}),
        ...(prUrls?.length ? { prUrls } : {}),
        updatedAt: now(),
      },
      session: stored,
    };
  }

  async listWorkspaces(): Promise<WorkspaceRecord[]> {
    return (await this.listWorkspaceSnapshots()).map((snapshot) => snapshot.record);
  }

  async readWorkspaceConfig(): Promise<WorkspaceConfigSnapshot> {
    const args = [
      "config",
      "--local",
      "--null",
      "--get-regexp",
      "^branch\\..*\\.pi-workspace-(session|pr|base|base-oid|name|description|id|merge-cleanup)$|^pi-workspace\\.(last|prune-cleanup)$",
    ];
    const result = await this.git.runner.run("git", args, { cwd: this.git.cwd });
    if (result.code !== 0 && (result.code !== 1 || result.stderr)) throw conciseProcessError("git", args, result);
    return new WorkspaceConfigSnapshot(result.stdout);
  }

  async listWorkspaceSnapshots(): Promise<WorkspaceRecordSnapshot[]> {
    const config = await this.readWorkspaceConfig();
    const snapshots: WorkspaceRecordSnapshot[] = [];
    const snapshotsByBranch = new Map<string, Promise<WorkspaceRecordSnapshot | undefined>>();
    for (const branch of config.sessionBranches) {
      let snapshot = snapshotsByBranch.get(branch);
      if (!snapshot) {
        snapshot = this.getWorkspaceSnapshot(branch, config);
        snapshotsByBranch.set(branch, snapshot);
      }
      const record = await snapshot;
      if (record) snapshots.push(record);
    }
    return snapshots;
  }

  async rememberRepository(): Promise<void> {
    if (this.primaryCwd === this.commonDir) return;
    try {
      await rememberWorkspaceRepository(this.commonDir, this.primaryCwd);
    } catch {
      // The Git binding remains valid when the global index cannot be written.
    }
  }

  async putWorkspace(record: WorkspaceRecord): Promise<void> {
    const current: WorkspaceRecord = { ...record, ...normalizeWorkspaceLabels(record), version: 2 };
    await this.setConfig(this.sessionKey(current.branch), current.session);
    await this.setConfigValues(this.prKey(current.branch), current.prUrls ?? current.prs?.map((pr) => pr.url) ?? []);
    if (current.worktreeId) await this.setConfig(this.worktreeIdKey(current.branch), current.worktreeId);
    if (current.baseBranch) await this.setConfig(this.baseKey(current.branch), current.baseBranch);
    if (current.baseOid) await this.setConfig(this.baseOidKey(current.branch), current.baseOid);
    await this.putWorkspaceLabels(current.branch, current);
    await this.rememberRepository();
  }

  async putLast(record: WorkspaceRecord): Promise<void> {
    await this.setConfig(this.lastKey, record.branch);
  }

  async removeWorkspace(branch: string): Promise<void> {
    for (const key of this.workspaceKeys(branch)) {
      if (key !== this.lastKey || (await this.getLast()) === branch) await this.unsetConfig(key);
    }
  }

  async getLast(): Promise<string | undefined> {
    return this.getConfig(this.lastKey);
  }

  async snapshot(keys: readonly string[]): Promise<Map<string, string[]>> {
    const snapshot = new Map<string, string[]>();
    for (const key of keys) snapshot.set(key, await this.getConfigValues(key));
    return snapshot;
  }

  async restore(snapshot: ReadonlyMap<string, string[]>): Promise<void> {
    for (const [key, values] of snapshot) await this.setConfigValues(key, values);
  }

  leasePath(session: string): string {
    return join(this.leasesRoot, `${stableHash(session, 32)}.json`);
  }

  async readLease(session: string, strict = true): Promise<LeaseRecord | undefined> {
    const path = this.leasePath(session);
    try {
      if (!(await lstat(path)).isFile()) throw new WorkspaceError("Not a regular file");
      const lease: LeaseRecord = JSON.parse(await readFile(path, "utf8"));
      if (
        lease?.version !== 1 ||
        lease.session !== session ||
        lease.repository !== this.commonDir ||
        !Number.isSafeInteger(lease.pid) ||
        lease.pid <= 0 ||
        typeof lease.hostname !== "string" ||
        !lease.hostname ||
        typeof lease.branch !== "string" ||
        !lease.branch ||
        typeof lease.startedAt !== "string" ||
        typeof lease.updatedAt !== "string"
      ) {
        throw new WorkspaceError("Invalid workspace lease record");
      }
      return lease;
    } catch (error) {
      if (strict && !(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw new WorkspaceError(`Cannot verify the workspace lease at ${path}`);
      }
      return undefined;
    }
  }

  async processIsLive(lease: Pick<LeaseRecord, "pid" | "hostname">): Promise<boolean> {
    return processIsLive(lease.pid, lease.hostname);
  }

  async removeKnownStaleLease(session: string): Promise<boolean> {
    const lease = await this.readLease(session);
    if (!lease || (await this.processIsLive(lease))) return false;
    try {
      await unlink(this.leasePath(session));
      return true;
    } catch {
      return false;
    }
  }

  private async acquireLeaseUnsafe(record: WorkspaceRecord, ownerPid: number): Promise<LeaseRecord> {
    if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) throw new WorkspaceError("Workspace lease owner is invalid");
    await mkdir(this.leasesRoot, { recursive: true });
    const path = this.leasePath(record.session);
    const existing = await this.readLease(record.session);
    if (existing) {
      if (existing.pid === ownerPid && existing.hostname === hostname() && existing.session === record.session) {
        const refreshed: LeaseRecord = {
          ...existing,
          repository: record.repository,
          branch: record.branch,
          updatedAt: now(),
        };
        try {
          await publishWorkspaceFile(path, JSON.stringify(refreshed), true);
        } catch {
          throw new WorkspaceError(`Could not refresh the workspace lease at ${path}`);
        }
        return refreshed;
      }
      if (await this.processIsLive(existing)) {
        throw new WorkspaceError(`Workspace ${record.branch} is active in another Pi session`);
      }
      if (!(await this.removeKnownStaleLease(record.session))) {
        throw new WorkspaceError(`Could not repair stale workspace lease for ${record.branch}`);
      }
    }
    const lease: LeaseRecord = {
      version: 1,
      repository: record.repository,
      branch: record.branch,
      session: record.session,
      pid: ownerPid,
      hostname: hostname(),
      startedAt: now(),
      updatedAt: now(),
    };
    try {
      await publishWorkspaceFile(path, JSON.stringify(lease));
      return lease;
    } catch {
      const concurrent = await this.readLease(record.session);
      if (concurrent) throw new WorkspaceError(`Workspace ${record.branch} is active in another Pi session`);
      throw new WorkspaceError(`Could not acquire the workspace lease at ${path}`);
    }
  }

  async acquireLease(record: WorkspaceRecord, ownerPid = process.pid): Promise<LeaseRecord> {
    return this.withMutationLock(() => this.acquireLeaseUnsafe(record, ownerPid));
  }

  async acquireLeaseLocked(record: WorkspaceRecord, ownerPid = process.pid): Promise<LeaseRecord> {
    return this.acquireLeaseUnsafe(record, ownerPid);
  }

  async releaseLease(record: Pick<WorkspaceRecord, "branch" | "session">, ownerPid = process.pid): Promise<void> {
    const lease = await this.readLease(record.session, false);
    if (!lease || lease.pid !== ownerPid || lease.hostname !== hostname() || lease.session !== record.session) return;
    try {
      await unlink(this.leasePath(record.session));
    } catch {
      // Another process can repair a known stale lease.
    }
  }

  private mutationLockOwner(value: string | undefined): MutationLockOwner | undefined {
    try {
      const owner = value ? (JSON.parse(value) as Partial<MutationLockOwner>) : undefined;
      if (
        !owner ||
        owner.version !== 1 ||
        typeof owner.pid !== "number" ||
        !Number.isSafeInteger(owner.pid) ||
        owner.pid <= 0 ||
        typeof owner.hostname !== "string" ||
        !owner.hostname ||
        typeof owner.token !== "string" ||
        !owner.token ||
        typeof owner.startedAt !== "string"
      )
        return undefined;
      return owner as MutationLockOwner;
    } catch {
      return undefined;
    }
  }

  private async acquireProcessMutationLock(): Promise<() => Promise<boolean>> {
    const owner: MutationLockOwner = {
      version: 1,
      pid: process.pid,
      hostname: hostname(),
      token: randomUUID(),
      startedAt: now(),
    };
    const ownerOid = await this.git.writeBlob(JSON.stringify(owner));
    const zeroOid = "0".repeat(ownerOid.length);
    const deadline = performance.now() + MUTATION_LOCK_WAIT_MS;
    let pause = 20;
    do {
      if (await this.git.updateRef(this.mutationLockRef, ownerOid, zeroOid)) {
        return () => this.git.updateRef(this.mutationLockRef, undefined, ownerOid);
      }
      const currentOid = await this.git.refOid(this.mutationLockRef);
      if (currentOid) {
        const currentOwner = this.mutationLockOwner(await this.git.readBlob(currentOid));
        // A nested operation cannot wait for its own process. An unknown owner cannot be verified.
        if (!currentOwner || currentOwner.hostname !== owner.hostname || currentOwner.pid === owner.pid) break;
        if (
          !processIsLive(currentOwner.pid, currentOwner.hostname) &&
          (await this.git.updateRef(this.mutationLockRef, undefined, currentOid))
        ) {
          continue;
        }
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      await delay(Math.min(pause, remaining));
      pause = Math.min(pause * 2, 100);
    } while (performance.now() < deadline);
    throw new WorkspaceError("Another workspace operation is in progress");
  }

  async withMutationLock<T>(operation: () => Promise<T>): Promise<T> {
    const release = await this.acquireProcessMutationLock();
    let result: T;
    let released: boolean;
    try {
      result = await operation();
    } finally {
      // Retry a temporary Git ref conflict. Never start Pi with the launcher's PID and an unreleased lock.
      released = (await release()) || (await release());
    }
    if (!released)
      throw new WorkspaceError("Workspace operation completed, but Git could not release the workspace lock");
    return result;
  }

  async sessionRecency(session: string): Promise<number | undefined> {
    try {
      return (await stat(session)).mtimeMs;
    } catch {
      return undefined;
    }
  }
}
