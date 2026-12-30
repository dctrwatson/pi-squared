import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";

const run = promisify(execFile);
const githubOrigin = /^(?:(?:https|ssh):\/\/)?(?:[^/\s@]+@)?github\.com(?::\d+)?[:/]([\w-]+\/[\w.-]+?)(?:\.git)?\/?$/i;

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

async function readConfig() {
  const file = join(getAgentDir(), "conditional-skills.json");
  let value: unknown;
  try {
    value = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw new Error(`Cannot read or parse ${file}`);
  }

  if (
    !value ||
    typeof value !== "object" ||
    !("skills" in value) ||
    !isStringList(value.skills) ||
    !value.skills.every((path) => isAbsolute(path) || path.startsWith("~/")) ||
    !("excludeRepos" in value) ||
    !isStringList(value.excludeRepos) ||
    !value.excludeRepos.every((repo) => /^[\w-]+\/[\w.-]+$/.test(repo))
  ) {
    throw new Error(`Expected skills (absolute or ~/ paths) and excludeRepos (owner/repo names) in ${file}`);
  }
  return {
    skillPaths: value.skills.map((path) => (path.startsWith("~/") ? join(homedir(), path.slice(2)) : path)),
    excluded: value.excludeRepos.map((repo) => repo.toLowerCase()),
  };
}

export default function conditionalSkills(pi: ExtensionAPI) {
  pi.on("resources_discover", async ({ cwd }) => {
    const config = await readConfig();
    if (!config) return;

    // Ask Git so that subdirectories and linked worktrees use the same origin.
    const origin = await run("git", ["remote", "get-url", "origin"], { cwd, timeout: 3000 }).catch(() => undefined);
    const repo = origin && githubOrigin.exec(origin.stdout.trim())?.[1]?.toLowerCase();
    if (!repo || config.excluded.includes(repo)) return;
    return { skillPaths: config.skillPaths };
  });
}
