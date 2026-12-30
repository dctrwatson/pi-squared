import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, rm } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { canonicalPath, GitRepository, type RepositoryPaths } from "./git.ts";
import { normalizeWorkspaceLabels } from "./labels.ts";
import { WorkspaceError } from "./process.ts";
import {
  PiSessionStore,
  readWorkspaceSession,
  type SessionStore,
  samePullRequest,
  samePullRequests,
  type WorkspaceSessionSnapshot,
  workspaceMetadata,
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
  WorkspaceMergeCleanup,
  WorkspaceMergeOptions,
  WorkspaceMergePlan,
  WorkspaceMergeResult,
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

export function parseWorkspaceMerge(words: string[], command = "/ws merge"): WorkspaceMergeOptions {
  let base: string | undefined;
  let mode: WorkspaceMergeOptions["mode"] = "ff";
  for (const word of words) {
    if (word === "--squash") {
      mode = "squash";
      continue;
    }
    if (word.startsWith("--")) throw new WorkspaceError(`Unknown workspace merge option: ${word}`);
    if (base) throw new WorkspaceError(`${command} accepts one base branch`);
    const target = parseWorkspaceTarget(word);
    if (!target || target.type !== "branch") throw new WorkspaceError(`${command} requires a local base branch`);
    base = target.branch;
  }
  if (!base) throw new WorkspaceError(`${command} requires a base branch`);
  return { base, mode };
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
    return new WorkspaceState(this.git, paths.commonDir, paths.primaryCwd);
  }

  private async githubRepository(required: boolean): Promise<string | undefined> {
    const baseResult = await this.git.runner.run("gh", ["repo", "view", "--json", "nameWithOwner"], {
      cwd: this.git.cwd,
    });
    if (baseResult.code !== 0) {
      if (!required) return undefined;
      throw new WorkspaceError(`gh repo view failed: ${(baseResult.stderr || baseResult.stdout).trim().slice(0, 300)}`);
    }
    const baseRepository = repositoryName(this.parseGhJson(baseResult.stdout, "gh repo view"));
    if (!baseRepository && required) throw new WorkspaceError("gh repo view returned no repository identity");
    return baseRepository;
  }

  private async lookupPullRequest(
    target: Extract<WorkspaceTarget, { type: "pr" }>,
  ): Promise<PullRequestDetails | PullRequestReference> {
    const identifier = target.url ? canonicalPullRequestUrl(target.url) : String(target.number);
    if (!identifier || !Number.isSafeInteger(target.number) || target.number <= 0) {
      throw new WorkspaceError("A valid GitHub pull request URL or number is required");
    }
    const result = await this.git.runner.run(
      "gh",
      ["pr", "view", identifier, "--json", "number,url,headRefName,headRefOid,headRepository"],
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
    const baseRepository = await this.githubRepository(true);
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
    const localRepository = !target.url || canTrack ? await this.githubRepository(!target.url) : undefined;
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
    return state.withMutationLock(async () => {
      const validateBinding = async (): Promise<{ record: WorkspaceRecord; cwd: string }> => {
        const paths = await this.git.paths();
        const cwd = await canonicalPath(paths.currentCwd);
        const branch = await this.git.branch(cwd);
        if (branch !== binding.branch)
          throw new WorkspaceError("The current workspace branch changed before its pull request was linked");
        const record = await state.getWorkspace(binding.branch);
        if (!record || resolve(record.session) !== resolve(binding.session) || !(await samePath(record.cwd, cwd))) {
          throw new WorkspaceError("The active session does not match the current workspace binding");
        }
        if (!(await this.recordIsValid(record, state))) {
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
      const current = await validateBinding();
      if (current.cwd !== initial.cwd)
        throw new WorkspaceError("The current workspace changed before its pull request was linked");
      const prs = current.record.prs ?? [];
      const existing = prs.find((linked) => sameUrl(linked.url, pr.url));
      const result = { branch: binding.branch, pr };
      // A reference does not replace a tracked link or become one on retry.
      if (existing && (existing.referenceOnly || pr.referenceOnly)) return { ...result, pr: existing };
      if (existing && !samePullRequest(existing, pr)) {
        throw new WorkspaceError(`Pull request #${pr.number} does not match its saved link`);
      }
      if (
        existing &&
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
    if (!(await this.recordMatchesRepository(record, state))) return false;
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
      metadata.branch === record.branch ||
      (await canonicalPath(metadata.repository)) !== state.commonDir ||
      !(await samePath(metadata.cwd, record.cwd)) ||
      !samePullRequests(metadata.prs, record.prs) ||
      (await this.git.localBranchOid(metadata.branch)) ||
      !(await this.git.localBranchOid(record.branch))
    )
      return false;
    return true;
  }

  private async sessionMatches(
    record: WorkspaceRecord,
    metadata: WorkspaceMetadata,
    state?: WorkspaceState,
  ): Promise<boolean> {
    if (await this.sessions.validate(record.session, metadata)) return true;
    if (state && (await this.isRenamedBranchBinding(record, state)) && this.sessions.rebind) {
      return this.sessions.rebind(record.session, metadata);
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
      const lease = await state.readLease(session);
      if (!lease || !(await state.processIsLive(lease))) continue;
      if (lease.pid === ownerPid && lease.hostname === hostname()) continue;
      const snapshot = await state.getWorkspaceSnapshot(branch, bindings);
      if (snapshot && (await samePath(snapshot.record.cwd, cwd))) return { record: snapshot.record, lease };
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

  private async assertMergeBaseAvailable(state: WorkspaceState, cwd: string, sourceSession: string): Promise<void> {
    for (const record of await state.listWorkspaces()) {
      if (resolve(record.session) === resolve(sourceSession) || !(await samePath(record.cwd, cwd))) continue;
      const lease = await state.readLease(record.session);
      if (lease && (await state.processIsLive(lease))) {
        throw new WorkspaceError(`Workspace ${record.branch} is active in another Pi session`);
      }
    }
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
      if (!lease || (lease.pid === ownerPid && lease.hostname === hostname())) continue;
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
      const record = await state.getWorkspace(branch);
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
      const lease = await state.readLease(record.session);
      const active = lease !== undefined && (await state.processIsLive(lease));
      result.push({
        record,
        placement: await this.placement(record, state.primaryCwd),
        recency: await state.sessionRecency(record.session),
        dirty: false,
        stale,
        active,
        ...(active && lease ? { activeLease: lease } : {}),
      });
    }
    // The picker does not show a dirty flag for active workspaces or offer blocked checkouts.
    let visible = result;
    if (options.forPicker) {
      const candidates = result.filter((status) => !status.active && !status.stale);
      const blocked = await this.activationBlockers(result, candidates, false, process.pid, paths);
      visible = result.filter((status) => status.active || status.stale || !blocked.has(status.record.branch));
    }
    const dirtyByCheckout = new Map<string, boolean>();
    for (const status of visible) {
      if (status.stale || (options.forPicker && status.active)) continue;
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

  async prune(): Promise<PruneResult> {
    const state = await this.state();
    const currentCwd = (await this.git.paths()).currentCwd;
    return state.withMutationLock(async () => {
      const result: PruneResult = { pruned: [], skipped: [] };
      for (const record of await state.listWorkspaces()) {
        if (!(await this.git.isManagedWorktree(record.cwd))) continue;
        if (await samePath(record.cwd, currentCwd)) {
          result.skipped.push({ branch: record.branch, reason: "workspace is the current checkout" });
          continue;
        }
        const worktree = await this.git.findWorktree(record.branch);
        if (worktree && !(await samePath(worktree.cwd, record.cwd))) {
          result.skipped.push({ branch: record.branch, reason: "branch is checked out elsewhere" });
          continue;
        }
        if (!worktree && (await pathExists(record.cwd))) {
          result.skipped.push({ branch: record.branch, reason: "managed worktree is unavailable" });
          continue;
        }
        const lease = await state.readLease(record.session);
        if (lease && (await state.processIsLive(lease))) {
          result.skipped.push({ branch: record.branch, reason: "workspace is active" });
          continue;
        }
        if (lease) await state.removeKnownStaleLease(record.session);
        let integrated = false;
        if (record.baseBranch && record.baseBranch !== record.branch) {
          try {
            const [sourceOid, baseOid] = await Promise.all([
              this.git.localBranchOid(record.branch),
              this.git.localBranchOid(record.baseBranch),
            ]);
            integrated = Boolean(
              sourceOid &&
                baseOid &&
                record.baseOid &&
                sourceOid !== record.baseOid &&
                (await this.git.integrationIntoBase(sourceOid, baseOid)),
            );
          } catch {
            // A remote deletion can still prove that the workspace is ready to prune.
          }
        }
        if (!integrated) {
          let remote: string | undefined;
          let remoteExists: boolean;
          try {
            remote = await this.git.remoteForBranch(record.branch);
            if (!remote) {
              const base = record.baseBranch
                ? ` and is not integrated into ${record.baseBranch}`
                : " and has no recorded base branch";
              result.skipped.push({ branch: record.branch, reason: `no remote is configured${base}` });
              continue;
            }
            remoteExists = await this.git.remoteBranchExists(remote, record.branch);
          } catch (error) {
            result.skipped.push({
              branch: record.branch,
              reason: `could not verify remote: ${error instanceof Error ? error.message : String(error)}`,
            });
            continue;
          }
          if (remoteExists) {
            const base = record.baseBranch ? ` and branch is not integrated into ${record.baseBranch}` : "";
            result.skipped.push({ branch: record.branch, reason: `remote branch exists on ${remote}${base}` });
            continue;
          }
        }
        const workspace = dirname(record.cwd);
        const workspacePm = join(workspace, "pm");
        try {
          if (worktree) await this.git.assertClean(record.cwd);
          if (await pathExists(workspacePm)) await this.git.assertClean(workspacePm);
          if (worktree) await this.git.removeWorktree(record.cwd);
          await rm(workspace, { recursive: true, force: true });
          await state.removeWorkspace(record.branch);
          result.pruned.push(record.branch);
        } catch (error) {
          result.skipped.push({
            branch: record.branch,
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return result;
    });
  }

  async pendingMergeCleanup(base: string, session: string | undefined): Promise<WorkspaceMergeCleanup | undefined> {
    if (!session) return undefined;
    const state = await this.state();
    const paths = await this.git.paths();
    const source = await this.git.branch(paths.currentCwd);
    const cleanup = await state.getMergeCleanup(source);
    if (!cleanup) return undefined;
    if (cleanup.base !== base) throw new WorkspaceError(`Workspace cleanup is pending for base branch ${cleanup.base}`);
    if (resolve(cleanup.session) !== resolve(session) || !(await samePath(cleanup.sourceCwd, paths.currentCwd))) {
      throw new WorkspaceError("The pending workspace cleanup belongs to another Pi session");
    }
    const [sourceOid, baseOid] = await Promise.all([this.git.localBranchOid(source), this.git.localBranchOid(base)]);
    if (sourceOid !== cleanup.sourceOid)
      throw new WorkspaceError("The source branch changed after the pending workspace merge");
    const expectedBaseOids =
      cleanup.phase === "merged" ? [cleanup.baseOid] : [cleanup.preMergeBaseOid, cleanup.baseOid];
    if (!baseOid || !expectedBaseOids.includes(baseOid)) {
      throw new WorkspaceError("The base branch changed after the pending workspace merge");
    }
    return cleanup;
  }

  async resumeMergeCleanup(cleanup: WorkspaceMergeCleanup, ownerPid = process.pid): Promise<WorkspaceMergeCleanup> {
    const git = new GitRepository(cleanup.primaryCwd, this.git.runner);
    const paths = await git.paths();
    const state = new WorkspaceState(git, paths.commonDir, paths.primaryCwd);
    return state.withMutationLock(async () => {
      const record = await state.getWorkspace(cleanup.source);
      if (!record || resolve(record.session) !== resolve(cleanup.session)) {
        throw new WorkspaceError("The pending workspace cleanup is stale");
      }
      const lease = await state.readLease(record.session);
      if (!lease || lease.pid !== ownerPid || lease.hostname !== hostname() || lease.session !== record.session) {
        throw new WorkspaceError("The current Pi process does not own this workspace");
      }
      const baseWorktree = await git.findWorktree(cleanup.base);
      if (!baseWorktree || !(await samePath(baseWorktree.cwd, paths.primaryCwd))) {
        throw new WorkspaceError(`Base branch ${cleanup.base} must be checked out in the primary checkout`);
      }
      await this.assertMergeBaseAvailable(state, baseWorktree.cwd, record.session);
      const [sourceOid, baseOid] = await Promise.all([
        git.localBranchOid(cleanup.source),
        git.localBranchOid(cleanup.base),
      ]);
      if (sourceOid !== cleanup.sourceOid)
        throw new WorkspaceError("The source branch changed before workspace cleanup");
      if (baseOid === cleanup.preMergeBaseOid) {
        await git.assertClean(baseWorktree.cwd);
        await git.fastForward(baseWorktree.cwd, cleanup.baseOid);
      } else if (baseOid !== cleanup.baseOid) {
        throw new WorkspaceError("The base branch changed before workspace cleanup");
      }
      const merged = { ...cleanup, phase: "merged" as const };
      await state.putMergeCleanup(merged);
      return merged;
    });
  }

  async prepareMerge(
    options: WorkspaceMergeOptions,
    session: string | undefined,
    ownerPid = process.pid,
  ): Promise<WorkspaceMergePlan> {
    if (!session) throw new WorkspaceError("The current Pi session is not persisted");
    const state = await this.state();
    return state.withMutationLock(async () => {
      const paths = await this.git.paths();
      const source = await this.git.branch(paths.currentCwd);
      if (source === options.base) throw new WorkspaceError("A workspace cannot merge into itself");
      const record = await state.getWorkspace(source);
      if (
        !record ||
        !(await samePath(record.cwd, paths.currentCwd)) ||
        !(await this.git.isManagedWorktree(record.cwd))
      ) {
        throw new WorkspaceError("/ws merge requires the current managed workspace");
      }
      if (resolve(record.session) !== resolve(session))
        throw new WorkspaceError("The current session does not own this workspace");
      const lease = await state.readLease(record.session);
      if (!lease || lease.pid !== ownerPid || lease.hostname !== hostname() || lease.session !== record.session) {
        throw new WorkspaceError("The current Pi process does not own this workspace");
      }
      const [sourceOid, baseOid] = await Promise.all([
        this.git.localBranchOid(source),
        this.git.localBranchOid(options.base),
      ]);
      if (!sourceOid) throw new WorkspaceError(`Local branch does not exist: ${source}`);
      if (!baseOid) throw new WorkspaceError(`Local base branch does not exist: ${options.base}`);
      const baseWorktree = await this.git.findWorktree(options.base);
      if (!baseWorktree || !(await samePath(baseWorktree.cwd, paths.primaryCwd))) {
        throw new WorkspaceError(`Base branch ${options.base} must be checked out in the primary checkout`);
      }
      await this.assertMergeBaseAvailable(state, baseWorktree.cwd, record.session);
      await this.git.assertClean(baseWorktree.cwd);
      if (!record.baseBranch || (record.baseBranch === options.base && !record.baseOid)) {
        const recordedBaseOid = record.baseOid ?? (await this.git.mergeBase(sourceOid, baseOid)) ?? baseOid;
        await state.putWorkspace({ ...record, baseBranch: options.base, baseOid: recordedBaseOid, updatedAt: now() });
      }
      const operationId = randomUUID();
      const recoveryRef = `refs/pi-workspace/recovery/${stableHash(source, 32)}/${Date.now()}-${operationId}`;
      if (!(await this.git.updateRef(recoveryRef, sourceOid, "0".repeat(sourceOid.length)))) {
        throw new WorkspaceError("Could not create a workspace merge recovery ref");
      }
      return {
        ...options,
        operationId,
        source,
        sourceCwd: record.cwd,
        sourceOid,
        primaryCwd: paths.primaryCwd,
        session: record.session,
        baseOid,
        recoveryRef,
      };
    });
  }

  private async createSquashCommit(
    git: GitRepository,
    state: WorkspaceState,
    plan: WorkspaceMergePlan,
    sourceOid: string,
  ): Promise<string> {
    const temporary = join(state.root, `.merge-${plan.operationId}`);
    let worktreeAdded = false;
    try {
      await git.addDetachedWorktree(temporary, plan.baseOid);
      worktreeAdded = true;
      await git.run(["merge", "--squash", "--no-commit", sourceOid], temporary);
      await git.run(["commit", "-m", `Merge branch '${plan.source}' into ${plan.base}`], temporary);
      // Wait for Git before the finally block removes the temporary worktree.
      return await git.branchOid(temporary);
    } finally {
      if (worktreeAdded) {
        try {
          await git.removeWorktreeForce(temporary);
        } catch {
          // The temporary checkout contains no unique source commits.
        }
      }
      await rm(temporary, { recursive: true, force: true });
    }
  }

  async cancelMerge(plan: WorkspaceMergePlan): Promise<void> {
    const git = new GitRepository(plan.primaryCwd, this.git.runner);
    await git.updateRef(plan.recoveryRef, undefined, plan.sourceOid);
  }

  async mergeWorkspace(plan: WorkspaceMergePlan, ownerPid = process.pid): Promise<WorkspaceMergeCleanup> {
    const git = new GitRepository(plan.primaryCwd, this.git.runner);
    const paths = await git.paths();
    if (!(await samePath(paths.primaryCwd, plan.primaryCwd))) throw new WorkspaceError("The merge repository changed");
    const state = new WorkspaceState(git, paths.commonDir, paths.primaryCwd);
    return state.withMutationLock(async () => {
      const record = await state.getWorkspace(plan.source);
      if (
        !record ||
        resolve(record.session) !== resolve(plan.session) ||
        !(await samePath(record.cwd, plan.sourceCwd))
      ) {
        throw new WorkspaceError("The pending workspace merge is stale");
      }
      const lease = await state.readLease(record.session);
      if (!lease || lease.pid !== ownerPid || lease.hostname !== hostname() || lease.session !== record.session) {
        throw new WorkspaceError("The current Pi process does not own this workspace");
      }
      const baseWorktree = await git.findWorktree(plan.base);
      if (!baseWorktree || !(await samePath(baseWorktree.cwd, paths.primaryCwd))) {
        throw new WorkspaceError(`Base branch ${plan.base} must be checked out in the primary checkout`);
      }
      await this.assertMergeBaseAvailable(state, baseWorktree.cwd, record.session);
      const [sourceOid, baseOid, recoveryOid] = await Promise.all([
        git.localBranchOid(plan.source),
        git.localBranchOid(plan.base),
        git.refOid(plan.recoveryRef),
      ]);
      if (!sourceOid || !baseOid) throw new WorkspaceError("A merge branch no longer exists");
      if (recoveryOid !== plan.sourceOid) throw new WorkspaceError("The workspace merge recovery ref changed");
      if (baseOid !== plan.baseOid) throw new WorkspaceError(`Base branch ${plan.base} changed; run /ws merge again`);
      if ((await git.branch(record.cwd)) !== plan.source)
        throw new WorkspaceError("The source worktree changed branches");
      const workspacePm = join(dirname(record.cwd), "pm");
      await git.assertClean(record.cwd);
      if (await pathExists(workspacePm)) await git.assertClean(workspacePm);
      await git.assertClean(baseWorktree.cwd);

      let mergedOid: string;
      if (plan.mode === "ff") {
        if (!(await git.isAncestor(baseOid, sourceOid))) {
          throw new WorkspaceError(
            `Branch ${plan.source} must be rebased onto ${plan.base} before a fast-forward merge`,
          );
        }
        mergedOid = sourceOid;
      } else {
        mergedOid = await this.createSquashCommit(git, state, plan, sourceOid);
      }
      let finalRecoveryRef: string | undefined;
      if (sourceOid !== plan.sourceOid) {
        finalRecoveryRef = `${plan.recoveryRef}-final`;
        if (!(await git.updateRef(finalRecoveryRef, sourceOid, "0".repeat(sourceOid.length)))) {
          throw new WorkspaceError("Could not create the final workspace merge recovery ref");
        }
      }
      const cleanup: WorkspaceMergeCleanup = {
        phase: "prepared",
        source: plan.source,
        base: plan.base,
        baseOid: mergedOid,
        session: plan.session,
        sourceCwd: plan.sourceCwd,
        sourceOid,
        initialSourceOid: plan.sourceOid,
        primaryCwd: plan.primaryCwd,
        preMergeBaseOid: baseOid,
        recoveryRef: plan.recoveryRef,
        ...(finalRecoveryRef ? { finalRecoveryRef } : {}),
      };
      await state.putMergeCleanup(cleanup);
      try {
        await git.fastForward(baseWorktree.cwd, mergedOid);
      } catch (error) {
        await state.removeMergeCleanup(plan.source);
        throw error;
      }
      const merged = { ...cleanup, phase: "merged" as const };
      await state.putMergeCleanup(merged);
      return merged;
    });
  }

  async cleanupMergedWorkspace(
    cleanup: WorkspaceMergeCleanup,
    options: { ownerPid?: number; beforeRemove?: () => void } = {},
  ): Promise<WorkspaceMergeResult> {
    const ownerPid = options.ownerPid ?? process.pid;
    if (cleanup.phase !== "merged") throw new WorkspaceError("The base merge is not complete");
    const git = new GitRepository(cleanup.primaryCwd, this.git.runner);
    const paths = await git.paths();
    const state = new WorkspaceState(git, paths.commonDir, paths.primaryCwd);
    return state.withMutationLock(async () => {
      const record = await state.getWorkspace(cleanup.source);
      if (
        !record ||
        resolve(record.session) !== resolve(cleanup.session) ||
        !(await samePath(record.cwd, cleanup.sourceCwd))
      ) {
        throw new WorkspaceError("The merged workspace cleanup is stale");
      }
      const lease = await state.readLease(record.session);
      if (!lease || lease.pid !== ownerPid || lease.hostname !== hostname() || lease.session !== record.session) {
        throw new WorkspaceError("The current Pi process does not own this workspace");
      }
      const [sourceOid, baseOid] = await Promise.all([
        git.localBranchOid(cleanup.source),
        git.localBranchOid(cleanup.base),
      ]);
      if (sourceOid !== cleanup.sourceOid || baseOid !== cleanup.baseOid) {
        throw new WorkspaceError("A merge branch changed before workspace cleanup");
      }
      if ((await git.branch(record.cwd)) !== cleanup.source)
        throw new WorkspaceError("The source worktree changed branches");
      const workspace = dirname(record.cwd);
      const workspacePm = join(workspace, "pm");
      await git.assertClean(record.cwd);
      if (await pathExists(workspacePm)) await git.assertClean(workspacePm);
      options.beforeRemove?.();
      if (await samePath(process.cwd(), record.cwd)) {
        throw new WorkspaceError("Workspace cleanup requires Pi to leave the source checkout");
      }
      await git.detach(record.cwd, cleanup.sourceOid);
      if (!(await git.updateRef(`refs/heads/${cleanup.source}`, undefined, cleanup.sourceOid))) {
        try {
          await git.run(["checkout", cleanup.source], record.cwd);
        } catch {
          // The source recovery refs retain both known source tips.
        }
        throw new WorkspaceError(`Could not delete merged branch ${cleanup.source}`);
      }
      try {
        await git.removeWorktree(record.cwd);
      } catch (error) {
        if (
          await git.updateRef(`refs/heads/${cleanup.source}`, cleanup.sourceOid, "0".repeat(cleanup.sourceOid.length))
        ) {
          try {
            await git.run(["checkout", cleanup.source], record.cwd);
          } catch {
            // The detached worktree and recovery refs retain the source.
          }
        }
        throw error;
      }
      await state.releaseLease(record, ownerPid);
      await rm(workspace, { recursive: true, force: true });
      await state.removeWorkspace(cleanup.source);
      await git.removeBranchConfig(cleanup.source);
      await git.updateRef(cleanup.recoveryRef, undefined, cleanup.initialSourceOid);
      if (cleanup.finalRecoveryRef) await git.updateRef(cleanup.finalRecoveryRef, undefined, cleanup.sourceOid);
      return {
        source: cleanup.source,
        base: cleanup.base,
        baseOid: cleanup.baseOid,
        session: cleanup.session,
      };
    });
  }

  async finalizeMerge(
    plan: WorkspaceMergePlan,
    options: { ownerPid?: number; beforeRemove?: () => void } = {},
  ): Promise<WorkspaceMergeResult> {
    const cleanup = await this.mergeWorkspace(plan, options.ownerPid);
    return this.cleanupMergedWorkspace(cleanup, options);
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
    startup?: { state: WorkspaceState; metadata: WorkspaceMetadata },
  ): Promise<WorkspaceRecord | undefined> {
    if (!session) return undefined;
    // Session start just wrote this metadata. Check the lease again before we reuse it.
    const state = startup?.state ?? (await this.state());
    const currentMetadata = startup?.metadata ?? (await this.currentMetadata(session));
    const currentRecord: WorkspaceRecord = {
      version: 2,
      repository: currentMetadata.repository,
      branch: currentMetadata.branch,
      ...(await state.getWorkspaceLabels(currentMetadata.branch)),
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
    if (ownsExistingLease) return currentRecord;
    return state.withMutationLock(async () => {
      const metadata = await this.currentMetadata(session);
      const record: WorkspaceRecord = {
        version: 2,
        repository: metadata.repository,
        branch: metadata.branch,
        ...(await state.getWorkspaceLabels(metadata.branch)),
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

  async replaceCurrentSession(options: Pick<ActivationOptions, "switchSession" | "leasePid">): Promise<Activation> {
    const state = await this.state();
    return state.withMutationLock(async () => {
      const paths = await this.git.paths();
      const cwd = await canonicalPath(paths.currentCwd);
      const branch = await this.git.branch(cwd);
      const ownerPid = options.leasePid ?? process.pid;
      await this.assertCheckoutAvailable(state, cwd, ownerPid);
      const stored = await state.getWorkspace(branch);
      const existing =
        stored?.branch === branch && (await this.recordMatchesRepository(stored, state)) ? stored : undefined;
      const prs = existing && (await samePath(existing.cwd, cwd)) ? existing.prs?.filter(isPullRequest) : undefined;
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

  async repair(branch: string): Promise<WorkspaceRecord> {
    const state = await this.state();
    return state.withMutationLock(async () => {
      const existing = await state.getWorkspace(branch);
      const lease = existing ? await state.readLease(existing.session) : undefined;
      if (lease && (await state.processIsLive(lease))) {
        throw new WorkspaceError(`Workspace ${branch} is active in another Pi session`);
      }
      if (existing) await state.removeKnownStaleLease(existing.session);
      if (!existing || !(await this.recordMatchesRepository(existing, state))) {
        throw new WorkspaceError(`No workspace state exists for ${branch}`);
      }
      const paths = await this.git.paths();
      if (
        !(await pathExists(existing.cwd)) ||
        !(await this.git.localBranchOid(branch)) ||
        (!(await samePath(existing.cwd, paths.primaryCwd)) && (await this.git.branch(existing.cwd)) !== branch)
      ) {
        throw new WorkspaceError(`Workspace ${branch} has no usable checkout`);
      }
      await this.assertCheckoutAvailable(state, existing.cwd, process.pid);
      const prs = existing.prs?.filter(isPullRequest);
      const record: WorkspaceRecord = {
        version: 2,
        repository: state.commonDir,
        branch,
        cwd: await canonicalPath(existing.cwd),
        ...(await state.getWorkspaceLabels(branch)),
        session: await this.sessions.create(workspaceMetadata(state.commonDir, branch, existing.cwd, prs)),
        ...workspacePullRequestFields(prs),
        updatedAt: now(),
      };
      await state.putWorkspace(record);
      await state.putLast(record);
      return record;
    });
  }

  async activate(target: WorkspaceTarget | { type: "current" }, options: ActivationOptions): Promise<Activation> {
    const repository = await this.git.paths();
    const state = await this.state(repository);
    return state.withMutationLock(async () => {
      if (options.expectedSession && target.type !== "branch") {
        throw new WorkspaceError("Expected session requires an explicit local branch target");
      }
      const detail = target.type === "pr" ? await this.pullRequest(target) : undefined;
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
      if (options.preparedCandidate && (target.type !== "branch" || options.preparedCandidate.branch !== branch)) {
        throw new WorkspaceError("Prepared activation requires its explicit local branch target");
      }
      const pr = detail ? this.pullRequestIdentity(detail) : undefined;
      const preparedExisting = options.preparedCandidate
        ? await this.preparedWorkspaceForActivation(state, options.preparedCandidate, paths.currentCwd)
        : undefined;
      const binding = options.preparedCandidate ? undefined : await state.getWorkspaceSnapshot(branch, config);
      const stored = binding?.record;
      const existing = options.preparedCandidate
        ? preparedExisting
        : stored?.branch === branch && (await this.recordMatchesRepository(stored, state))
          ? stored
          : undefined;
      const expected = options.expectedSession
        ? await this.requireExpectedSession(branch, options.expectedSession, existing, binding)
        : undefined;
      if (pr && existing && !existing.prs?.some((linked) => isPullRequest(linked) && samePullRequest(linked, pr))) {
        throw new WorkspaceError(`Pull request #${pr.number} is not linked to workspace ${branch}`);
      }
      const trustedPullRequest = Boolean(pr && existing && (await this.recordIsValid(existing, state)));
      const ownerPid = options.leasePid ?? process.pid;
      const lease = existing ? await state.readLease(existing.session) : undefined;
      const ownLease = lease?.pid === ownerPid && lease.hostname === hostname() && lease.session === existing?.session;
      if (lease && (await state.processIsLive(lease)) && !ownLease) {
        throw new WorkspaceError(`Workspace ${branch} is active in another Pi session`);
      }
      const mutableCheckout = this.mutableCheckoutForActivation(paths, branch, options.parallel);
      // Pi can fork a missing-directory session to another path without its workspace lease.
      if (mutableCheckout && !(await pathExists(mutableCheckout))) {
        throw new WorkspaceError(
          `Registered workspace checkout is missing: ${mutableCheckout}. Restore the directory, or inspect git worktree list and remove stale registrations with git worktree prune. Then retry without --worktree to use the primary checkout.`,
        );
      }
      if (mutableCheckout) await this.assertCheckoutAvailable(state, mutableCheckout, ownerPid, config);
      const rollback: Rollback = {
        primary: paths.primaryCwd,
        previousPrimaryBranch: worktrees[0].branch ?? (await this.git.branch(paths.primaryCwd)),
      };
      let activation: { result: Activation; rollback: Rollback } | undefined;
      try {
        if (trustedPullRequest && detail && existing) {
          await this.resolvePullRequestDivergence(branch, detail, existing, options, rollback);
        }
        activation = await this.prepareActivationBranch(
          state,
          branch,
          pr,
          existing,
          options.parallel,
          detail,
          trustedPullRequest,
          rollback,
          { paths, config, binding },
          expected,
        );
        await state.acquireLeaseLocked(activation.result.record, ownerPid);
        const switched = await options.switchSession(activation.result.record.session);
        if (switched.cancelled) throw new WorkspaceError("Workspace switch was cancelled");
        return activation.result;
      } catch (error) {
        if (activation) await state.releaseLease(activation.result.record, ownerPid);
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
      const from =
        options.from === undefined
          ? await this.git.assertRef("refs/heads/main")
          : options.from === "current"
            ? await this.git.assertRef("HEAD")
            : await this.git.assertRef(options.from);
      const baseBranch =
        options.from === undefined
          ? "main"
          : options.from === "current"
            ? await this.git.branch(paths.currentCwd)
            : await this.git.localBranchForRef(options.from);
      await this.git.assertNewBranch(options.branch);
      const rollback: Rollback = {
        primary,
        previousPrimaryBranch: await this.git.branch(primary),
        createdBranch: options.branch,
      };
      const ownerPid = activation.leasePid ?? process.pid;
      if (!options.parallel) await this.assertCheckoutAvailable(state, primary, ownerPid);
      let cwd: string;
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
          ...labels,
        };
        rollback.record = record;
        rollback.createdSession = record.session;
        rollback.config = config.snapshot([
          state.sessionKey(options.branch),
          state.prKey(options.branch),
          state.nameKey(options.branch),
          state.descriptionKey(options.branch),
          state.baseKey(options.branch),
          state.baseOidKey(options.branch),
          state.lastKey,
        ]);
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

  private async resolvePullRequestDivergence(
    branch: string,
    detail: PullRequestDetails,
    existing: WorkspaceRecord,
    options: ActivationOptions,
    rollback: Rollback,
  ): Promise<void> {
    const localOid = await this.git.localBranchOid(branch);
    const remoteOid = detail.headOid;
    if (!localOid || !remoteOid) throw new WorkspaceError("Trusted pull request branch has no commit");
    if (localOid === remoteOid) return;
    if (!(await this.git.hasCommit(remoteOid))) {
      await this.git.fetchCommit(`https://github.com/${detail.headRepository}.git`, remoteOid);
    }
    const canFastForward = await this.git.isAncestor(localOid, remoteOid);
    if (!options.resolvePullRequestDivergence) {
      throw new WorkspaceError(
        `Pull request #${detail.number} differs from the local branch. Run /ws #${detail.number} in Pi to choose an update.`,
      );
    }
    const choice = await options.resolvePullRequestDivergence({
      branch,
      number: detail.number,
      url: detail.url,
      localOid,
      remoteOid,
      canFastForward,
    });
    if (choice === "cancel") throw new WorkspaceError("Pull request activation was cancelled");
    if (choice === "keep-local") return;
    if (choice === "fast-forward" && !canFastForward) {
      throw new WorkspaceError("The local pull request branch cannot fast-forward to the remote head");
    }
    if (choice !== "fast-forward" && choice !== "reset") {
      throw new WorkspaceError("Pull request update choice is invalid");
    }
    await this.git.assertClean(existing.cwd);
    if (choice === "reset") {
      const recovery = `refs/pi-workspace/recovery/${stableHash(branch, 32)}/${Date.now()}-${randomUUID()}`;
      if (!(await this.git.updateRef(recovery, localOid, "0".repeat(localOid.length)))) {
        throw new WorkspaceError("Could not create a pull request recovery ref");
      }
    }
    const checkedOut = (await this.git.branch(existing.cwd)) === branch;
    if (checkedOut) {
      if (choice === "fast-forward") await this.git.fastForward(existing.cwd, remoteOid);
      else await this.git.resetHard(existing.cwd, remoteOid);
      rollback.branchMutation = { branch, oldOid: localOid, newOid: remoteOid };
    } else {
      await this.git.updateBranch(branch, remoteOid, localOid);
      rollback.branchMutation = { branch, oldOid: localOid, newOid: remoteOid };
    }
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
        session,
        cwd: await canonicalPath(cwd),
        ...workspacePullRequestFields(metadata.prs),
        updatedAt: now(),
      };
      rollback.record = record;
      rollback.config = config.snapshot([state.sessionKey(branch), state.prKey(branch), state.lastKey]);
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
      session,
      cwd,
      ...workspacePullRequestFields(metadata.prs),
      updatedAt: now(),
    };
    rollback.record = record;
    rollback.config = await state.snapshot([state.sessionKey(branch), state.prKey(branch), state.lastKey]);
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
    if (await pathExists(workspace))
      throw new WorkspaceError("Managed workspace path already exists and is not reusable");
    const path = state.worktreePath(branch);
    if (detached) {
      if (!from) throw new WorkspaceError("Managed detached worktree requires a ref");
      await this.git.addDetachedWorktree(path, from);
    } else {
      await this.git.addWorktree(path, branch, from);
    }
    const cwd = await canonicalPath(path);
    rollback.createdWorktree = cwd;
    rollback.createdWorkspace = workspace;
    await this.git.initializeWorkspacePm(state.workspacePmPath(branch), externalPm);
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
