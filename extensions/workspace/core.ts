import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdir, realpath, rm, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import type { WorkspacePmRoot } from "../shared/workspace-pm.ts";
import { canonicalPath, GitRepository, type RepositoryPaths } from "./git.ts";
import { normalizeWorkspaceLabels } from "./labels.ts";
import { assertNoPlainSession, claimWorktree, durablePmPath, workspacePmRoot } from "./pm.ts";
import { WorkspaceError } from "./process.ts";
import {
  assertNoPendingPrune,
  canReuseRetainedPm,
  finishPruneCleanup,
  prunePathExists,
  readPruneCleanup,
  recordPruneCleanup,
} from "./prune-cleanup.ts";
import {
  PiSessionStore,
  readWorkspaceSession,
  recoverTruncatedSession,
  type SessionStore,
  samePullRequest,
  samePullRequests,
  type WorkspaceSessionSnapshot,
  workspaceMetadata,
  workspaceMetadataMatches,
} from "./sessions.ts";
import { stableHash, type WorkspaceConfigSnapshot, type WorkspaceRecordSnapshot, WorkspaceState } from "./state.ts";
import type {
  Activation,
  LeaseRecord,
  NewWorkspaceOptions,
  Placement,
  PruneResult,
  PullRequest,
  PullRequestDetails,
  PullRequestDivergence,
  PullRequestDivergenceChoice,
  PullRequestReference,
  TrackedPullRequest,
  WorkspaceDescribeOptions,
  WorkspaceLabels,
  WorkspaceLaunchCandidate,
  WorkspaceMetadata,
  WorkspaceRecord,
  WorkspaceStatus,
  WorkspaceTarget,
} from "./types.ts";

export interface WorkspaceServiceOptions {
  git?: GitRepository;
  sessions?: SessionStore;
}

export interface ActivationOptions {
  parallel: boolean;
  switchSession: (session: string) => Promise<{ cancelled: boolean }>;
  resolvePullRequestDivergence?: (divergence: PullRequestDivergence) => Promise<PullRequestDivergenceChoice>;
  leasePid?: number;
  currentSession?: string;
  onCurrentRename?: (record: WorkspaceRecord) => void;
  validateIdle?: () => void;
  expectedSession?: string;
  preparedCandidate?: WorkspaceLaunchCandidate;
}

interface ActivationSnapshot {
  paths: RepositoryPaths;
  config: WorkspaceConfigSnapshot;
  binding?: WorkspaceRecordSnapshot;
}

interface ListingChecks {
  localBranches: ReadonlySet<string>;
  checkoutBranches: Map<string, string>;
}

interface PullRequestUpdate {
  session: string;
  cwd: string;
  localOid: string;
  remoteOid: string;
  choice: "keep-local" | "fast-forward" | "reset";
}

interface BranchMutation {
  branch: string;
  oldOid: string;
  newOid: string;
}

interface Rollback {
  record?: WorkspaceRecord;
  branchMutation?: BranchMutation;
  config?: Map<string, string[]>;
  createdSession?: string;
  createdWorktree?: string;
  createdWorkspace?: string;
  worktreeId?: string;
  primary?: string;
  previousPrimaryBranch?: string;
  createdBranch?: string;
}

