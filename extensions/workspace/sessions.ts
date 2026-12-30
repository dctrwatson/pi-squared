import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { canonicalPath } from "./git.ts";
import { WorkspaceError } from "./process.ts";
import type { PullRequest, WorkspaceMetadata } from "./types.ts";

export const WORKSPACE_SESSION_TYPE = "pi-workspace";
export const WORKSPACE_SESSION_NAME_TYPE = "pi-workspace-session-name";

export interface SessionHeader {
  type: "session";
  version?: number;
  id: string;
  timestamp: string;
  cwd: string;
}

export interface WorkspaceSessionSnapshot {
  header: SessionHeader;
  metadata?: WorkspaceMetadata;
}

interface ParsedWorkspaceMetadata {
  repository?: unknown;
  branch?: unknown;
  cwd?: unknown;
  pr?: unknown;
  prs?: unknown;
}

export interface SessionStore {
  create(metadata: WorkspaceMetadata): Promise<string>;
  fork(source: string, metadata: WorkspaceMetadata): Promise<string>;
  bind(session: string, metadata: WorkspaceMetadata): Promise<boolean>;
  rebind?(session: string, metadata: WorkspaceMetadata): Promise<boolean>;
  validate(session: string, metadata: WorkspaceMetadata): Promise<boolean>;
  validateSnapshot?(current: WorkspaceSessionSnapshot | undefined, metadata: WorkspaceMetadata): Promise<boolean>;
}

async function writeHeader(path: string, header: SessionHeader | null): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const content = header ?? {
    type: "session" as const,
    version: 3,
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    cwd: process.cwd(),
  };
  await writeFile(path, `${JSON.stringify(content)}\n`, { flag: "wx" });
}

