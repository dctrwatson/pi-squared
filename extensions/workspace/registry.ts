import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export interface WorkspaceRepository {
  version: 1;
  commonDir: string;
  primaryCwd: string;
}

// Keep ordinary launches independent of the Pi SDK. Let Pi expand nonstandard paths and package overrides.
export async function workspaceAgentDir(): Promise<string> {
  const dir = process.env.PI_CODING_AGENT_DIR;
  if (!process.env.PI_PACKAGE_DIR) {
    if (!dir) return join(homedir(), ".pi", "agent");
    if (isAbsolute(dir)) return dir;
  }
  const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
  return getAgentDir();
}

async function registryRoot(): Promise<string> {
  return resolve(await workspaceAgentDir(), "workspace-repositories");
}

function repositoryKey(commonDir: string): string {
  return createHash("sha256").update(commonDir).digest("hex");
}

export async function rememberWorkspaceRepository(commonDir: string, primaryCwd: string): Promise<void> {
  const root = await registryRoot();
  const path = join(root, `${repositoryKey(commonDir)}.json`);
  const content = JSON.stringify({ version: 1, commonDir, primaryCwd } satisfies WorkspaceRepository);
  try {
    if ((await readFile(path, "utf8")) === content) return;
  } catch {
    // Create or replace the index entry when it cannot be read.
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  const temporary = join(root, `${repositoryKey(commonDir)}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

export async function readWorkspaceRepositories(): Promise<WorkspaceRepository[]> {
  const root = await registryRoot();
  let names: string[];
  try {
    names = await readdir(root);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
  const repositories: WorkspaceRepository[] = [];
  for (const name of names.sort()) {
    if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
    try {
      const entry = JSON.parse(await readFile(join(root, name), "utf8")) as Partial<WorkspaceRepository> | null;
      if (
        entry?.version !== 1 ||
        typeof entry.commonDir !== "string" ||
        !isAbsolute(entry.commonDir) ||
        typeof entry.primaryCwd !== "string" ||
        !isAbsolute(entry.primaryCwd) ||
        name !== `${repositoryKey(entry.commonDir)}.json`
      )
        continue;
      repositories.push(entry as WorkspaceRepository);
    } catch {
      // Ignore an invalid or unreadable index entry.
    }
  }
  return repositories;
}
