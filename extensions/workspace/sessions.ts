import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type * as Pi from "@earendil-works/pi-coding-agent";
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
  truncated?: true;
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

function parseSession(content: string): WorkspaceSessionSnapshot | undefined {
  let header: SessionHeader | undefined;
  let metadata: WorkspaceMetadata | undefined;
  // Check every line. Retain only the header and the last binding, not messages or tool output.
  const lines = content.trimEnd().split("\n");
  for (const [index, line] of lines.entries()) {
    if (!line) continue;
    let entry: { type?: string; cwd?: unknown; id?: unknown; customType?: unknown; data?: ParsedWorkspaceMetadata };
    try {
      entry = JSON.parse(line);
    } catch {
      if (header && metadata && index === lines.length - 1) return { header, metadata, truncated: true };
      return undefined;
    }
    if (!entry || typeof entry.type !== "string") return undefined;
    if (!header) {
      if (entry.type !== "session" || typeof entry.cwd !== "string" || typeof entry.id !== "string") return undefined;
      header = entry as SessionHeader;
    } else if (entry.type === "session") {
      return undefined;
    } else if (entry.type === "custom" && entry.customType === WORKSPACE_SESSION_TYPE) {
      metadata = toMetadata(entry.data ?? {});
      if (!metadata) return undefined;
    }
  }
  return header ? { header, ...(metadata ? { metadata } : {}) } : undefined;
}

export async function readWorkspaceSession(
  session: string,
  includeTruncated = false,
): Promise<WorkspaceSessionSnapshot | undefined> {
  try {
    const parsed = parseSession(await readFile(session, "utf8"));
    if (!parsed || (parsed.truncated && !includeTruncated)) return undefined;
    // A conflicting header cannot identify the checkout that a lease protects.
    if (
      parsed.metadata &&
      parsed.header.cwd !== parsed.metadata.cwd &&
      (await canonicalPath(parsed.header.cwd)) !== (await canonicalPath(parsed.metadata.cwd))
    )
      return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

export async function recoverTruncatedSession(source: string, expected: WorkspaceMetadata): Promise<string> {
  const content = (await readFile(source, "utf8")).trim();
  const parsed = parseSession(content);
  if (
    !parsed?.truncated ||
    !parsed.metadata ||
    !(await workspaceMetadataMatches(parsed.metadata, expected)) ||
    (await canonicalPath(parsed.header.cwd)) !== (await canonicalPath(expected.cwd))
  ) {
    throw new WorkspaceError(`Cannot verify the session prefix at ${source}`);
  }
  // Pi's forkFrom can append a newline to its input. Leave the damaged file byte-for-byte intact.
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const manager = SessionManager.create(expected.cwd, dirname(source));
  const path = manager.getSessionFile();
  if (!path) throw new WorkspaceError("Pi session storage is disabled");
  const header = {
    ...parsed.header,
    id: manager.getSessionId(),
    timestamp: new Date().toISOString(),
    parentSession: source,
  };
  const entries = content.slice(content.indexOf("\n"), content.lastIndexOf("\n") + 1);
  await writeFile(path, JSON.stringify(header) + entries, { flag: "wx", mode: 0o600 });
  return path;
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
  readonly #sessionDir;

  constructor(
    sessionDir?:
      | string
      | ((cwd: string, pi: Pick<typeof Pi, "parseArgs" | "SessionManager" | "SettingsManager">) => string | undefined),
  ) {
    this.#sessionDir = typeof sessionDir === "function" ? sessionDir : () => sessionDir;
  }

  static forLaunch(args: string[]): PiSessionStore {
    return new PiSessionStore((cwd, { parseArgs, SettingsManager }) => {
      const path =
        (args.length > 0 ? parseArgs(args).sessionDir : undefined) ||
        process.env.PI_CODING_AGENT_SESSION_DIR ||
        SettingsManager.create(cwd).getSessionDir();
      if (!path) return undefined;
      // piw starts Pi in the target checkout, not in the launcher's directory.
      if (path === "~") return homedir();
      if (path.startsWith("~/")) return join(homedir(), path.slice(2));
      if (path.startsWith("file://")) return fileURLToPath(path);
      return resolve(cwd, path);
    });
  }

  static forSession(manager: Pick<SessionManager, "getCwd" | "getSessionDir">): PiSessionStore {
    return new PiSessionStore((_, { SessionManager }) => {
      const path = manager.getSessionDir();
      // The extension API reports the effective directory, including the cwd-specific default.
      if (!path || path === SessionManager.create(manager.getCwd()).getSessionDir()) return undefined;
      return resolve(path);
    });
  }

  async create(metadata: WorkspaceMetadata): Promise<string> {
    const pi = await import("@earendil-works/pi-coding-agent");
    const { SessionManager } = pi;
    const manager = SessionManager.create(metadata.cwd, this.#sessionDir(metadata.cwd, pi));
    const path = await ensurePersisted(manager);
    const persisted = SessionManager.open(path);
    setDefaultSessionName(persisted, metadata.branch);
    persisted.appendCustomEntry(WORKSPACE_SESSION_TYPE, metadata);
    if (!(await this.validate(path, metadata)))
      throw new WorkspaceError("Could not bind workspace metadata to the new Pi session");
    return path;
  }

  async fork(source: string, metadata: WorkspaceMetadata): Promise<string> {
    const pi = await import("@earendil-works/pi-coding-agent");
    const { SessionManager } = pi;
    const manager = SessionManager.forkFrom(source, metadata.cwd, this.#sessionDir(metadata.cwd, pi));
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
    if (!current?.metadata || current.truncated) return false;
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
