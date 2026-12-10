export type Placement = "primary" | "managed";

interface PullRequestIdentity {
  number: number;
  url: string;
  baseRepository: string;
}

export interface TrackedPullRequest extends PullRequestIdentity {
  referenceOnly?: never;
  headRepository: string;
  headRef: string;
  headOid?: string;
}

export interface PullRequestReference extends PullRequestIdentity {
  referenceOnly: true;
}

export type PullRequest = TrackedPullRequest | PullRequestReference;

export interface WorkspaceLabels {
  name?: string;
  description?: string;
}

export interface WorkspaceDescribeOptions extends WorkspaceLabels {
  branch?: string;
}

export interface WorkspaceRecord extends WorkspaceLabels {
  version: 2;
  repository: string;
  branch: string;
  baseBranch?: string;
  baseOid?: string;
  session: string;
  cwd: string;
  prs?: PullRequest[];
  prUrls?: string[];
  updatedAt: string;
}

export interface WorkspaceMetadata {
  repository: string;
  branch: string;
  cwd: string;
  prs?: PullRequest[];
}

export interface LeaseRecord {
  version: 1;
  repository: string;
  branch: string;
  session: string;
  pid: number;
  hostname: string;
  startedAt: string;
  updatedAt: string;
}

export type WorkspaceTarget = { type: "branch"; branch: string } | { type: "pr"; number: number; url?: string };

export interface PullRequestDetails extends TrackedPullRequest {
  branch: string;
}

export interface Worktree {
  cwd: string;
  branch?: string;
  detached: boolean;
}

export interface WorkspaceStatus {
  record: WorkspaceRecord;
  placement: Placement;
  recency: number | undefined;
  dirty: boolean;
  stale: boolean;
  active: boolean;
  activeLease?: LeaseRecord;
}

export interface Activation {
  record: WorkspaceRecord;
  createdSession: boolean;
  createdWorktree?: string;
  previousPrimaryBranch?: string;
}

export interface WorkspaceLaunchCandidate {
  branch: string;
  cwd: string;
  session?: string;
}

export interface PruneResult {
  pruned: string[];
  skipped: Array<{ branch: string; reason: string }>;
}

export type WorkspaceMergeMode = "ff" | "squash";

export interface WorkspaceMergeOptions {
  base: string;
  mode: WorkspaceMergeMode;
}

export interface WorkspaceMergePlan extends WorkspaceMergeOptions {
  operationId: string;
  source: string;
  sourceCwd: string;
  sourceOid: string;
  primaryCwd: string;
  session: string;
  baseOid: string;
  recoveryRef: string;
}

export interface WorkspaceMergeResult {
  source: string;
  base: string;
  baseOid: string;
  session: string;
}

export interface WorkspaceMergeCleanup extends WorkspaceMergeResult {
  phase: "prepared" | "merged";
  sourceCwd: string;
  sourceOid: string;
  initialSourceOid: string;
  primaryCwd: string;
  preMergeBaseOid: string;
  recoveryRef: string;
  finalRecoveryRef?: string;
}

export interface PullRequestDivergence {
  branch: string;
  number: number;
  url: string;
  localOid: string;
  remoteOid: string;
  canFastForward: boolean;
}

export type PullRequestDivergenceChoice = "keep-local" | "fast-forward" | "reset" | "cancel";

export interface NewWorkspaceOptions extends WorkspaceLabels {
  branch: string;
  from?: string;
  pm?: string;
  parallel: boolean;
}
