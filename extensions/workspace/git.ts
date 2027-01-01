import { constants } from "node:fs";
import { access, lstat, mkdir, realpath, symlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { conciseProcessError, NodeProcessRunner, type ProcessRunner, WorkspaceError } from "./process.ts";
import type { Worktree } from "./types.ts";

export interface RepositoryPaths {
  commonDir: string;
  primaryCwd: string;
  currentCwd: string;
  worktrees: readonly Worktree[];
}

async function existingPath(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function canonicalPath(path: string): Promise<string> {
  const absolute = resolve(path);
  try {
    return await realpath(absolute);
  } catch {
    return absolute;
  }
}

export class GitRepository {
  readonly runner: ProcessRunner;
  readonly cwd: string;

  constructor(cwd: string, runner: ProcessRunner = new NodeProcessRunner()) {
    this.cwd = cwd;
    this.runner = runner;
  }

  async run(args: string[], cwd = this.cwd): Promise<string> {
    const result = await this.runner.run("git", args, { cwd });
    if (result.code !== 0) throw conciseProcessError("git", args, result);
    return result.stdout.trim();
  }

  async tryRun(args: string[], cwd = this.cwd): Promise<{ ok: boolean; stdout: string; stderr: string }> {
    const result = await this.runner.run("git", args, { cwd });
    return { ok: result.code === 0, stdout: result.stdout, stderr: result.stderr };
  }

  async writeBlob(content: string): Promise<string> {
    const result = await this.runner.run("git", ["hash-object", "-w", "--stdin"], { cwd: this.cwd, stdin: content });
    if (result.code !== 0 || !/^[0-9a-f]+$/i.test(result.stdout.trim())) {
      throw conciseProcessError("git", ["hash-object"], result);
    }
    return result.stdout.trim();
  }

  async readBlob(oid: string): Promise<string | undefined> {
    const result = await this.tryRun(["cat-file", "-p", oid]);
    return result.ok ? result.stdout : undefined;
  }

  async refOid(ref: string): Promise<string | undefined> {
    const result = await this.tryRun(["rev-parse", "--verify", "--quiet", ref]);
    return result.ok && /^[0-9a-f]+$/i.test(result.stdout.trim()) ? result.stdout.trim() : undefined;
  }

  async updateRef(ref: string, value: string | undefined, oldValue: string): Promise<boolean> {
    const args =
      value === undefined
        ? ["update-ref", "--no-deref", "-d", ref, oldValue]
        : ["update-ref", "--no-deref", ref, value, oldValue];
    return (await this.tryRun(args)).ok;
  }

  private async runPath(args: string[], cwd = this.cwd): Promise<string> {
    const result = await this.runner.run("git", args, { cwd });
    if (result.code !== 0) throw conciseProcessError("git", args, result);
    return result.stdout.replace(/\n$/, "");
  }

  async absoluteGitDir(cwd = this.cwd): Promise<string> {
    return realpath(await this.runPath(["rev-parse", "--absolute-git-dir"], cwd));
  }

  async paths(): Promise<RepositoryPaths> {
    return this.resolvePaths(this.listWorktrees());
  }

  private async resolvePaths(list: Promise<Worktree[]>): Promise<RepositoryPaths> {
    const [topLevel, formattedCommonDir, worktrees] = await Promise.all([
      this.runPath(["rev-parse", "--show-toplevel"]),
      this.tryRun(["rev-parse", "--path-format=absolute", "--git-common-dir"]),
      list,
    ]);
    const formattedPath = formattedCommonDir.stdout.replace(/\n$/, "");
    const commonDirValue =
      formattedCommonDir.ok && isAbsolute(formattedPath)
        ? formattedPath
        : await this.runPath(["rev-parse", "--git-common-dir"]);
    const [commonDir, currentCwd] = await Promise.all([
      canonicalPath(resolve(this.cwd, commonDirValue)),
      canonicalPath(topLevel),
    ]);
    const primary = worktrees[0];
    if (!primary) throw new WorkspaceError("Git did not report a primary checkout");
    if (primary.cwd !== currentCwd) {
      if (!worktrees.slice(1).some((worktree) => worktree.cwd === currentCwd)) {
        // Git can list the main Git directory instead of the checkout that contains its gitfile.
        const gitDir = await this.absoluteGitDir();
        if (gitDir !== commonDir) throw new WorkspaceError(`Git did not report the checkout at ${currentCwd}`);
        primary.cwd = currentCwd;
      } else if (primary.cwd === commonDir) {
        const worktree = await this.tryRun(["config", "--local", "--path", "--get", "core.worktree"]);
        const configuredPath = worktree.stdout.replace(/\n$/, "");
        // A separate Git directory can lack a reverse link. Keep the admin path as a sentinel for
        // callers that only need the linked checkout. Never select it as a source directory.
        if (!worktree.ok || !configuredPath) return { commonDir, primaryCwd: commonDir, currentCwd, worktrees };
        const candidate = resolve(commonDir, configuredPath);
        const verified = await this.tryRun(["rev-parse", "--absolute-git-dir", "--show-toplevel"], candidate);
        const source = await canonicalPath(candidate);
        if (!verified.ok || verified.stdout !== `${commonDir}\n${source}\n`) {
          throw new WorkspaceError(`Cannot verify the primary checkout at ${candidate}`);
        }
        primary.cwd = source;
      }
    }
    return { commonDir, primaryCwd: primary.cwd, currentCwd, worktrees };
  }

  async branch(cwd = this.cwd): Promise<string> {
    const result = await this.tryRun(["symbolic-ref", "--quiet", "--short", "HEAD"], cwd);
    if (!result.ok || !result.stdout.trim())
      throw new WorkspaceError("Workspace commands require a checked out branch");
    return result.stdout.trim();
  }

  async branchOid(cwd = this.cwd): Promise<string> {
    return this.run(["rev-parse", "--verify", "HEAD^{commit}"], cwd);
  }

  async localBranchOid(branch: string): Promise<string | undefined> {
    return this.refOid(`refs/heads/${branch}`);
  }

  private async localRefNames(prefixes: readonly string[]): Promise<string[]> {
    const result = await this.tryRun(["for-each-ref", "--format=%(refname:short)", ...prefixes]);
    if (!result.ok) throw new WorkspaceError("Could not list local Git refs");
    return [
      ...new Set(
        result.stdout
          .split("\n")
          .map((ref) => ref.trim())
          .filter(Boolean),
      ),
    ].sort();
  }

  async localBranches(): Promise<string[]> {
    return this.localRefNames(["refs/heads"]);
  }

  async localRefs(): Promise<string[]> {
    return this.localRefNames(["refs/heads", "refs/tags"]);
  }

  async localBranchForRef(ref: string, cwd = this.cwd): Promise<string | undefined> {
    const result = await this.tryRun(["rev-parse", "--symbolic-full-name", ref], cwd);
    const resolved = result.ok ? result.stdout.trim() : "";
    return resolved.startsWith("refs/heads/") ? resolved.slice("refs/heads/".length) : undefined;
  }

  async hasCommit(oid: string): Promise<boolean> {
    return (await this.tryRun(["cat-file", "-e", `${oid}^{commit}`])).ok;
  }

  async fetchCommit(repository: string, oid: string): Promise<void> {
    await this.run(["fetch", "--no-tags", repository, oid]);
    if (!(await this.hasCommit(oid))) throw new WorkspaceError("Could not obtain the pull request head commit");
  }

  async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    return (await this.tryRun(["merge-base", "--is-ancestor", ancestor, descendant])).ok;
  }

  async fastForward(cwd: string, oid: string): Promise<void> {
    await this.run(["merge", "--ff-only", oid], cwd);
  }

  async resetHard(cwd: string, oid: string): Promise<void> {
    await this.run(["reset", "--hard", oid], cwd);
  }

  async updateBranch(branch: string, oid: string, previousOid: string): Promise<void> {
    if (!(await this.updateRef(`refs/heads/${branch}`, oid, previousOid))) {
      throw new WorkspaceError(`Could not update branch ${branch}`);
    }
  }

  async worktrees(): Promise<Worktree[]> {
    const worktrees = await this.listWorktrees();
    const primary = worktrees[0];
    // Keep a normal worktree refresh to one Git process.
    if (!primary || !(await existingPath(join(primary.cwd, ".git")))) {
      await this.resolvePaths(Promise.resolve(worktrees));
    }
    return worktrees;
  }

  private async listWorktrees(): Promise<Worktree[]> {
    const nulOutput = await this.tryRun(["worktree", "list", "--porcelain", "-z"]);
    const output = nulOutput.ok ? nulOutput.stdout : await this.run(["worktree", "list", "--porcelain"]);
    const records: Worktree[] = [];
    let cwd: string | undefined;
    let branch: string | undefined;
    let detached = false;
    let locked = false;
    const flush = () => {
      if (!cwd) return;
      records.push({ cwd, branch, detached, ...(locked ? { locked } : {}) });
      locked = false;
      cwd = undefined;
      branch = undefined;
      detached = false;
    };
    for (const line of output.split(nulOutput.ok ? "\0" : "\n")) {
      if (!line) {
        flush();
        continue;
      }
      if (line.startsWith("worktree ")) {
        cwd = line.slice("worktree ".length);
        if (!nulOutput.ok && cwd.startsWith('"')) throw new WorkspaceError("Git reported a quoted worktree path");
      } else if (line.startsWith("branch refs/heads/")) branch = line.slice("branch refs/heads/".length);
      else if (line === "detached") detached = true;
      else if (line === "locked" || line.startsWith("locked ")) locked = true;
    }
    flush();
    return Promise.all(records.map(async (record) => ({ ...record, cwd: await canonicalPath(record.cwd) })));
  }

  async findWorktree(branch: string): Promise<Worktree | undefined> {
    return (await this.worktrees()).find((worktree) => worktree.branch === branch);
  }

  async isManagedWorktree(
    cwd: string,
    knownPaths?: Pick<RepositoryPaths, "commonDir" | "primaryCwd">,
  ): Promise<boolean> {
    const resolved = await canonicalPath(cwd);
    const paths = knownPaths ?? (await this.paths());
    const workspace = dirname(resolved);
    const root = dirname(workspace);
    return (
      basename(resolved) === "src" &&
      /^[0-9a-f]{12}$/.test(basename(workspace)) &&
      (root === join(paths.commonDir, "pi-workspaces") || root === join(paths.primaryCwd, ".ws"))
    );
  }

  async assertClean(cwd: string, prune?: "source" | "pm"): Promise<void> {
    const refuse = (message: string) =>
      new WorkspaceError(prune ? `${prune === "pm" ? "PM" : "Source"} checkout at ${cwd}: ${message}` : message);
    if (prune) {
      const index = await this.tryRun(["ls-files", "-v", "--stage", "-z"], cwd);
      if (!index.ok || index.stderr) throw refuse("Cannot verify the Git index");
      for (const entry of index.stdout.split("\0")) {
        if (/^[a-zS] /.test(entry)) throw refuse("Clear assume-unchanged and skip-worktree flags before prune");
        if (!entry.slice(2).startsWith("160000 ")) continue;
        const tab = entry.indexOf("\t");
        const submodule = entry.slice(tab + 1);
        if (tab < 0 || !submodule || submodule.includes("\ufffd")) throw refuse("Cannot verify a submodule path");
        // Git refuses to remove initialized submodules even when submodule.active excludes them.
        try {
          await lstat(join(cwd, submodule, ".git"));
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
          throw refuse("Cannot verify submodules");
        }
        throw refuse("Refusing to prune a checkout with an initialized submodule");
      }
    }
    if (prune === "source") {
      const gitDir = await this.tryRun(["rev-parse", "--absolute-git-dir"], cwd);
      if (!gitDir.ok || gitDir.stderr || !gitDir.stdout.trim()) throw refuse("Cannot verify the Git directory");
      // Deinitializing a submodule does not remove its repository from the worktree's Git directory.
      const hasModules = await lstat(join(gitDir.stdout.trim(), "modules")).then(
        () => true,
        (error: unknown) => {
          if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
          throw refuse("Cannot verify the submodule repositories");
        },
      );
      if (hasModules) throw refuse("The Git directory still contains submodule repositories");
    }
    const untracked = prune ? "--untracked-files=normal" : "--untracked-files=all";
    const args = ["status", "--porcelain=v1", "-z", untracked, "--ignore-submodules=none"];
    // Preview must not refresh the index. Git removes ignored files with the checkout, even without --force.
    if (prune) args.unshift("--no-optional-locks");
    if (prune === "source") args.push("--ignored=matching");
    const probe = await this.tryRun(args, cwd);
    if (!probe.ok || (prune && probe.stderr)) {
      throw refuse(prune ? "Cannot verify checkout status" : `Cannot verify checkout status at ${cwd}`);
    }
    const status = probe.stdout;
    if (prune === "source" && status.split("\0").some((entry) => entry.startsWith("!! "))) {
      throw refuse("Move or remove ignored files before you prune this checkout");
    }
    if (status) throw refuse("Refusing to change a checkout with staged, unstaged, or untracked files");

    const submodules = await this.tryRun(["submodule", "status", "--recursive"], cwd);
    if (prune && (!submodules.ok || submodules.stderr)) throw refuse("Cannot verify submodules");
    if (submodules.ok && submodules.stdout.split("\n").some((line) => line.startsWith("+") || line.startsWith("U"))) {
      throw refuse("Refusing to change a checkout with a dirty submodule");
    }

    for (const path of [
      "MERGE_HEAD",
      "REBASE_HEAD",
      "CHERRY_PICK_HEAD",
      "REVERT_HEAD",
      "rebase-apply",
      "rebase-merge",
    ]) {
      const gitPath = await this.tryRun(["rev-parse", "--git-path", path], cwd);
      if (prune && !gitPath.ok) throw refuse("Cannot verify Git operation state");
      if (gitPath.ok && (await existingPath(resolve(cwd, gitPath.stdout.trim())))) {
        throw refuse("Refusing to change a checkout during a merge or rebase");
      }
    }
  }

  async assertLocalBranch(branch: string): Promise<void> {
    const result = await this.tryRun(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
    if (!result.ok) throw new WorkspaceError(`Local branch does not exist: ${branch}`);
  }

  async assertRef(ref: string): Promise<string> {
    const result = await this.tryRun(["rev-parse", "--verify", `${ref}^{commit}`]);
    if (!result.ok) throw new WorkspaceError(`Ref does not resolve to a commit: ${ref}`);
    return result.stdout.trim();
  }

  async assertNewBranch(branch: string): Promise<void> {
    const valid = await this.tryRun(["check-ref-format", "--branch", branch]);
    if (!valid.ok) throw new WorkspaceError(`Invalid branch name: ${branch}`);
    const exists = await this.tryRun(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
    if (exists.ok) throw new WorkspaceError(`Branch already exists: ${branch}`);
  }

  async checkout(branch: string, cwd: string): Promise<void> {
    const current = await this.branch(cwd);
    if (current === branch) return;
    const occupied = await this.findWorktree(branch);
    const target = await canonicalPath(cwd);
    if (occupied && occupied.cwd !== target) {
      throw new WorkspaceError(`Branch ${branch} is already checked out in another worktree`);
    }
    await this.assertClean(cwd);
    await this.run(["checkout", branch], cwd);
  }

  async createBranch(branch: string, from: string, cwd: string): Promise<void> {
    await this.assertNewBranch(branch);
    await this.assertClean(cwd);
    await this.run(["checkout", "-b", branch, from], cwd);
  }

  async addWorktree(path: string, branch: string, from?: string): Promise<void> {
    if (await existingPath(path)) throw new WorkspaceError("Managed worktree path already exists and is not reusable");
    await mkdir(dirname(path), { recursive: true });
    const args = from ? ["worktree", "add", "-b", branch, path, from] : ["worktree", "add", path, branch];
    await this.run(args);
  }

  async addDetachedWorktree(path: string, from: string): Promise<void> {
    if (await existingPath(path)) throw new WorkspaceError("Managed worktree path already exists and is not reusable");
    await mkdir(dirname(path), { recursive: true });
    await this.run(["worktree", "add", "--detach", path, from]);
  }

  async initializeWorkspacePm(path: string, externalPm?: string): Promise<void> {
    if (await existingPath(path))
      throw new WorkspaceError("Managed workspace PM path already exists and is not reusable");
    if (!externalPm) {
      await this.run(["init", "--quiet", path]);
      return;
    }
    const requested = await canonicalPath(externalPm);
    const topLevel = await this.tryRun(["rev-parse", "--show-toplevel"], requested);
    if (!topLevel.ok || !topLevel.stdout.trim())
      throw new WorkspaceError(`PM path is not a Git worktree: ${requested}`);
    const target = await canonicalPath(topLevel.stdout.trim());
    if (target !== requested) throw new WorkspaceError(`PM path must be a Git worktree root: ${requested}`);
    await symlink(target, path, "dir");
  }

  async removeWorktree(path: string): Promise<void> {
    await this.run(["worktree", "remove", path]);
  }

  async deleteBranch(branch: string): Promise<void> {
    const result = await this.tryRun(["branch", "-d", branch]);
    if (!result.ok)
      throw conciseProcessError("git", ["branch"], { stdout: result.stdout, stderr: result.stderr, code: 1 });
  }
}
