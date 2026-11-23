import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { type BigIntStats, constants } from "node:fs";
import { link, lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { WORKSPACE_PM_PREFIX, type WorkspacePmRoot } from "../shared/workspace-pm.ts";

export const MAX_FILE_BYTES = 1024 * 1024;
export const MAX_FILE_BATCH_ENTRIES = 32;
const MAX_PATH_BYTES = 512;

export type FileErrorCode =
  | "not_found"
  | "already_exists"
  | "invalid_path"
  | "invalid_input"
  | "invalid_encoding"
  | "no_match"
  | "ambiguous_match"
  | "overlapping_edits"
  | "limit_exceeded"
  | "duplicate_target"
  | "file_changed"
  | "io_error"
  | "cancelled";

export interface FileEntry {
  path: string;
  index: number;
}

export interface FileTarget extends FileEntry {
  absolutePath: string;
  root: string;
  pm?: WorkspacePmRoot;
}

export interface FileSnapshot {
  text: string;
  stat: BigIntStats;
}

export interface PlannedFile {
  target: FileTarget;
  original: FileSnapshot | null;
  text: string;
  noClobber?: boolean;
}

export interface FileBatchError {
  code: FileErrorCode;
  message: string;
  path?: string;
  index?: number;
  match_count?: number;
  candidates?: Array<{ match_at: { line: number; column: number }; nearby: { start_line: number; text: string } }>;
  committed?: string[];
}

export class FileMutationError extends Error {
  readonly detail: FileBatchError;

  constructor(
    code: FileErrorCode,
    message: string,
    entry?: FileEntry,
    extra?: Pick<FileBatchError, "match_count" | "candidates" | "committed">,
  ) {
    super(message);
    this.name = "FileMutationError";
    this.detail = { code, message, ...extra };
    if (entry) {
      this.detail.index = entry.index;
      if (Buffer.byteLength(entry.path) <= MAX_PATH_BYTES) this.detail.path = entry.path;
    }
  }
}

function filesystemCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

function mutationError(error: unknown, entry?: FileEntry): FileMutationError {
  if (error instanceof FileMutationError) return error;
  const code = filesystemCode(error);
  if (code === "ENAMETOOLONG") return new FileMutationError("invalid_path", "A path component is too long.", entry);
  return new FileMutationError("io_error", code ? `File operation failed (${code}).` : "File operation failed.", entry);
}

function checkCancelled(signal?: AbortSignal, entry?: FileEntry): void {
  if (signal?.aborted) throw new FileMutationError("cancelled", "File mutation cancelled.", entry);
}

function changed(entry: FileEntry): FileMutationError {
  return new FileMutationError("file_changed", "The file or its path changed after inspection.", entry);
}

function alreadyExists(entry: FileEntry): FileMutationError {
  return new FileMutationError("already_exists", "The file already exists.", entry);
}

function resolveTarget(root: string, entry: FileEntry, getPm?: () => WorkspacePmRoot | undefined): FileTarget {
  const path = entry.path.startsWith("@") ? entry.path.slice(1) : entry.path;
  if (Buffer.byteLength(entry.path) > MAX_PATH_BYTES) {
    throw new FileMutationError("limit_exceeded", `The path exceeds ${MAX_PATH_BYTES} bytes.`, entry);
  }
  if (path.endsWith(sep) || path.endsWith(`${sep}.`)) {
    throw new FileMutationError("invalid_path", "The path must not end with a directory component.", entry);
  }
  const isPm = path.startsWith(WORKSPACE_PM_PREFIX);
  const suffix = isPm ? path.slice(WORKSPACE_PM_PREFIX.length) : path;
  const parts = suffix.split(sep).filter((part) => part !== "" && part !== ".");
  if (isAbsolute(path) || !path.isWellFormed() || parts.length === 0 || parts.includes("..")) {
    throw new FileMutationError(
      "invalid_path",
      "Use a file path relative to the working directory, without '..'.",
      entry,
    );
  }
  if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(path)) {
    throw new FileMutationError("invalid_path", "The path contains a control character or line separator.", entry);
  }
  if (isPm) {
    const pm = getPm?.();
    if (!pm || pm.source !== root) {
      throw new FileMutationError(
        "invalid_path",
        "Use '../pm/' only from the source directory of an active managed workspace with a PM repository.",
        entry,
      );
    }
    return { ...entry, root: pm.root, absolutePath: join(pm.root, ...parts), pm };
  }
  return { ...entry, root, absolutePath: join(root, ...parts) };
}

function relativeTarget(root: string, path: string, entry: FileEntry): string {
  const suffix = relative(root, path);
  if (!suffix || isAbsolute(suffix) || suffix === ".." || suffix.startsWith(`..${sep}`)) {
    throw new FileMutationError("invalid_path", "The path must name a file below the working directory.", entry);
  }
  return suffix;
}