function now(): string {
  return new Date().toISOString();
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function sameRepository(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function sameUrl(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function repositoryName(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const nameWithOwner = (value as { nameWithOwner?: unknown }).nameWithOwner;
  return typeof nameWithOwner === "string" && nameWithOwner.includes("/") ? nameWithOwner : undefined;
}

function canonicalPullRequestUrl(value: string): string | undefined {
  const match = value.match(
    /^https:\/\/github\.com\/([a-z0-9-]+)\/([a-z0-9_.-]+)\/pull\/(\d+)(?:\/(?:files|commits|checks|conversation))?\/?(?:[?#].*)?$/i,
  );
  if (!match?.[1] || !match[2] || !match[3]) return undefined;
  const number = Number(match[3]);
  if (!Number.isSafeInteger(number) || number <= 0) return undefined;
  return `https://github.com/${match[1].toLowerCase()}/${match[2].toLowerCase()}/pull/${number}`;
}

function pullRequestBaseRepository(url: string): string | undefined {
  const canonical = canonicalPullRequestUrl(url);
  const match = canonical?.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/\d+$/i);
  if (!match?.[1] || !match[2]) return undefined;
  return `${match[1]}/${match[2]}`;
}

function isPullRequest(value: unknown): value is PullRequest {
  if (!value || typeof value !== "object") return false;
  const pr = value as Partial<PullRequest>;
  return (
    typeof pr.number === "number" &&
    Number.isSafeInteger(pr.number) &&
    typeof pr.url === "string" &&
    canonicalPullRequestUrl(pr.url) !== undefined &&
    typeof pr.baseRepository === "string" &&
    (pr.referenceOnly === true ||
      (pr.referenceOnly === undefined &&
        "headRepository" in pr &&
        typeof pr.headRepository === "string" &&
        "headRef" in pr &&
        typeof pr.headRef === "string"))
  );
}

function workspacePullRequestFields(prs: PullRequest[] | undefined): Pick<WorkspaceRecord, "prs" | "prUrls"> {
  return prs?.length ? { prs, prUrls: prs.map((pr) => pr.url) } : {};
}

function sessionProblem(binding: WorkspaceRecordSnapshot): WorkspaceStatus["sessionProblem"] {
  if (!binding.session) return "unreadable";
  if (binding.session.truncated) return "truncated";
  return undefined;
}

function checkSavedSession(binding: WorkspaceRecordSnapshot): void {
  const { record, session } = binding;
  if (!session || session.truncated) {
    throw new WorkspaceError(
      `Cannot resume ${record.session}. Restore the file or select ${record.branch} in /ws for repair.`,
    );
  }
  const urls = record.prUrls ?? [];
  const prs = session.metadata?.prs ?? [];
  if (urls.length !== prs.length || !prs.every((pr, i) => isPullRequest(pr) && sameUrl(pr.url, urls[i] ?? ""))) {
    throw new WorkspaceError(
      `The saved PR links do not match ${record.session}. Check the session and local Git config.`,
    );
  }
}

async function samePath(left: string, right: string): Promise<boolean> {
  return (await canonicalPath(left)) === (await canonicalPath(right));
}

export function parseWorkspaceTarget(input: string): WorkspaceTarget | undefined {
  const value = input.trim();
  if (!value) return undefined;
  if (value.startsWith("branch:")) {
    const branch = value.slice("branch:".length);
    if (!branch) throw new WorkspaceError("branch: requires a branch name");
    return { type: "branch", branch };
  }
  const url = canonicalPullRequestUrl(value);
  if (url) {
    const number = Number(url.slice(url.lastIndexOf("/") + 1));
    return { type: "pr", number, url };
  }
  const number = value.match(/^#?(\d+)$/);
  if (number?.[1]) return { type: "pr", number: Number(number[1]) };
  return { type: "branch", branch: value };
}

export function parseCommandWords(input: string): string[] {
  const words: string[] = [];
  let current = "";
  let started = false;
  let quote: "'" | '"' | undefined;
  let escaped = false;
  for (const character of input.trim()) {
    if (escaped) {
      current += character;
      started = true;
      escaped = false;
    } else if (character === "\\" && quote !== "'") {
      escaped = true;
      started = true;
    } else if (character === "'" || character === '"') {
      started = true;
      if (quote === character) quote = undefined;
      else if (!quote) quote = character;
      else current += character;
    } else if (/\s/.test(character) && !quote) {
      if (started) words.push(current);
      current = "";
      started = false;
    } else {
      current += character;
      started = true;
    }
  }
  if (escaped || quote) throw new WorkspaceError("Unclosed quote in workspace command");
  if (started) words.push(current);
  return words;
}

function parseWorkspaceLabelOption(words: string[], index: number, labels: WorkspaceLabels): boolean {
  const option = words[index];
  if (option !== "--name" && option !== "--description") return false;
  const key = option === "--name" ? "name" : "description";
  const value = words[index + 1];
  if (value === undefined || value.startsWith("--")) throw new WorkspaceError(`${option} requires a value`);
  if (labels[key] !== undefined) throw new WorkspaceError(`${option} accepts one value`);
  labels[key] = value;
  return true;
}

export function parseWorkspaceDescribe(words: string[], command = "/ws describe"): WorkspaceDescribeOptions {
  let branch: string | undefined;
  const labels: WorkspaceLabels = {};
  for (let index = 0; index < words.length; index++) {
    if (parseWorkspaceLabelOption(words, index, labels)) {
      index++;
      continue;
    }
    const word = words[index] ?? "";
    if (word.startsWith("--")) throw new WorkspaceError(`Unknown workspace description option: ${word}`);
    if (branch) throw new WorkspaceError(`${command} accepts one local branch`);
    const target = parseWorkspaceTarget(word);
    if (!target || target.type !== "branch") throw new WorkspaceError(`${command} requires a local branch target`);
    branch = target.branch;
  }
  if (labels.name === undefined && labels.description === undefined) {
    throw new WorkspaceError(`${command} requires --name or --description`);
  }
  return { ...(branch ? { branch } : {}), ...normalizeWorkspaceLabels(labels) };
}

export function parseNewWorkspace(words: string[], command = "/ws new"): NewWorkspaceOptions {
  let branch: string | undefined;
  let from: string | undefined;
  const labels: WorkspaceLabels = {};
  let parallel: boolean | undefined;
  for (let index = 0; index < words.length; index++) {
    const word = words[index];
    if (!word) continue;
    if (parseWorkspaceLabelOption(words, index, labels)) {
      index++;
      continue;
    }
    if (word === "--worktree" || word === "--no-worktree") {
      const requested = word === "--worktree";
      if (parallel !== undefined && parallel !== requested) {
        throw new WorkspaceError("--worktree and --no-worktree cannot be used together");
      }
      parallel = requested;
      continue;
    }
    if (word === "--from") {
      const next = words[++index];
      if (!next) throw new WorkspaceError("--from requires a ref");
      from = next;
      continue;
    }
    if (word.startsWith("--")) throw new WorkspaceError(`Unknown workspace option: ${word}`);
    if (branch) throw new WorkspaceError(`${command} accepts one branch name`);
    branch = word;
  }
  if (!branch) throw new WorkspaceError(`${command} requires a branch name`);
  return { branch, ...(from ? { from } : {}), ...normalizeWorkspaceLabels(labels), parallel: parallel ?? true };
}

export class WorkspaceService {
  readonly git: GitRepository;
  readonly sessions: SessionStore;

  constructor(cwd: string, options: WorkspaceServiceOptions = {}) {
    this.git = options.git ?? new GitRepository(cwd);
    this.sessions = options.sessions ?? new PiSessionStore();
  }

  async state(knownPaths?: RepositoryPaths): Promise<WorkspaceState> {
    const paths = knownPaths ?? (await this.git.paths());
    return new WorkspaceState(this.git, paths.commonDir, paths.primaryCwd, paths.currentCwd);
  }

  private async githubRepository(): Promise<string> {
    const baseResult = await this.git.runner.run("gh", ["repo", "view", "--json", "nameWithOwner"], {
      cwd: this.git.cwd,
    });
    if (baseResult.code !== 0) {
      throw new WorkspaceError(`gh repo view failed: ${(baseResult.stderr || baseResult.stdout).trim().slice(0, 300)}`);
    }
    const baseRepository = repositoryName(this.parseGhJson(baseResult.stdout, "gh repo view"));
    if (!baseRepository) throw new WorkspaceError("gh repo view returned no repository identity");
    return baseRepository;
  }

  private async lookupPullRequest(
    target: Extract<WorkspaceTarget, { type: "pr" }>,
    requireMerged = false,
  ): Promise<PullRequestDetails | PullRequestReference> {
    const identifier = target.url ? canonicalPullRequestUrl(target.url) : String(target.number);
    if (!identifier || !Number.isSafeInteger(target.number) || target.number <= 0) {
      throw new WorkspaceError("A valid GitHub pull request URL or number is required");
    }
    const fields = "number,url,headRefName,headRefOid,headRepository";
    const result = await this.git.runner.run(
      "gh",
      ["pr", "view", identifier, "--json", requireMerged ? `${fields},state` : fields],
      { cwd: this.git.cwd },
    );
    if (result.code !== 0)
      throw new WorkspaceError(`gh pr view failed: ${(result.stderr || result.stdout).trim().slice(0, 300)}`);
    const parsed = this.parseGhJson(result.stdout, "gh pr view");
    const number = parsed.number;
    const url = typeof parsed.url === "string" ? canonicalPullRequestUrl(parsed.url) : undefined;
    const headRepository = repositoryName(parsed.headRepository);
    const resolvedBase = url ? pullRequestBaseRepository(url) : undefined;
    if (typeof number !== "number" || !url || !resolvedBase) {
      throw new WorkspaceError("gh pr view returned incomplete pull request data");
    }
    if (
      number !== target.number ||
      Number(url.slice(url.lastIndexOf("/") + 1)) !== number ||
      (target.url && url !== identifier)
    ) {
      throw new WorkspaceError("Pull request URL or number does not match the selected pull request");
    }
    if (requireMerged && parsed.state !== "MERGED") throw new WorkspaceError(`PR #${number} is not confirmed merged`);
    const identity = { number, url, baseRepository: resolvedBase };
    if (
      typeof parsed.headRefName !== "string" ||
      !parsed.headRefName ||
      !headRepository ||
      typeof parsed.headRefOid !== "string" ||
      !parsed.headRefOid
    ) {
      return { ...identity, referenceOnly: true };
    }
    return {
      ...identity,
      headRepository,
      headRef: parsed.headRefName,
      headOid: parsed.headRefOid,
      branch: parsed.headRefName,
    };
  }

  async pullRequest(target: Extract<WorkspaceTarget, { type: "pr" }>): Promise<PullRequestDetails> {
    const baseRepository = await this.githubRepository();
    const detail = await this.lookupPullRequest(target);
    if (!baseRepository || !sameRepository(detail.baseRepository, baseRepository)) {
      throw new WorkspaceError("Pull request does not belong to this repository");
    }
    if (detail.referenceOnly) throw new WorkspaceError("gh pr view returned incomplete pull request head data");
    return detail;
  }

  private async pullRequestForLink(
    target: Extract<WorkspaceTarget, { type: "pr" }>,
    branch: string,
  ): Promise<PullRequest> {
    const detail = await this.lookupPullRequest(target);
    const canTrack =
      !detail.referenceOnly && detail.branch === branch && sameRepository(detail.baseRepository, detail.headRepository);
    // A failed repository lookup is not proof that the PR belongs to another repository.
    const localRepository = !target.url || canTrack ? await this.githubRepository() : undefined;
    const sameBase = localRepository !== undefined && sameRepository(detail.baseRepository, localRepository);
    if (!target.url && !sameBase) throw new WorkspaceError("Pull request does not belong to this repository");
    if (canTrack && sameBase) return this.pullRequestIdentity(detail);
    return { number: detail.number, url: detail.url, baseRepository: detail.baseRepository, referenceOnly: true };
  }

  async linkPullRequest(
    target: Extract<WorkspaceTarget, { type: "pr" }>,
    binding: { branch: string; session: string },
    appendMetadata: (metadata: WorkspaceMetadata) => void,
  ): Promise<{ branch: string; pr: PullRequest }> {
    const state = await this.state();
    const validateBinding = async (): Promise<{ record: WorkspaceRecord; cwd: string }> => {
      const paths = await this.git.paths();
      const cwd = await canonicalPath(paths.currentCwd);
      const branch = await this.git.branch(cwd);
      if (branch !== binding.branch)
        throw new WorkspaceError("The current workspace branch changed before its pull request was linked");
      const config = await state.readWorkspaceConfig();
      assertNoPendingPrune(config, branch);
      const snapshot = await state.getWorkspaceSnapshot(branch, config);
      const record = snapshot?.record;
      if (!record || resolve(record.session) !== resolve(binding.session) || !(await samePath(record.cwd, cwd))) {
        throw new WorkspaceError("The active session does not match the current workspace binding");
      }
      if (!(await this.recordIsValid(record, state, snapshot))) {
        throw new WorkspaceError("The current workspace binding is not valid");
      }
      const lease = await state.readLease(record.session);
      if (
        !lease ||
        lease.version !== 1 ||
        lease.repository !== state.commonDir ||
        lease.branch !== binding.branch ||
        lease.session !== record.session ||
        lease.pid !== process.pid ||
        lease.hostname !== hostname() ||
        !(await state.processIsLive(lease))
      ) {
        throw new WorkspaceError("The current process does not own the active workspace lease");
      }
      return { record, cwd };
    };

    const initial = await validateBinding();
    const pr = await this.pullRequestForLink(target, binding.branch);
    return state.withMutationLock(async () => {
      const current = await validateBinding();
      if (current.cwd !== initial.cwd)
        throw new WorkspaceError("The current workspace changed before its pull request was linked");
      const prs = current.record.prs ?? [];
      const existing = prs.find((linked) => sameUrl(linked.url, pr.url));
      const result = { branch: binding.branch, pr };
      // Only an explicit link with a verified head can upgrade a reference. Never downgrade a tracked link.
      if (existing && pr.referenceOnly) return { ...result, pr: existing };
      if (existing && !existing.referenceOnly && !samePullRequest(existing, pr)) {
        throw new WorkspaceError(`Pull request #${pr.number} does not match its saved link`);
      }
      if (
        existing &&
        !existing.referenceOnly &&
        !pr.referenceOnly &&
        existing.url === pr.url &&
        existing.baseRepository === pr.baseRepository &&
        existing.headRepository === pr.headRepository &&
        existing.headOid === pr.headOid
      ) {
        return result;
      }

      const updated = existing ? prs.map((linked) => (linked === existing ? pr : linked)) : [...prs, pr];
      const metadata = workspaceMetadata(state.commonDir, binding.branch, current.cwd, updated);
      const prKey = state.prKey(binding.branch);
      const config = await state.snapshot([prKey]);
      try {
        await state.setConfigValues(
          prKey,
          updated.map((linked) => linked.url),
        );
        appendMetadata(metadata);
      } catch (error) {
        try {
          await state.restore(config);
        } catch (restoreError) {
          throw new WorkspaceError(
            `Could not restore pull request state after a failed update: ${String(restoreError)}`,
          );
        }
        throw error;
      }
      return result;
    });
  }

  private parseGhJson(output: string, command: string): Record<string, unknown> {
    try {
      const value = JSON.parse(output) as unknown;
      if (!value || typeof value !== "object") throw new Error("not an object");
      return value as Record<string, unknown>;
    } catch {
      throw new WorkspaceError(`${command} returned invalid JSON`);
    }
  }

  async checkoutPullRequest(pr: PullRequestDetails, cwd: string): Promise<string> {
    await this.git.assertClean(cwd);
    const result = await this.git.runner.run("gh", ["pr", "checkout", pr.url], { cwd });
    if (result.code !== 0)
      throw new WorkspaceError(`gh pr checkout failed: ${(result.stderr || result.stdout).trim().slice(0, 300)}`);
    const branch = await this.git.branch(cwd);
    if (branch !== pr.branch) throw new WorkspaceError(`gh pr checkout selected ${branch}, not ${pr.branch}`);
    if (pr.headOid && (await this.git.branchOid(cwd)) !== pr.headOid) {
      throw new WorkspaceError("gh pr checkout did not select the pull request head commit");
    }
    return branch;
  }

  private async recordMatchesRepository(record: WorkspaceRecord | undefined, state: WorkspaceState): Promise<boolean> {
    return Boolean(record && record.version === 2 && (await canonicalPath(record.repository)) === state.commonDir);
  }

  private async recordIsValid(
    record: WorkspaceRecord,
    state: WorkspaceState,
    snapshot?: WorkspaceRecordSnapshot,
    listing?: ListingChecks,
  ): Promise<boolean> {
    if ((snapshot && sessionProblem(snapshot)) || !(await this.recordMatchesRepository(record, state))) return false;
    const prs = record.prs ?? [];
    const prUrls = record.prUrls ?? [];
    if (
      prs.length !== prUrls.length ||
      !prs.every((pr) => isPullRequest(pr) && prUrls.some((url) => sameUrl(pr.url, url)))
    )
      return false;
    if (!(await pathExists(record.cwd))) return false;
    // On a case-insensitive volume, Git can resolve names that differ from the listed ref.
    if (!listing?.localBranches.has(record.branch) && !(await this.git.localBranchOid(record.branch))) return false;
    try {
      const primary = await samePath(record.cwd, state.primaryCwd);
      const branch = listing?.checkoutBranches.get(record.cwd) ?? (await this.git.branch(record.cwd));
      listing?.checkoutBranches.set(record.cwd, branch);
      if (!primary && branch !== record.branch) return false;
    } catch {
      return false;
    }
    const metadata = workspaceMetadata(record.repository, record.branch, record.cwd, prs);
    const validSession =
      snapshot && this.sessions.validateSnapshot
        ? await this.sessions.validateSnapshot(snapshot.session, metadata)
        : await this.sessions.validate(record.session, metadata);
    if (validSession) return true;
    return this.isRenamedBranchBinding(record, state, snapshot ? (snapshot.session ?? null) : undefined);
  }

  private async isRenamedBranchBinding(
    record: WorkspaceRecord,
    state: WorkspaceState,
    sessionSnapshot?: WorkspaceSessionSnapshot | null,
  ): Promise<boolean> {
    const stored =
      sessionSnapshot === undefined ? await readWorkspaceSession(record.session) : (sessionSnapshot ?? undefined);
    const metadata = stored?.metadata;
    if (
      !metadata ||
      stored.truncated ||
      !(await samePath(stored.header.cwd, record.cwd)) ||
      metadata.branch === record.branch ||
      (await canonicalPath(metadata.repository)) !== state.commonDir ||
      !(await samePath(metadata.cwd, record.cwd)) ||
      !samePullRequests(metadata.prs, record.prs) ||
      !(await this.git.localBranchOid(record.branch))
    )
      return false;
    if (!(await this.git.localBranchOid(metadata.branch))) return true;
    // A new branch can reuse the old name. Require evidence of the move, not just a copied config section.
    const previous = await state.getConfig(state.sessionKey(metadata.branch));
    if (previous && (await samePath(previous, record.session))) return false;
    const history = await this.git.tryRun(["reflog", "show", "--format=%gs", `refs/heads/${record.branch}`]);
    if (!history.ok) return false;
    // Reflog entries run from newest to oldest. Follow only moves that end at the current name.
    let name = record.branch;
    for (const entry of history.stdout.split("\n")) {
      const move = /^Branch: (renamed|copied) refs\/heads\/(\S+) to refs\/heads\/(\S+)$/.exec(entry);
      if (!move) continue;
      if (move[1] !== "renamed" || move[3] !== name || !move[2]) return false;
      name = move[2];
      if (name === metadata.branch) return true;
    }
    return false;
  }

  private async sessionMatches(
    record: WorkspaceRecord,
    metadata: WorkspaceMetadata,
    state?: WorkspaceState,
  ): Promise<boolean> {
    if (await this.sessions.validate(record.session, metadata)) return true;
    if (state && (await this.isRenamedBranchBinding(record, state)) && this.sessions.rebind) {
      if (!(await this.sessions.rebind(record.session, metadata))) {
        throw new WorkspaceError(
          `Could not update the branch in ${record.session}. Check the session before you retry.`,
        );
      }
      return true;
    }
    return this.sessions.bind(record.session, metadata);
  }

  private async requireExpectedSession(
    branch: string,
    expectedSession: string,
    record: WorkspaceRecord | undefined,
    snapshot?: WorkspaceRecordSnapshot,
  ): Promise<WorkspaceRecord> {
    if (!record || resolve(record.session) !== resolve(expectedSession)) {
      throw new WorkspaceError(`Expected session does not match the local ${branch} workspace binding`);
    }
    const metadata = workspaceMetadata(record.repository, record.branch, record.cwd, record.prs);
    const valid =
      snapshot && this.sessions.validateSnapshot
        ? await this.sessions.validateSnapshot(snapshot.session, metadata)
        : await this.sessions.validate(record.session, metadata);
    if (!valid) {
      throw new WorkspaceError(`Expected session is not valid for the local ${branch} workspace binding`);
    }
    return record;
  }

  private async liveWorkspaceAt(
    state: WorkspaceState,
    cwd: string,
    ownerPid: number,
    config?: WorkspaceConfigSnapshot,
  ): Promise<{ record: WorkspaceRecord; lease: LeaseRecord } | undefined> {
    const bindings = config ?? (await state.readWorkspaceConfig());
    // Only a live lease can block the checkout. Do not open inactive session histories.
    for (const branch of new Set(bindings.sessionBranches)) {
      const session = bindings.get(state.sessionKey(branch));
      if (!session) continue;
      let lease: LeaseRecord | undefined;
      try {
        lease = await state.readLease(session);
      } catch (error) {
        // Do not let one invalid lease block an independent checkout with a known binding.
        const other = await state.getWorkspaceSnapshot(branch, bindings);
        if (other?.session && !(await samePath(other.record.cwd, cwd))) continue;
        throw error;
      }
      if (!lease || !(await state.processIsLive(lease))) continue;
      if (lease.pid === ownerPid && lease.hostname === hostname()) continue;
      const snapshot = await state.getWorkspaceSnapshot(branch, bindings);
      // A live owner with an unreadable transcript cannot prove which checkout is safe to change.
      if (snapshot && (!snapshot.session || (await samePath(snapshot.record.cwd, cwd))))
        return { record: snapshot.record, lease };
    }
    return undefined;
  }

  private async assertCheckoutAvailable(
    state: WorkspaceState,
    cwd: string,
    ownerPid: number,
    config?: WorkspaceConfigSnapshot,
  ): Promise<void> {
    const active = await this.liveWorkspaceAt(state, cwd, ownerPid, config);
    if (active) throw new WorkspaceError(`Workspace ${active.record.branch} is active in another Pi session`);
  }

  private mutableCheckoutForActivation(paths: RepositoryPaths, branch: string, parallel: boolean): string | undefined {
    const worktree = paths.worktrees.find((entry) => entry.branch === branch);
    if (worktree) return worktree.cwd;
    return parallel ? undefined : paths.primaryCwd;
  }

  async activationBlocker(
    branch: string,
    parallel: boolean,
    ownerPid = process.pid,
  ): Promise<{ record: WorkspaceRecord; lease: LeaseRecord } | undefined> {
    const paths = await this.git.paths();
    const state = await this.state(paths);
    const cwd = this.mutableCheckoutForActivation(paths, branch, parallel);
    return cwd ? this.liveWorkspaceAt(state, cwd, ownerPid) : undefined;
  }

  async activationBlockers(
    statuses: readonly WorkspaceStatus[],
    candidates: readonly WorkspaceStatus[],
    parallel: boolean,
    ownerPid = process.pid,
    repository?: RepositoryPaths,
  ): Promise<Set<string>> {
    if (candidates.length === 0) return new Set();
    const paths = repository ?? (await this.git.paths());
    const worktreeByBranch = new Map<string, string>();
    for (const worktree of paths.worktrees) {
      if (worktree.branch && !worktreeByBranch.has(worktree.branch))
        worktreeByBranch.set(worktree.branch, worktree.cwd);
    }
    const activePaths = new Set<string>();
    for (const status of statuses) {
      const lease = status.activeLease;
      if (!status.leaseError && (!lease || (lease.pid === ownerPid && lease.hostname === hostname()))) continue;
      activePaths.add(await canonicalPath(status.record.cwd));
    }
    const blocked = new Set<string>();
    for (const candidate of candidates) {
      const cwd = worktreeByBranch.get(candidate.record.branch) ?? (parallel ? undefined : paths.primaryCwd);
      if (cwd && activePaths.has(await canonicalPath(cwd))) blocked.add(candidate.record.branch);
    }
    return blocked;
  }

  /**
   * Resolve a stable local branch binding without changing workspace state.
   * Callers use this before a pre-activation validation callback.
   */
  async preparedLaunchCandidate(branch: string, cwd: string): Promise<WorkspaceLaunchCandidate> {
    const state = await this.state();
    const preparedCwd = await canonicalPath(cwd);
    if (!(await this.git.localBranchOid(branch))) throw new WorkspaceError(`Local branch does not exist: ${branch}`);
    if ((await this.git.branch(preparedCwd)) !== branch) {
      throw new WorkspaceError(`Prepared checkout is not on local branch ${branch}`);
    }
    const existing = await this.strictPreparedWorkspace(state, branch, preparedCwd);
    return {
      branch,
      cwd: preparedCwd,
      ...(existing ? { session: resolve(existing.session) } : {}),
    };
  }

  private async strictPreparedWorkspace(
    state: WorkspaceState,
    branch: string,
    cwd: string,
  ): Promise<WorkspaceRecord | undefined> {
    const stored = await state.getWorkspace(branch);
    if (!stored) return undefined;
    const metadata = workspaceMetadata(stored.repository, stored.branch, stored.cwd, stored.prs);
    if (
      !(await this.recordMatchesRepository(stored, state)) ||
      !(await samePath(stored.cwd, cwd)) ||
      !(await this.sessions.validate(stored.session, metadata))
    ) {
      throw new WorkspaceError(`Prepared workspace binding is not valid for local branch ${branch}`);
    }
    return stored;
  }

  private async preparedWorkspaceForActivation(
    state: WorkspaceState,
    candidate: WorkspaceLaunchCandidate,
    currentCwd: string,
  ): Promise<WorkspaceRecord | undefined> {
    const candidateCwd = await canonicalPath(candidate.cwd);
    if (
      !(await this.git.localBranchOid(candidate.branch)) ||
      !(await samePath(currentCwd, candidateCwd)) ||
      (await this.git.branch(candidateCwd)) !== candidate.branch
    ) {
      throw new WorkspaceError(`Prepared checkout changed before activation for local branch ${candidate.branch}`);
    }
    const existing = await this.strictPreparedWorkspace(state, candidate.branch, candidateCwd);
    if (!candidate.session) {
      if (existing)
        throw new WorkspaceError(
          `Prepared workspace binding changed before activation for local branch ${candidate.branch}`,
        );
      return undefined;
    }
    if (!existing || resolve(existing.session) !== resolve(candidate.session)) {
      throw new WorkspaceError(
        `Prepared workspace binding changed before activation for local branch ${candidate.branch}`,
      );
    }
    return existing;
  }

  async placement(record: WorkspaceRecord, primaryCwd?: string): Promise<Placement> {
    const primary = primaryCwd ?? (await this.git.paths()).primaryCwd;
    if ((await canonicalPath(record.cwd)) === primary) return "primary";
    return "managed";
  }

  async describe(options: WorkspaceDescribeOptions): Promise<WorkspaceRecord> {
    const labels = normalizeWorkspaceLabels(options);
    if (labels.name === undefined && labels.description === undefined) {
      throw new WorkspaceError("Workspace description requires a name or description");
    }
    const state = await this.state();
    return state.withMutationLock(async () => {
      const branch = options.branch ?? (await this.git.branch());
      const config = await state.readWorkspaceConfig();
      assertNoPendingPrune(config, branch);
      const record = (await state.getWorkspaceSnapshot(branch, config))?.record;
      if (!record) throw new WorkspaceError(`No workspace state exists for ${branch}`);
      const snapshot = await state.snapshot([state.nameKey(branch), state.descriptionKey(branch)]);
      try {
        await state.putWorkspaceLabels(branch, labels);
        const updated = await state.getWorkspace(branch);
        if (!updated) throw new WorkspaceError(`Workspace binding changed for ${branch}`);
        await state.rememberRepository();
        return updated;
      } catch (error) {
        await state.restore(snapshot);
        throw error;
      }
    });
  }

  async list(options: { forPicker?: boolean; paths?: RepositoryPaths } = {}): Promise<WorkspaceStatus[]> {
    const paths = options.paths ?? (await this.git.paths());
    const state = await this.state(paths);
    const snapshots = await state.listWorkspaceSnapshots();
    if (snapshots.length === 0) return [];
    const heads = await this.git.run(["for-each-ref", "--format=%(refname:strip=2)", "refs/heads/"]);
    const checks: ListingChecks = { localBranches: new Set(heads.split("\n")), checkoutBranches: new Map() };
    const result: WorkspaceStatus[] = [];
    for (const snapshot of snapshots) {
      const { record } = snapshot;
      const stale = !(await this.recordIsValid(record, state, snapshot, checks));
      let lease: LeaseRecord | undefined;
      let leaseError: string | undefined;
      try {
        lease = await state.readLease(record.session);
      } catch (error) {
        if (!(error instanceof WorkspaceError)) throw error;
        leaseError = error.message;
      }
      const active = lease !== undefined && (await state.processIsLive(lease));
      result.push({
        record,
        placement: await this.placement(record, state.primaryCwd),
        recency: await state.sessionRecency(record.session),
        dirty: false,
        stale,
        sessionProblem: sessionProblem(snapshot),
        active,
        ...(leaseError ? { leaseError } : {}),
        ...(active && lease ? { activeLease: lease } : {}),
      });
    }
    // The picker does not show a dirty flag for active workspaces or offer blocked checkouts.
    let visible = result;
    if (options.forPicker) {
      const candidates = result.filter((status) => !status.active && !status.stale);
      const blocked = await this.activationBlockers(result, candidates, false, process.pid, paths);
      visible = result.filter(
        (status) => status.leaseError || status.active || status.stale || !blocked.has(status.record.branch),
      );
    }
    const dirtyByCheckout = new Map<string, boolean>();
    for (const status of visible) {
      if (status.leaseError || status.stale || (options.forPicker && status.active)) continue;
      const cwd = status.record.cwd;
      let dirty = dirtyByCheckout.get(cwd);
      if (dirty === undefined) {
        const probe = await this.git.tryRun(
          ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"],
          cwd,
        );
        dirty = !probe.ok || Boolean(probe.stdout);
        dirtyByCheckout.set(cwd, dirty);
      }
      status.dirty = dirty;
    }
    await state.rememberRepository();
    return visible.sort((left, right) => (right.recency ?? 0) - (left.recency ?? 0));
  }

  async prune(options: { dryRun?: boolean } = {}): Promise<PruneResult> {
    const paths = await this.git.paths();
    const state = await this.state(paths);
    const result: PruneResult = { pruned: [], skipped: [], ...(options.dryRun ? { wouldPrune: [] } : {}) };
    const reportPending = (branch: string, path: string, reason: string) => {
      result.cleanupPending = { branch, path, reason };
    };
    let pending = await readPruneCleanup(state);
    if (pending) {
      if (options.dryRun) {
        reportPending(pending.branch, pending.pm.root, "Run piw prune to retry cleanup");
        return result;
      }
      try {
        await state.withMutationLock(async () => {
          pending = await readPruneCleanup(state);
          if (!pending || !(await finishPruneCleanup(state, pending))) return;
          result.cleanedUp = pending.branch;
          result.retainedPm = [{ branch: pending.branch, path: pending.pm.root }];
        });
      } catch (error) {
        if (!pending) throw error;
        reportPending(pending.branch, pending.pm.root, error instanceof Error ? error.message : String(error));
        return result;
      }
    }
    let repository: Promise<string | undefined> | undefined;
    for (const { record } of await state.listWorkspaceSnapshots()) {
      const { branch, cwd, session } = record;
      if (
        cwd === paths.primaryCwd ||
        (record.worktreeId === undefined && !(await this.git.isManagedWorktree(cwd, paths)))
      )
        continue;
      let pendingPath: string | undefined;
      try {
        if (cwd === paths.currentCwd) throw new WorkspaceError("workspace is the current checkout");
        const lease = await state.readLease(session, true);
        if (lease && (await state.processIsLive(lease))) throw new WorkspaceError("workspace is active");
        const tracked = record.prs?.filter((pr) => !pr.referenceOnly);
        if (!tracked?.length) throw new WorkspaceError("no tracked pull request");
        const tip = await this.git.localBranchOid(branch);
        if (!tip) throw new WorkspaceError("local branch is missing");
        // Do not hold the repository lock during network calls. A reference cannot authorize checkout removal.
        repository ??= this.githubRepository();
        const local = await repository;
        let mergedTip = false;
        for (const pr of tracked) {
          if (
            !local ||
            !sameRepository(local, pr.baseRepository) ||
            !sameRepository(local, pr.headRepository) ||
            pr.headRef !== branch
          ) {
            throw new WorkspaceError(`PR #${pr.number} does not track this repository and branch`);
          }
          const current = await this.lookupPullRequest({ type: "pr", number: pr.number, url: pr.url }, true);
          if (current.referenceOnly || !samePullRequest(pr, current)) {
            throw new WorkspaceError(`Cannot verify the head of PR #${pr.number}`);
          }
          if (current.headOid === tip) mergedTip = true;
        }
        if (!mergedTip) throw new WorkspaceError("no merged PR matches the local branch tip");
        if (options.dryRun) {
          await this.checkPrune(state, record, tip);
          result.wouldPrune?.push(branch);
          continue;
        }
        await state.withMutationLock(async () => {
          const pm = await this.checkPrune(state, record, tip);
          const cleanup = { branch, cwd, session, pm };
          await recordPruneCleanup(state, cleanup);
          pendingPath = pm.root;
          try {
            await this.git.removeWorktree(cwd);
          } catch (error) {
            if ((await prunePathExists(cwd)) && !(await finishPruneCleanup(state, cleanup))) pendingPath = undefined;
            throw error;
          }
          result.pruned.push(branch);
          result.retainedPm ??= [];
          result.retainedPm.push({ branch, path: pm.root });
          await finishPruneCleanup(state, cleanup);
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (!result.pruned.includes(branch)) result.skipped.push({ branch, reason });
        if (pendingPath) {
          reportPending(branch, pendingPath, reason);
          break;
        }
      }
    }
    return result;
  }

  private async checkPrune(state: WorkspaceState, expected: WorkspaceRecord, tip: string): Promise<WorkspacePmRoot> {
    const { branch, cwd, session } = expected;
    const [paths, config] = await Promise.all([this.git.paths(), state.readWorkspaceConfig()]);
    const worktrees = paths.worktrees.filter((worktree) => worktree.branch === branch);
    if (
      paths.commonDir !== state.commonDir ||
      paths.primaryCwd === cwd ||
      paths.currentCwd === cwd ||
      worktrees.length !== 1 ||
      worktrees[0]?.cwd !== cwd ||
      worktrees[0].locked ||
      paths.worktrees.some((entry) => entry.cwd.startsWith(cwd + sep))
    ) {
      throw new WorkspaceError("worktree is locked, nested, missing, or has changed");
    }
    if (config.getAll(`branch.${branch}.pi-workspace-merge-cleanup`).length) {
      throw new WorkspaceError("an earlier workspace merge needs manual inspection");
    }
    const binding = await state.getWorkspaceSnapshot(branch, config);
    const record = binding?.record;
    if (
      !record ||
      record.session !== session ||
      record.cwd !== cwd ||
      record.worktreeId !== expected.worktreeId ||
      config.getAll(state.sessionKey(branch)).length !== 1 ||
      config.getAll(state.worktreeIdKey(branch)).length > 1 ||
      !samePullRequests(expected.prs, record.prs) ||
      !(await this.recordIsValid(record, state, binding))
    ) {
      throw new WorkspaceError("workspace binding is invalid or changed");
    }
    const lease = await state.readLease(session, true);
    if (lease && (await state.processIsLive(lease))) throw new WorkspaceError("workspace is active");
    await this.assertCheckoutAvailable(state, cwd, -1, config);
    const pm = await workspacePmRoot(state, record);
    if (!pm || pm.root === cwd || pm.root.startsWith(cwd + sep) || (await realpath(session)).startsWith(cwd + sep)) {
      throw new WorkspaceError("cannot preserve the PM repository or session");
    }
    if (await prunePathExists(join(state.commonDir, "config.lock"))) {
      throw new WorkspaceError("Git config is locked. Wait for the other Git operation to finish");
    }
    await assertNoPlainSession(state, cwd);
    await this.git.assertClean(pm.root, "pm");
    await this.git.assertClean(cwd, "source");
    if ((await this.git.branch(cwd)) !== branch || (await this.git.branchOid(cwd)) !== tip) {
      throw new WorkspaceError("the checkout changed during the PR check");
    }
    return pm;
  }

  async adopt(
    session: string,
    sessionId: string,
    appendMetadata: (metadata: WorkspaceMetadata) => void,
  ): Promise<{ record: WorkspaceRecord; pm: WorkspacePmRoot }> {
    const state = await this.state();
    return state.withMutationLock(async () => {
      const paths = await this.git.paths();
      const cwd = paths.currentCwd;
      const branch = await this.git.branch(cwd);
      if (
        paths.commonDir !== state.commonDir ||
        !paths.worktrees.slice(1).some((w) => w.cwd === cwd && w.branch === branch)
      ) {
        throw new WorkspaceError("Run /ws adopt in a linked Git worktree on a local branch");
      }
      await this.git.assertLocalBranch(branch);
      const config = await state.readWorkspaceConfig();
      assertNoPendingPrune(config, branch);
      const file = resolve(session);
      const stored = await readWorkspaceSession(file);
      // Pi creates the file on the first conversation message. Do not pre-create it behind the live manager.
      if (!stored) throw new WorkspaceError("No readable conversation yet. Send a message before /ws adopt.");
      if (stored.header.id !== sessionId || !(await samePath(stored.header.cwd, cwd))) {
        throw new WorkspaceError("Start Pi at the worktree root to adopt this conversation");
      }
      const binding = await state.getWorkspaceSnapshot(branch, config);
      const existing = binding?.record;
      if (existing) {
        if (
          resolve(existing.session) !== file ||
          !(await samePath(existing.cwd, cwd)) ||
          !(await this.recordIsValid(existing, state, binding))
        ) {
          throw new WorkspaceError(`Workspace ${branch} already has a different or invalid binding`);
        }
      } else if (
        stored.metadata ||
        config.getAll(state.prKey(branch)).length ||
        config.get(state.worktreeIdKey(branch)) !== undefined
      ) {
        throw new WorkspaceError("The session or branch already has workspace data");
      }
      for (const other of config.sessionBranches) {
        const bound = config.get(state.sessionKey(other));
        if (other !== branch && bound && (await samePath(bound, file))) {
          throw new WorkspaceError(`This conversation already belongs to ${other}`);
        }
      }
      await this.assertCheckoutAvailable(state, cwd, process.pid, config);
      const lease = await state.readLease(file, true);
      const owned = lease?.pid === process.pid && lease.hostname === hostname() && lease.session === file;
      if (lease && !owned && (await state.processIsLive(lease)))
        throw new WorkspaceError("This conversation is active elsewhere");
      const record: WorkspaceRecord = existing ?? {
        version: 2,
        repository: state.commonDir,
        branch,
        session: file,
        cwd,
        updatedAt: now(),
      };
      const original = config.snapshot(state.workspaceKeys(branch));
      let marker: string | undefined;
      let createdPm: string | undefined;
      let acquired = false;
      try {
        if (record.worktreeId === undefined && !(await this.git.isManagedWorktree(cwd, paths))) {
          const claim = await claimWorktree(state, cwd);
          marker = claim.marker;
          record.worktreeId = claim.id;
          const pm = durablePmPath(state, claim.id);
          await mkdir(dirname(pm), { recursive: true });
          await mkdir(pm);
          createdPm = pm;
          await this.git.run(["init", "--quiet"], pm);
        }
        const pm = await workspacePmRoot(state, record);
        if (!pm) throw new WorkspaceError("Workspace PM is unavailable");
        if (!owned) {
          await state.acquireLeaseLocked(record);
          acquired = true;
        }
        await state.putWorkspace(record);
        await state.putLast(record);
        if ((await this.git.branch(cwd)) !== branch) throw new WorkspaceError("The checkout changed during adoption");
        // The live manager owns the transcript and the active tree leaf. Append only after all other writes succeed.
        if (stored.metadata?.branch !== branch)
          appendMetadata(workspaceMetadata(state.commonDir, branch, cwd, record.prs));
        return { record, pm };
      } catch (error) {
        if (acquired) await state.releaseLease(record);
        if (marker) await unlink(marker);
        if (createdPm) await rm(createdPm, { recursive: true });
        await state.restore(original);
        throw error;
      }
    });
  }

  async currentMetadata(session?: string): Promise<WorkspaceMetadata> {
    const paths = await this.git.paths();
    const state = await this.state(paths);
    const branch = await this.git.branch(paths.currentCwd);
    const current = await canonicalPath(paths.currentCwd);
    const existing = await state.getWorkspace(branch);
    const prs =
      existing &&
      session &&
      (await this.recordMatchesRepository(existing, state)) &&
      (await samePath(existing.cwd, current)) &&
      resolve(existing.session) === resolve(session)
        ? existing.prs?.filter(isPullRequest)
        : undefined;
    return workspaceMetadata(state.commonDir, branch, current, prs);
  }

  async registerCurrent(
    session: string | undefined,
    metadataAlreadyBound = false,
    startup?: { state: WorkspaceState; metadata: WorkspaceMetadata; reload: boolean },
  ): Promise<WorkspaceRecord | undefined> {
    if (!session) return undefined;
    // Recheck the binding and lease before the live session manager appends metadata.
    const state = startup?.state ?? (await this.state());
    const currentMetadata = startup?.metadata ?? (await this.currentMetadata(session));
    const config = await state.readWorkspaceConfig();
    assertNoPendingPrune(config, currentMetadata.branch);
    const currentRecord: WorkspaceRecord = {
      version: 2,
      repository: currentMetadata.repository,
      branch: currentMetadata.branch,
      ...(await state.getWorkspaceLabels(currentMetadata.branch, config)),
      worktreeId: config.get(state.worktreeIdKey(currentMetadata.branch)),
      session: resolve(session),
      cwd: currentMetadata.cwd,
      ...workspacePullRequestFields(currentMetadata.prs),
      updatedAt: now(),
    };
    const existingLease = await state.readLease(currentRecord.session);
    const ownsExistingLease =
      existingLease?.pid === process.pid &&
      existingLease.hostname === hostname() &&
      existingLease.session === currentRecord.session;
    if (
      startup &&
      (!ownsExistingLease || config.get(state.sessionKey(currentRecord.branch)) !== currentRecord.session)
    ) {
      throw new WorkspaceError("The workspace binding or lease changed during startup");
    }
    if (ownsExistingLease) {
      if (existingLease.branch === currentRecord.branch) return currentRecord;
      if (!startup?.reload) throw new WorkspaceError("The workspace lease does not match the current checkout");
      // Git moves branch config on rename. Only the live manager can append the new binding to its transcript.
      return state.withMutationLock(async () => {
        const { branch, cwd } = currentRecord;
        const binding = await state.getWorkspaceSnapshot(branch, await state.readWorkspaceConfig());
        const lease = await state.readLease(session);
        if (
          lease?.pid !== process.pid ||
          lease.hostname !== hostname() ||
          lease.branch !== existingLease.branch ||
          binding?.record.session !== session ||
          binding.session?.metadata?.branch !== lease.branch ||
          !(await samePath(binding.record.cwd, cwd)) ||
          (await this.git.branch(cwd)) !== branch ||
          !(await this.isRenamedBranchBinding(binding.record, state, binding.session))
        ) {
          throw new WorkspaceError("Cannot verify the workspace branch rename");
        }
        checkSavedSession(binding);
        await state.acquireLeaseLocked(currentRecord);
        return currentRecord;
      });
    }
    return state.withMutationLock(async () => {
      const metadata = await this.currentMetadata(session);
      const config = await state.readWorkspaceConfig();
      assertNoPendingPrune(config, metadata.branch);
      const record: WorkspaceRecord = {
        version: 2,
        repository: metadata.repository,
        branch: metadata.branch,
        ...(await state.getWorkspaceLabels(metadata.branch, config)),
        session: resolve(session),
        cwd: metadata.cwd,
        ...workspacePullRequestFields(metadata.prs),
        updatedAt: now(),
      };
      if (!metadataAlreadyBound && !(await this.sessions.bind(record.session, metadata))) {
        throw new WorkspaceError("Could not bind workspace metadata to the current Pi session");
      }
      await this.assertCheckoutAvailable(state, record.cwd, process.pid);
      const active = await state.readLease(record.session);
      const ownLease =
        active?.pid === process.pid && active.hostname === hostname() && active.session === record.session;
      if (active && (await state.processIsLive(active)) && !ownLease) {
        throw new WorkspaceError(`Workspace ${record.branch} is active in another Pi session`);
      }
      await state.putWorkspace(record);
      await state.putLast(record);
      await state.acquireLeaseLocked(record);
      return record;
    });
  }

  async replaceCurrentSession(
    options: Pick<ActivationOptions, "switchSession" | "leasePid" | "validateIdle">,
  ): Promise<Activation> {
    const state = await this.state();
    return state.withMutationLock(async () => {
      const paths = await this.git.paths();
      const cwd = await canonicalPath(paths.currentCwd);
      const branch = await this.git.branch(cwd);
      const ownerPid = options.leasePid ?? process.pid;
      await this.assertCheckoutAvailable(state, cwd, ownerPid);
      const config = await state.readWorkspaceConfig();
      assertNoPendingPrune(config, branch);
      const binding = await state.getWorkspaceSnapshot(branch, config);
      if (binding) checkSavedSession(binding);
      const existing = binding?.record;
      if (
        existing &&
        (!(await this.recordMatchesRepository(existing, state)) || !(await samePath(existing.cwd, cwd)))
      ) {
        throw new WorkspaceError(`The saved workspace ${branch} belongs to another checkout`);
      }
      const prs = existing?.prs;
      options.validateIdle?.();
      const rollback: Rollback = {};
      try {
        const record = await this.createRecord(state, branch, cwd, prs);
        rollback.record = record;
        rollback.createdSession = record.session;
        rollback.config = await state.snapshot([state.sessionKey(branch), state.prKey(branch), state.lastKey]);
        await state.putWorkspace(record);
        await state.putLast(record);
        await state.acquireLeaseLocked(record, ownerPid);
        const switched = await options.switchSession(record.session);
        if (switched.cancelled) throw new WorkspaceError("Workspace session replacement was cancelled");
        return { record, createdSession: true };
      } catch (error) {
        if (rollback.record) await state.releaseLease(rollback.record, ownerPid);
        await this.rollback(state, rollback);
        throw error;
      }
    });
  }

  async repair(branch: string, selected?: WorkspaceStatus): Promise<WorkspaceRecord> {
    const state = await this.state();
    return state.withMutationLock(async () => {
      const config = await state.readWorkspaceConfig();
      assertNoPendingPrune(config, branch);
      const binding = await state.getWorkspaceSnapshot(branch, config);
      if (!binding || !(await this.recordMatchesRepository(binding.record, state))) {
        throw new WorkspaceError(`No workspace state exists for ${branch}`);
      }
      const { record: existing, session } = binding;
      if (
        selected &&
        (selected.record.session !== existing.session ||
          selected.sessionProblem !== sessionProblem(binding) ||
          (await this.recordIsValid(existing, state, binding)))
      ) {
        throw new WorkspaceError(`Workspace ${branch} changed. Select it again.`);
      }
      const lease = await state.readLease(existing.session);
      if (lease && (await state.processIsLive(lease))) {
        throw new WorkspaceError(`Workspace ${branch} is active in another Pi session`);
      }
      const paths = await this.git.paths();
      let cwd = existing.cwd;
      let prs = existing.prs;
      if (!session) {
        // Never substitute an empty conversation for a file that might still contain recoverable history.
        const present = await lstat(existing.session).catch((error: unknown) => {
          if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
          throw error;
        });
        if (present) throw new WorkspaceError(`Restore the damaged session at ${existing.session} before you retry.`);
        cwd = paths.worktrees.find((entry) => entry.branch === branch)?.cwd ?? paths.primaryCwd;
        // Git config stores URLs, not head identities. Only an explicit link can restore tracking.
        prs = existing.prUrls?.map((url): PullRequestReference => {
          const baseRepository = pullRequestBaseRepository(url);
          if (!baseRepository || canonicalPullRequestUrl(url) !== url)
            throw new WorkspaceError(`Invalid PR link: ${url}`);
          return { number: Number(url.slice(url.lastIndexOf("/") + 1)), url, baseRepository, referenceOnly: true };
        });
      } else if (session.truncated) {
        if (prs?.length !== existing.prUrls?.length || !samePullRequests(prs, session.metadata?.prs)) {
          throw new WorkspaceError(`Check the PR links in ${existing.session} and local Git config before repair.`);
        }
      } else {
        checkSavedSession(binding);
      }
      cwd = await canonicalPath(cwd);
      if (
        cwd === state.commonDir ||
        !paths.worktrees.some((entry) => entry.cwd === cwd && (cwd === paths.primaryCwd || entry.branch === branch)) ||
        !(await pathExists(cwd)) ||
        !(await this.git.localBranchOid(branch))
      ) {
        throw new WorkspaceError(`Workspace ${branch} has no usable checkout`);
      }
      await this.assertCheckoutAvailable(state, cwd, process.pid, config);
      if (existing.worktreeId) await workspacePmRoot(state, { ...existing, cwd });
      const metadata = workspaceMetadata(state.commonDir, branch, cwd, prs);
      let replacement: string;
      if (!session) {
        replacement = await this.sessions.create(metadata);
      } else if (session.truncated) {
        replacement = await recoverTruncatedSession(existing.session, metadata);
      } else {
        if (
          !session.metadata ||
          !(await samePath(session.header.cwd, cwd)) ||
          !(await workspaceMetadataMatches(session.metadata, metadata))
        ) {
          throw new WorkspaceError(`Check the workspace binding for ${existing.session} before repair.`);
        }
        replacement = await this.sessions.fork(existing.session, metadata);
      }
      const record = { ...existing, cwd, session: replacement, ...workspacePullRequestFields(prs), updatedAt: now() };
      try {
        await state.putWorkspace(record);
        await state.putLast(record);
        await state.removeKnownStaleLease(existing.session);
        return record;
      } catch (error) {
        await state.restore(config.snapshot(state.workspaceKeys(branch)));
        await rm(replacement, { force: true });
        throw error;
      }
    });
  }

  async activate(target: WorkspaceTarget | { type: "current" }, options: ActivationOptions): Promise<Activation> {
    if (options.expectedSession && target.type !== "branch") {
      throw new WorkspaceError("Expected session requires an explicit local branch target");
    }
    const repository = await this.git.paths();
    const state = await this.state(repository);
    const detail = target.type === "pr" ? await this.pullRequest(target) : undefined;
    const update = detail ? await this.planPullRequestUpdate(state, detail, options) : undefined;
    return state.withMutationLock(async () => {
      // A concurrent command can switch branches before we get the lock. Resolve --current under the lock.
      const [worktrees, config] = await Promise.all([this.git.worktrees(), state.readWorkspaceConfig()]);
      if (worktrees[0]?.cwd !== repository.primaryCwd) throw new WorkspaceError("The primary checkout changed");
      const paths = { ...repository, worktrees };
      const branch =
        target.type === "current"
          ? (worktrees.find((entry) => entry.cwd === paths.currentCwd)?.branch ??
            (await this.git.branch(paths.currentCwd)))
          : target.type === "branch"
            ? target.branch
            : detail?.branch;
      if (!branch) throw new WorkspaceError("Pull request has no branch");
      assertNoPendingPrune(config, branch);
      if (options.preparedCandidate && (target.type !== "branch" || options.preparedCandidate.branch !== branch)) {
        throw new WorkspaceError("Prepared activation requires its explicit local branch target");
      }
      const pr = detail ? this.pullRequestIdentity(detail) : undefined;
      const preparedExisting = options.preparedCandidate
        ? await this.preparedWorkspaceForActivation(state, options.preparedCandidate, paths.currentCwd)
        : undefined;
      const binding = options.preparedCandidate ? undefined : await state.getWorkspaceSnapshot(branch, config);
      const stored = binding?.record;
      if (binding) checkSavedSession(binding);
      const existing = options.preparedCandidate
        ? preparedExisting
        : stored?.branch === branch && (await this.recordMatchesRepository(stored, state))
          ? stored
          : undefined;
      if (stored && !existing)
        throw new WorkspaceError(`The session at ${stored.session} belongs to another repository`);
      if (
        binding?.session?.metadata &&
        stored &&
        binding.session.metadata.branch !== branch &&
        !(await this.isRenamedBranchBinding(stored, state, binding.session))
      ) {
        throw new WorkspaceError(`Cannot verify the branch rename for ${stored.session}. Check the workspace binding.`);
      }
      const expected = options.expectedSession
        ? await this.requireExpectedSession(branch, options.expectedSession, existing, binding)
        : undefined;
      if (pr && existing && !existing.prs?.some((linked) => isPullRequest(linked) && samePullRequest(linked, pr))) {
        throw new WorkspaceError(`Pull request #${pr.number} is not linked to workspace ${branch}`);
      }
      const trustedPullRequest = Boolean(pr && existing && (await this.recordIsValid(existing, state, binding)));
      if (
        detail &&
        (trustedPullRequest !== Boolean(update) ||
          (update &&
            (existing?.session !== update.session ||
              existing.cwd !== update.cwd ||
              (await this.git.localBranchOid(branch)) !== update.localOid)))
      ) {
        throw new WorkspaceError("The pull request workspace changed during lookup. Retry the command.");
      }
      const ownerPid = options.leasePid ?? process.pid;
      const lease = existing ? await state.readLease(existing.session) : undefined;
      const ownLease = lease?.pid === ownerPid && lease.hostname === hostname() && lease.session === existing?.session;
      if (lease && (await state.processIsLive(lease)) && !ownLease) {
        throw new WorkspaceError(`Workspace ${branch} is active in another Pi session`);
      }
      const mutableCheckout = this.mutableCheckoutForActivation(paths, branch, options.parallel);
      if (mutableCheckout === paths.commonDir) {
        throw new WorkspaceError(
          `Cannot locate the primary checkout for ${paths.commonDir}. Run from its source directory.`,
        );
      }
      // Pi can fork a missing-directory session to another path without its workspace lease.
      if (mutableCheckout && !(await pathExists(mutableCheckout))) {
        throw new WorkspaceError(
          `Registered workspace checkout is missing: ${mutableCheckout}. Restore the directory, or inspect git worktree list and remove stale registrations with git worktree prune. Then retry without --worktree to use the primary checkout.`,
        );
      }
      if (mutableCheckout) await this.assertCheckoutAvailable(state, mutableCheckout, ownerPid, config);
      // Reuse the verified binding. A second session manager must not write to a live conversation.
      const liveRename =
        options.onCurrentRename &&
        !options.parallel &&
        !detail &&
        ownLease &&
        lease.branch !== branch &&
        binding?.session?.metadata?.branch === lease.branch &&
        existing?.session === options.currentSession &&
        existing?.cwd === paths.currentCwd &&
        worktrees.some((tree) => tree.cwd === existing.cwd && tree.branch === branch)
          ? existing
          : undefined;
      const rollback: Rollback = {
        primary: paths.primaryCwd,
        previousPrimaryBranch:
          mutableCheckout === paths.primaryCwd
            ? (worktrees[0].branch ?? (await this.git.branch(paths.primaryCwd)))
            : undefined,
      };
      let acquired: WorkspaceRecord | undefined;
      // The network or the mutation lock can outlast the idle check in the UI.
      options.validateIdle?.();
      try {
        if (update && update.choice !== "keep-local") {
          await this.applyPullRequestUpdate(branch, update, paths, rollback);
        }
        const activation = await this.prepareActivationBranch(
          state,
          branch,
          pr,
          existing,
          options.parallel,
          detail,
          trustedPullRequest,
          rollback,
          { paths, config, binding },
          expected ?? liveRename,
        );
        const { record } = activation.result;
        const retained = ownLease && lease.session === record.session;
        // Switching to the same file would run session_shutdown and release the lease we still need.
        if (retained && options.currentSession && resolve(options.currentSession) === resolve(record.session)) {
          if (lease.branch !== record.branch) await state.acquireLeaseLocked(record, ownerPid);
          if (liveRename) options.onCurrentRename?.(record);
          return activation.result;
        }
        await state.acquireLeaseLocked(record, ownerPid);
        if (!retained) acquired = record;
        const switched = await options.switchSession(record.session);
        if (switched.cancelled) throw new WorkspaceError("Workspace switch was cancelled");
        return activation.result;
      } catch (error) {
        if (acquired) await state.releaseLease(acquired, ownerPid);
        await this.rollback(state, rollback);
        throw error;
      }
    });
  }

  async create(options: NewWorkspaceOptions, activation: ActivationOptions): Promise<Activation> {
    const labels = normalizeWorkspaceLabels(options);
    if (options.pm && !options.parallel) throw new WorkspaceError("A PM worktree requires a managed workspace");
    const paths = await this.git.paths();
    const state = await this.state(paths);
    return state.withMutationLock(async () => {
      const primary = paths.primaryCwd;
      if (!options.parallel && primary === paths.commonDir) {
        throw new WorkspaceError(
          `Cannot locate the primary checkout for ${paths.commonDir}. Run from its source directory.`,
        );
      }
      const from =
        options.from === undefined
          ? await this.git.assertRef("refs/heads/main")
          : options.from === "current"
            ? await this.git.assertRef("HEAD")
            : await this.git.assertRef(options.from);
      const baseBranch =
        options.from === undefined
          ? "main"
          : await this.git.localBranchForRef(options.from === "current" ? "HEAD" : options.from);
      await this.git.assertNewBranch(options.branch);
      assertNoPendingPrune(await state.readWorkspaceConfig(), options.branch);
      const rollback: Rollback = {
        primary,
        previousPrimaryBranch: options.parallel ? undefined : await this.git.branch(primary),
        createdBranch: options.branch,
      };
      const ownerPid = activation.leasePid ?? process.pid;
      if (!options.parallel) await this.assertCheckoutAvailable(state, primary, ownerPid);
      let cwd: string;
      activation.validateIdle?.();
      try {
        if (options.parallel) {
          cwd = await this.createManagedWorktree(state, options.branch, rollback, from, false, options.pm);
        } else {
          await this.git.createBranch(options.branch, from, primary);
          cwd = primary;
        }
        const config = await state.readWorkspaceConfig();
        const record = {
          ...(await this.createRecord(state, options.branch, cwd, undefined, baseBranch, from, config)),
          worktreeId: rollback.worktreeId,
          ...labels,
        };
        rollback.record = record;
        rollback.createdSession = record.session;
        rollback.config = config.snapshot(state.workspaceKeys(options.branch));
        await state.putWorkspace(record);
        await state.putLast(record);
        const result: Activation = {
          record,
          createdSession: true,
          ...(rollback.createdWorktree ? { createdWorktree: rollback.createdWorktree } : {}),
          ...(!options.parallel ? { previousPrimaryBranch: rollback.previousPrimaryBranch } : {}),
        };
        await state.acquireLeaseLocked(record, ownerPid);
        const switched = await activation.switchSession(record.session);
        if (switched.cancelled) throw new WorkspaceError("Workspace switch was cancelled");
        return result;
      } catch (error) {
        if (rollback.record) await state.releaseLease(rollback.record, activation.leasePid ?? process.pid);
        await this.rollback(state, rollback);
        throw error;
      }
    });
  }

  private pullRequestIdentity(detail: PullRequestDetails): TrackedPullRequest {
    return {
      number: detail.number,
      url: detail.url,
      baseRepository: detail.baseRepository,
      headRepository: detail.headRepository,
      headRef: detail.headRef,
      ...(detail.headOid ? { headOid: detail.headOid } : {}),
    };
  }

  // The network and the user can take arbitrary time. Check this plan again under the mutation lock.
  private async planPullRequestUpdate(
    state: WorkspaceState,
    detail: PullRequestDetails,
    options: ActivationOptions,
  ): Promise<PullRequestUpdate | undefined> {
    const { branch, headOid: remoteOid } = detail;
    const snapshot = await state.getWorkspaceSnapshot(branch, await state.readWorkspaceConfig());
    if (
      !snapshot ||
      !snapshot.record.prs?.some((pr) => samePullRequest(pr, detail)) ||
      !(await this.recordIsValid(snapshot.record, state, snapshot))
    )
      return undefined;
    const { session, cwd } = snapshot.record;
    const localOid = await this.git.localBranchOid(branch);
    if (!localOid || !remoteOid) throw new WorkspaceError("Trusted pull request branch has no commit");
    const plan = { session, cwd, localOid, remoteOid };
    if (localOid === remoteOid) return { ...plan, choice: "keep-local" };
    if (!options.resolvePullRequestDivergence) {
      throw new WorkspaceError(
        `Pull request #${detail.number} differs from the local branch. Run /ws #${detail.number} in Pi to choose an update.`,
      );
    }
    if (!(await this.git.hasCommit(remoteOid))) {
      await this.git.fetchCommit(`https://github.com/${detail.headRepository}.git`, remoteOid);
    }
    const canFastForward = await this.git.isAncestor(localOid, remoteOid);
    const choice = await options.resolvePullRequestDivergence({
      branch,
      number: detail.number,
      url: detail.url,
      localOid,
      remoteOid,
      canFastForward,
    });
    if (choice === "cancel") throw new WorkspaceError("Pull request activation was cancelled");
    if (choice === "keep-local") return { ...plan, choice };
    if (choice === "fast-forward" && !canFastForward) {
      throw new WorkspaceError("The local pull request branch cannot fast-forward to the remote head");
    }
    if (choice !== "fast-forward" && choice !== "reset") {
      throw new WorkspaceError("Pull request update choice is invalid");
    }
    return { ...plan, choice };
  }

  private async applyPullRequestUpdate(
    branch: string,
    update: PullRequestUpdate,
    paths: RepositoryPaths,
    rollback: Rollback,
  ): Promise<void> {
    const { cwd, localOid, remoteOid, choice } = update;
    const checkout = paths.worktrees.find((entry) => entry.branch === branch);
    if (checkout && !(await samePath(checkout.cwd, cwd))) {
      throw new WorkspaceError("The pull request branch is now checked out in another worktree");
    }
    await this.git.assertClean(cwd);
    if (choice === "reset") {
      const recovery = `refs/pi-workspace/recovery/${stableHash(branch, 32)}/${Date.now()}-${randomUUID()}`;
      if (!(await this.git.updateRef(recovery, localOid, "0".repeat(localOid.length)))) {
        throw new WorkspaceError("Could not create a pull request recovery ref");
      }
    }
    if (checkout) {
      if ((await this.git.branch(cwd)) !== branch || (await this.git.branchOid(cwd)) !== localOid) {
        throw new WorkspaceError("The checkout changed before the pull request update");
      }
      if (choice === "fast-forward") await this.git.fastForward(cwd, remoteOid);
      else await this.git.resetHard(cwd, remoteOid);
    } else {
      await this.git.updateBranch(branch, remoteOid, localOid);
    }
    rollback.branchMutation = { branch, oldOid: localOid, newOid: remoteOid };
  }

  private async sessionForWorkspace(
    state: WorkspaceState,
    branch: string,
    cwd: string,
    pr: PullRequest | undefined,
    existing: WorkspaceRecord | undefined,
  ): Promise<{ metadata: WorkspaceMetadata; session: string; created: boolean }> {
    const saved = existing?.prs?.filter(isPullRequest);
    const prs = pr ? (saved?.map((linked) => (samePullRequest(linked, pr) ? pr : linked)) ?? [pr]) : saved;
    const metadata = workspaceMetadata(state.commonDir, branch, cwd, prs);
    if (existing && !(await samePath(existing.cwd, cwd))) {
      const sourceMetadata = workspaceMetadata(state.commonDir, branch, existing.cwd, prs);
      if (await this.sessionMatches(existing, sourceMetadata, state)) {
        return { metadata, session: await this.sessions.fork(existing.session, metadata), created: true };
      }
    }
    const session =
      existing && (await this.sessionMatches(existing, metadata, state))
        ? existing.session
        : await this.sessions.create(metadata);
    return { metadata, session, created: !existing || session !== existing.session };
  }

  private async reusableBinding(binding: WorkspaceRecordSnapshot, cwd: string): Promise<WorkspaceRecord | undefined> {
    const { record, session } = binding;
    if (!this.sessions.validateSnapshot || record.cwd !== cwd) return undefined;
    const { prs = [], prUrls = [] } = record;
    if (prs.length !== prUrls.length || !prs.every((pr, index) => isPullRequest(pr) && pr.url === prUrls[index])) {
      return undefined;
    }
    const metadata = workspaceMetadata(record.repository, record.branch, cwd, prs);
    return (await this.sessions.validateSnapshot(session, metadata)) ? record : undefined;
  }

  private async prepareActivationBranch(
    state: WorkspaceState,
    branch: string,
    pr: PullRequest | undefined,
    existing: WorkspaceRecord | undefined,
    parallel: boolean,
    detail: PullRequestDetails | undefined,
    trustedPullRequest: boolean,
    rollback: Rollback,
    snapshot: ActivationSnapshot,
    expected?: WorkspaceRecord,
  ): Promise<{ result: Activation; rollback: Rollback }> {
    const primary = rollback.primary;
    if (!primary) throw new WorkspaceError("Git did not report a primary checkout");
    // A PR update can wait for user input or change a checkout. Read Git again after it.
    const paths = detail ? await this.git.paths() : snapshot.paths;
    const current = paths.currentCwd;
    const worktree = paths.worktrees.find((entry) => entry.branch === branch);
    if (expected) {
      const selectedCwd = worktree?.cwd ?? primary;
      if ((parallel && selectedCwd === primary) || !(await samePath(expected.cwd, selectedCwd))) {
        throw new WorkspaceError(`Expected session requires the saved checkout for workspace ${branch}`);
      }
    }
    let cwd: string;
    let needsPrCheckout = detail !== undefined && !trustedPullRequest;
    let createdSession = false;

    if (worktree?.cwd && (await this.git.isManagedWorktree(worktree.cwd, paths))) {
      if (!existing || !(await samePath(existing.cwd, worktree.cwd))) {
        if (!detail || !existing) {
          throw new WorkspaceError(`Branch ${branch} is already checked out in another worktree`);
        }
      }
      cwd = worktree.cwd;
      if (trustedPullRequest) needsPrCheckout = false;
    } else if (worktree?.cwd === primary) {
      if (parallel) {
        if (branch === "main") throw new WorkspaceError("The main workspace cannot be promoted to a worktree");
        if (detail && !trustedPullRequest) await this.checkoutPullRequest(detail, primary);
        return this.promotePrimary(state, branch, pr, existing, rollback);
      }
      cwd = primary;
      if (trustedPullRequest && existing && (await samePath(existing.cwd, cwd))) needsPrCheckout = false;
    } else if (worktree?.cwd) {
      if (existing && (await samePath(existing.cwd, worktree.cwd))) {
        cwd = worktree.cwd;
        if (trustedPullRequest) needsPrCheckout = false;
      } else if (worktree.cwd === current) {
        cwd = worktree.cwd;
      } else {
        throw new WorkspaceError(`Branch ${branch} is already checked out in another worktree`);
      }
    } else if (parallel) {
      if (detail && !trustedPullRequest) {
        cwd = await this.createManagedWorktree(state, branch, rollback, await this.git.assertRef("HEAD"), true);
      } else {
        await this.git.assertLocalBranch(branch);
        cwd = await this.createManagedWorktree(state, branch, rollback);
      }
    } else {
      if (!detail || trustedPullRequest) {
        await this.git.assertLocalBranch(branch);
        await this.git.checkout(branch, primary);
      }
      cwd = primary;
    }

    if (detail && needsPrCheckout) await this.checkoutPullRequest(detail, cwd);
    // Checkout hooks can change local config. Take a new rollback snapshot after a checkout or PR update.
    const config = !detail && worktree ? snapshot.config : await state.readWorkspaceConfig();
    let record: WorkspaceRecord;
    const resume =
      expected ??
      (!detail && worktree && existing && snapshot.binding
        ? await this.reusableBinding(snapshot.binding, cwd)
        : undefined);
    if (resume) {
      // The saved repository path can be a symlink after a move. Leases use the current canonical path.
      record = { ...resume, repository: state.commonDir };
      await state.rememberRepository();
      if (config.get(state.lastKey) !== branch) {
        rollback.config = config.snapshot([state.lastKey]);
        await state.putLast(record);
      }
    } else {
      const { metadata, session, created } = await this.sessionForWorkspace(state, branch, cwd, pr, existing);
      createdSession = created;
      if (createdSession) rollback.createdSession = session;
      record = {
        version: 2,
        repository: state.commonDir,
        branch,
        ...(await state.getWorkspaceLabels(branch, config)),
        worktreeId: rollback.worktreeId ?? existing?.worktreeId,
        session,
        cwd: await canonicalPath(cwd),
        ...workspacePullRequestFields(metadata.prs),
        updatedAt: now(),
      };
      rollback.record = record;
      rollback.config = config.snapshot(state.workspaceKeys(branch));
      if (cwd === primary && record.worktreeId && !(await pathExists(durablePmPath(state, record.worktreeId)))) {
        delete record.worktreeId;
        await state.unsetConfig(state.worktreeIdKey(branch));
      }
      await state.putWorkspace(record);
      await state.putLast(record);
    }
    return {
      result: {
        record,
        createdSession,
        ...(rollback.createdWorktree ? { createdWorktree: rollback.createdWorktree } : {}),
        ...(rollback.previousPrimaryBranch !== branch ? { previousPrimaryBranch: rollback.previousPrimaryBranch } : {}),
      },
      rollback,
    };
  }

  private async promotePrimary(
    state: WorkspaceState,
    branch: string,
    pr: PullRequest | undefined,
    existing: WorkspaceRecord | undefined,
    rollback: Rollback,
  ): Promise<{ result: Activation; rollback: Rollback }> {
    const primary = rollback.primary;
    if (!primary) throw new WorkspaceError("Git did not report a primary checkout");
    await this.git.assertLocalBranch("main");
    await this.git.assertClean(primary);
    await this.git.checkout("main", primary);
    const cwd = await this.createManagedWorktree(state, branch, rollback);
    const resolvedSession = await this.sessionForWorkspace(state, branch, cwd, pr, existing);
    const { metadata, session } = resolvedSession;
    if (!resolvedSession.created) throw new WorkspaceError("Could not relocate the workspace session");
    rollback.createdSession = session;
    const record: WorkspaceRecord = {
      version: 2,
      repository: state.commonDir,
      branch,
      ...(await state.getWorkspaceLabels(branch)),
      worktreeId: rollback.worktreeId,
      session,
      cwd,
      ...workspacePullRequestFields(metadata.prs),
      updatedAt: now(),
    };
    rollback.record = record;
    rollback.config = (await state.readWorkspaceConfig()).snapshot(state.workspaceKeys(branch));
    await state.putWorkspace(record);
    await state.putLast(record);
    return {
      result: {
        record,
        createdSession: true,
        createdWorktree: cwd,
        previousPrimaryBranch: branch,
      },
      rollback,
    };
  }

  private async createManagedWorktree(
    state: WorkspaceState,
    branch: string,
    rollback: Rollback,
    from?: string,
    detached = false,
    externalPm?: string,
  ): Promise<string> {
    const workspace = state.workspacePath(branch);
    const reusePm = await prunePathExists(workspace);
    if (reusePm && !(await canReuseRetainedPm(state, branch))) {
      throw new WorkspaceError("Managed workspace path already exists and is not reusable");
    }
    if (reusePm && externalPm && (await canonicalPath(externalPm)) !== state.workspacePmPath(branch)) {
      throw new WorkspaceError(`This workspace already has PM data at ${state.workspacePmPath(branch)}`);
    }
    const path = state.worktreePath(branch);
    if (detached) {
      if (!from) throw new WorkspaceError("Managed detached worktree requires a ref");
      await this.git.addDetachedWorktree(path, from);
    } else {
      await this.git.addWorktree(path, branch, from);
    }
    const cwd = await canonicalPath(path);
    rollback.createdWorktree = cwd;
    if (!reusePm) rollback.createdWorkspace = workspace;
    let pm = externalPm;
    if (!reusePm && !rollback.createdBranch && !pm) {
      const previousId = await state.getConfig(state.worktreeIdKey(branch));
      const previousPm = previousId && durablePmPath(state, previousId);
      if (previousPm && (await pathExists(previousPm))) pm = previousPm;
    }
    if (!reusePm) await this.git.initializeWorkspacePm(state.workspacePmPath(branch), pm);
    rollback.worktreeId = (await claimWorktree(state, cwd)).id;
    return cwd;
  }

  private async createRecord(
    state: WorkspaceState,
    branch: string,
    cwd: string,
    prs: PullRequest[] | undefined,
    baseBranch?: string,
    baseOid?: string,
    config?: WorkspaceConfigSnapshot,
  ): Promise<WorkspaceRecord> {
    const labels = await state.getWorkspaceLabels(branch, config);
    const canonicalCwd = await canonicalPath(cwd);
    const session = await this.sessions.create(workspaceMetadata(state.commonDir, branch, canonicalCwd, prs));
    return {
      version: 2,
      repository: state.commonDir,
      branch,
      ...(baseBranch ? { baseBranch } : {}),
      ...(baseOid ? { baseOid } : {}),
      ...labels,
      session,
      cwd: canonicalCwd,
      ...workspacePullRequestFields(prs),
      updatedAt: now(),
    };
  }

  private async rollback(state: WorkspaceState, rollback: Rollback): Promise<void> {
    if (rollback.config) {
      try {
        await state.restore(rollback.config);
      } catch {
        // Preserve the original failure. The remaining state is safe to repair.
      }
    }
    if (rollback.branchMutation) {
      try {
        const mutation = rollback.branchMutation;
        if ((await this.git.localBranchOid(mutation.branch)) === mutation.newOid) {
          const worktree = await this.git.findWorktree(mutation.branch);
          if (worktree) {
            await this.git.assertClean(worktree.cwd);
            await this.git.resetHard(worktree.cwd, mutation.oldOid);
          } else {
            await this.git.updateBranch(mutation.branch, mutation.oldOid, mutation.newOid);
          }
        }
      } catch {
        // Keep the recovery ref when branch rollback is not safe.
      }
    }
    let removedWorktree = !rollback.createdWorktree;
    if (rollback.createdWorktree) {
      try {
        await this.git.removeWorktree(rollback.createdWorktree);
        removedWorktree = true;
      } catch {
        // A non-clean worktree is retained for manual inspection.
      }
    }
    if (rollback.createdWorkspace && removedWorktree) {
      try {
        await rm(rollback.createdWorkspace, { recursive: true, force: true });
      } catch {
        // A failed workspace cleanup does not make the operation unsafe.
      }
    }
    if (rollback.primary && rollback.previousPrimaryBranch) {
      try {
        if ((await this.git.branch(rollback.primary)) !== rollback.previousPrimaryBranch) {
          await this.git.checkout(rollback.previousPrimaryBranch, rollback.primary);
        }
      } catch {
        // Do not force a checkout during rollback.
      }
    }
    if (rollback.createdBranch) {
      try {
        await this.git.deleteBranch(rollback.createdBranch);
      } catch {
        // A branch that is not safely deletable is retained.
      }
    }
    if (rollback.createdSession) {
      try {
        await rm(rollback.createdSession, { force: true });
      } catch {
        // The session contains no new user work before a failed switch.
      }
    }
  }
}