async function ensurePersisted(manager: SessionManager): Promise<string> {
  const session = manager.getSessionFile();
  if (!session) throw new WorkspaceError("Pi session storage is disabled");
  try {
    await writeHeader(session, manager.getHeader());
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
  return session;
}

function toPullRequest(value: unknown): PullRequest | undefined {
  if (!value || typeof value !== "object") return undefined;
  if (
    !("number" in value && "url" in value && "baseRepository" in value) ||
    typeof value.number !== "number" ||
    typeof value.url !== "string" ||
    typeof value.baseRepository !== "string"
  )
    return undefined;
  const identity = { number: value.number, url: value.url, baseRepository: value.baseRepository };
  if ("referenceOnly" in value) return value.referenceOnly === true ? { ...identity, referenceOnly: true } : undefined;
  if (!("headRepository" in value && "headRef" in value)) return undefined;
  if (typeof value.headRepository !== "string" || typeof value.headRef !== "string") return undefined;
  return {
    ...identity,
    headRepository: value.headRepository,
    headRef: value.headRef,
    ...("headOid" in value && typeof value.headOid === "string" ? { headOid: value.headOid } : {}),
  };
}

function toMetadata(value: ParsedWorkspaceMetadata): WorkspaceMetadata | undefined {
  if (typeof value.repository !== "string" || typeof value.branch !== "string" || typeof value.cwd !== "string")
    return undefined;
  const items = value.prs === undefined ? (value.pr === undefined ? [] : [value.pr]) : value.prs;
  if (!Array.isArray(items)) return undefined;
  const prs: PullRequest[] = [];
  for (const item of items) {
    const pr = toPullRequest(item);
    if (!pr) return undefined;
    prs.push(pr);
  }
  return { repository: value.repository, branch: value.branch, cwd: value.cwd, ...(prs.length ? { prs } : {}) };
}

function sameRepository(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

export function samePullRequest(left: PullRequest | undefined, right: PullRequest | undefined): boolean {
  if (!left || !right) return left === right;
  if (
    left.number !== right.number ||
    left.url.toLowerCase() !== right.url.toLowerCase() ||
    !sameRepository(left.baseRepository, right.baseRepository)
  )
    return false;
  if (left.referenceOnly || right.referenceOnly) return left.referenceOnly === right.referenceOnly;
  return sameRepository(left.headRepository, right.headRepository) && left.headRef === right.headRef;
}

export function samePullRequests(left: readonly PullRequest[] = [], right: readonly PullRequest[] = []): boolean {
  return left.length === right.length && left.every((pr, index) => samePullRequest(pr, right[index]));
}

export async function workspaceMetadataMatches(left: WorkspaceMetadata, right: WorkspaceMetadata): Promise<boolean> {
  return (
    (await canonicalPath(left.repository)) === (await canonicalPath(right.repository)) &&
    left.branch === right.branch &&
    (await canonicalPath(left.cwd)) === (await canonicalPath(right.cwd)) &&
    samePullRequests(left.prs, right.prs)
  );
}

export async function readWorkspaceSession(session: string): Promise<WorkspaceSessionSnapshot | undefined> {
  try {
    const content = await readFile(session, "utf8");
    let header: SessionHeader | undefined;
    let metadata: WorkspaceMetadata | undefined;
    // Check every JSON line, but do not retain messages or tool output while we look for the last binding.
    for (const line of content.split("\n")) {
      if (!line) continue;
      const entry: { type?: string; cwd?: unknown; customType?: unknown; data?: ParsedWorkspaceMetadata } =
        JSON.parse(line);
      if (!header) {
        if (entry.type !== "session" || typeof entry.cwd !== "string") return undefined;
        header = entry as SessionHeader;
      } else if (entry.type === "custom" && entry.customType === WORKSPACE_SESSION_TYPE) {
        metadata = toMetadata(entry.data ?? {}) ?? metadata;
      }
    }
    return header ? { header, ...(metadata ? { metadata } : {}) } : undefined;
  } catch {
    return undefined;
  }
}

export function sessionHasAutomaticWorkspaceName(
  entries: ReadonlyArray<{ type: string; customType?: unknown; data?: unknown; name?: unknown }>,
  name: string | undefined,
): boolean {
  if (!name) return false;
  let nameIndex = -1;
  let markerIndex = -1;
  for (const [index, entry] of entries.entries()) {
    if (entry.type === "session_info") nameIndex = index;
    if (
      entry.type === "custom" &&
      entry.customType === WORKSPACE_SESSION_NAME_TYPE &&
      entry.data &&
      typeof entry.data === "object" &&
      (entry.data as { branch?: unknown }).branch === name
    ) {
      markerIndex = index;
    }
  }
  return markerIndex > nameIndex;
}

function setDefaultSessionName(manager: SessionManager, branch: string): void {
  const name = manager.getSessionName();
  if (name && !sessionHasAutomaticWorkspaceName(manager.getEntries(), name)) return;
  manager.appendSessionInfo(branch);
  manager.appendCustomEntry(WORKSPACE_SESSION_NAME_TYPE, { branch });
}

export class PiSessionStore implements SessionStore {
  readonly sessionDir: string | undefined;

  constructor(sessionDir?: string) {
    this.sessionDir = sessionDir;
  }

  async create(metadata: WorkspaceMetadata): Promise<string> {
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    const manager = SessionManager.create(metadata.cwd, this.sessionDir);
    const path = await ensurePersisted(manager);
    const persisted = SessionManager.open(path);
    setDefaultSessionName(persisted, metadata.branch);
    persisted.appendCustomEntry(WORKSPACE_SESSION_TYPE, metadata);
    if (!(await this.validate(path, metadata)))
      throw new WorkspaceError("Could not bind workspace metadata to the new Pi session");
    return path;
  }

  async fork(source: string, metadata: WorkspaceMetadata): Promise<string> {
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    const manager = SessionManager.forkFrom(source, metadata.cwd, this.sessionDir);
    const path = await ensurePersisted(manager);
    const persisted = SessionManager.open(path);
    setDefaultSessionName(persisted, metadata.branch);
    persisted.appendCustomEntry(WORKSPACE_SESSION_TYPE, metadata);
    if (!(await this.validate(path, metadata)))
      throw new WorkspaceError("Could not bind workspace metadata to the forked Pi session");
    return path;
  }

  async bind(session: string, expected: WorkspaceMetadata): Promise<boolean> {
    const current = await readWorkspaceSession(session);
    if (!current || (await canonicalPath(current.header.cwd)) !== (await canonicalPath(expected.cwd))) return false;
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    if (current.metadata) {
      if (!(await workspaceMetadataMatches(current.metadata, expected))) return false;
      try {
        setDefaultSessionName(SessionManager.open(session), expected.branch);
      } catch {
        return false;
      }
      return true;
    }
    try {
      const manager = SessionManager.open(session);
      setDefaultSessionName(manager, expected.branch);
      manager.appendCustomEntry(WORKSPACE_SESSION_TYPE, expected);
    } catch {
      return false;
    }
    return this.validate(session, expected);
  }

  async rebind(session: string, expected: WorkspaceMetadata): Promise<boolean> {
    const current = await readWorkspaceSession(session);
    if (!current?.metadata || (await canonicalPath(current.header.cwd)) !== (await canonicalPath(expected.cwd)))
      return false;
    if (
      (await canonicalPath(current.metadata.repository)) !== (await canonicalPath(expected.repository)) ||
      (await canonicalPath(current.metadata.cwd)) !== (await canonicalPath(expected.cwd)) ||
      !samePullRequests(current.metadata.prs, expected.prs)
    )
      return false;
    try {
      const { SessionManager } = await import("@earendil-works/pi-coding-agent");
      SessionManager.open(session).appendCustomEntry(WORKSPACE_SESSION_TYPE, expected);
    } catch {
      return false;
    }
    return this.validate(session, expected);
  }

  async validateSnapshot(current: WorkspaceSessionSnapshot | undefined, expected: WorkspaceMetadata): Promise<boolean> {
    if (!current?.metadata) return false;
    if ((await canonicalPath(current.header.cwd)) !== (await canonicalPath(expected.cwd))) return false;
    return workspaceMetadataMatches(current.metadata, expected);
  }

  async validate(session: string, expected: WorkspaceMetadata): Promise<boolean> {
    return this.validateSnapshot(await readWorkspaceSession(session), expected);
  }
}

export function workspaceMetadata(
  repository: string,
  branch: string,
  cwd: string,
  prs?: PullRequest[],
): WorkspaceMetadata {
  return {
    repository: resolve(repository),
    branch,
    cwd: resolve(cwd),
    ...(prs?.length ? { prs } : {}),
  };
}