async function inspectPath(
  target: FileTarget,
  canonicalize = false,
): Promise<{ path: string; stat: BigIntStats | null }> {
  const { root, absolutePath, pm } = target;
  const suffix = relativeTarget(root, absolutePath, target);
  if (pm) {
    const resolved = await realpath(pm.alias).catch(() => undefined);
    const stat = await lstat(root, { bigint: true }).catch(() => undefined);
    if (resolved !== root || !stat?.isDirectory() || stat.dev !== pm.dev || stat.ino !== pm.ino) {
      throw changed(target);
    }
  } else if ((await realpath(root)) !== root || !(await lstat(root)).isDirectory()) {
    throw new FileMutationError("invalid_path", "The working directory changed.", target);
  }
  const parts = suffix.split(sep);
  let path = root;
  for (const [index, part] of parts.entries()) {
    const next = join(path, part);
    const stat = await lstat(next, { bigint: true }).catch((error: unknown) => {
      if (filesystemCode(error) === "ENOENT") return null;
      throw error;
    });
    if (!stat) {
      if (canonicalize && path !== root) path = await realpath(path);
      return { path: join(path, ...parts.slice(index)), stat: null };
    }
    const last = index === parts.length - 1;
    if (stat.isSymbolicLink() || (last ? !stat.isFile() : !stat.isDirectory())) {
      throw new FileMutationError("invalid_path", "Use a regular file path with no symbolic links.", target);
    }
    if (last) return { path: canonicalize ? await realpath(next) : next, stat };
    path = next;
  }
  throw new FileMutationError("invalid_path", "The path must name a file below the working directory.", target);
}

function sameStat(a: BigIntStats, b: BigIntStats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mode === b.mode &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

async function verifySnapshot(target: FileTarget, original: BigIntStats | null, noClobber = false): Promise<void> {
  try {
    const { stat } = await inspectPath(target);
    if (!original && stat && noClobber) throw alreadyExists(target);
    if (original ? !stat || !sameStat(stat, original) : stat !== null) throw changed(target);
  } catch (error) {
    if (
      (error instanceof FileMutationError && error.detail.code === "invalid_path") ||
      ["ENOENT", "ENOTDIR", "ELOOP"].includes(filesystemCode(error) ?? "")
    ) {
      throw changed(target);
    }
    throw error;
  }
}

export async function readFileSnapshot(
  target: FileTarget,
  signal?: AbortSignal,
  overwrite?: boolean,
): Promise<FileSnapshot | null> {
  try {
    checkCancelled(signal, target);
    const { stat } = await inspectPath(target);
    checkCancelled(signal, target);
    if (!stat) {
      if (overwrite !== undefined) return null;
      throw new FileMutationError("not_found", "The file does not exist.", target);
    }
    if (overwrite === false) throw alreadyExists(target);
    if (stat.size > MAX_FILE_BYTES) {
      throw new FileMutationError("limit_exceeded", `The file exceeds ${MAX_FILE_BYTES} bytes.`, target);
    }
    const handle = await open(target.absolutePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!sameStat(stat, await handle.stat({ bigint: true }))) throw changed(target);
      const bytes = Buffer.alloc(Number(stat.size) + 1);
      let length = 0;
      while (length < bytes.length) {
        checkCancelled(signal, target);
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length !== Number(stat.size) || !sameStat(stat, await handle.stat({ bigint: true }))) throw changed(target);
      await verifySnapshot(target, stat);
      checkCancelled(signal, target);
      try {
        return {
          text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length)),
          stat,
        };
      } catch {
        throw new FileMutationError("invalid_encoding", "The file is not valid UTF-8.", target);
      }
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes(filesystemCode(error) ?? "")) throw changed(target);
    throw mutationError(error, target);
  }
}

async function commitFile(file: PlannedFile, committed: string[], signal?: AbortSignal): Promise<void> {
  const { target, original, text, noClobber } = file;
  const directory = dirname(target.absolutePath);
  checkCancelled(signal, target);
  await verifySnapshot(target, original?.stat ?? null, noClobber);
  checkCancelled(signal, target);
  if (!original) {
    await mkdir(directory, { recursive: true });
    await verifySnapshot(target, null, noClobber);
  }
  checkCancelled(signal, target);
  const temporaryPath = join(directory, `.pi-mutation-${randomUUID()}`);
  const handle = await open(temporaryPath, "wx", original ? 0o600 : 0o666);
  try {
    try {
      checkCancelled(signal, target);
      await handle.writeFile(text, "utf8");
      if (original) await handle.chmod(Number(original.stat.mode & 0o777n));
    } finally {
      await handle.close();
    }
    await verifySnapshot(target, original?.stat ?? null, noClobber);
    checkCancelled(signal, target);
    if (original) {
      await rename(temporaryPath, target.absolutePath);
    } else {
      // Link the complete file without replacing a file that appeared after inspection.
      try {
        await link(temporaryPath, target.absolutePath);
      } catch (error) {
        if (filesystemCode(error) === "EEXIST") throw noClobber ? alreadyExists(target) : changed(target);
        throw error;
      }
    }
    committed.push(target.path);
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
  if (!original) await unlink(temporaryPath);
  checkCancelled(signal, target);
}

function foldMissingPath(path: string): string {
  // On macOS, a missing path can alias a different spelling on a case-insensitive volume.
  return path.normalize("NFD").toLowerCase().toUpperCase().normalize("NFD");
}

export async function runFileMutationBatch<T>(
  root: string,
  entries: readonly FileEntry[],
  signal: AbortSignal | undefined,
  plan: (targets: readonly FileTarget[]) => Promise<{ files: readonly PlannedFile[]; result: T }>,
  getPm?: () => WorkspacePmRoot | undefined,
): Promise<T> {
  checkCancelled(signal);
  if (entries.length === 0) throw new FileMutationError("invalid_input", "Supply at least one file entry.");
  if (entries.length > MAX_FILE_BATCH_ENTRIES) {
    throw new FileMutationError("limit_exceeded", `Use at most ${MAX_FILE_BATCH_ENTRIES} file entries.`);
  }
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(root);
    if (!(await lstat(canonicalRoot)).isDirectory()) {
      throw new FileMutationError("invalid_path", "The working directory must be a directory.");
    }
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(filesystemCode(error) ?? "")) {
      throw new FileMutationError("invalid_path", "The working directory does not exist.");
    }
    throw mutationError(error);
  }

  const targets: FileTarget[] = [];
  const distinct = new Map<string, FileTarget>();
  const existingByInode = new Map<string, string>();
  const foldedMissing = new Map<string, string>();
  const checkMissingAliases = process.platform === "darwin";
  for (const entry of entries) {
    checkCancelled(signal, entry);
    const target = resolveTarget(canonicalRoot, entry, getPm);
    try {
      const { path, stat } = await inspectPath(target, true);
      relativeTarget(target.root, path, target);
      target.absolutePath = path;
      if (stat) {
        // Replacing one hard link changes the snapshot of the other links.
        const inode = `${stat.dev}:${stat.ino}`;
        const other = existingByInode.get(inode);
        if (other !== undefined && other !== path) {
          throw new FileMutationError("duplicate_target", "The target is a hard link to another target.", target);
        }
        existingByInode.set(inode, path);
      } else if (checkMissingAliases) {
        const folded = foldMissingPath(path);
        const other = foldedMissing.get(folded);
        if (other !== undefined && other !== path) {
          throw new FileMutationError("duplicate_target", "The missing paths could name the same file.", target);
        }
        foldedMissing.set(folded, path);
      }
    } catch (error) {
      throw mutationError(error, entry);
    }
    targets.push(target);
    if (!distinct.has(target.absolutePath)) distinct.set(target.absolutePath, target);
  }
  for (const target of distinct.values()) {
    for (let parent = dirname(target.absolutePath); parent !== target.root; parent = dirname(parent)) {
      if (distinct.has(parent) || (checkMissingAliases && foldedMissing.has(foldMissingPath(parent)))) {
        throw new FileMutationError("invalid_path", "A target file cannot be a parent of another target.", target);
      }
    }
  }

  // Use one lock per resolved path and the same order for every batch.
  const locks = [...distinct.keys()].sort();
  const withLocks = async (index: number): Promise<T> => {
    checkCancelled(signal);
    const path = locks[index];
    if (path !== undefined) {
      try {
        return await withFileMutationQueue(path, () => withLocks(index + 1));
      } catch (error) {
        throw mutationError(error, distinct.get(path));
      }
    }
    const { files, result } = await plan(targets);
    checkCancelled(signal);
    // One bounded original and final per target limits the accepted payload to 64 MiB.
    const resolvedTargets = new Set(targets);
    const planned = new Set<string>();
    for (const { target, text } of files) {
      if (!resolvedTargets.has(target)) {
        throw new FileMutationError("invalid_input", "The plan contains an unknown file target.", target);
      }
      if (planned.has(target.absolutePath)) {
        throw new FileMutationError("duplicate_target", "The plan contains the same file target twice.", target);
      }
      planned.add(target.absolutePath);
      if (!text.isWellFormed())
        throw new FileMutationError("invalid_encoding", "The result is not valid Unicode.", target);
      if (Buffer.byteLength(text) > MAX_FILE_BYTES) {
        throw new FileMutationError("limit_exceeded", `The result exceeds ${MAX_FILE_BYTES} bytes.`, target);
      }
    }
    const committed: string[] = [];
    for (const file of files) {
      try {
        await commitFile(file, committed, signal);
      } catch (error) {
        const { detail } = mutationError(error, file.target);
        throw new FileMutationError(detail.code, detail.message, file.target, { committed });
      }
    }
    return result;
  };
  return withLocks(0);
}
