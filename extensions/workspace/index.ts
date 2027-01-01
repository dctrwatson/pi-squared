import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, Skill } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { registerWorkspacePmProvider, type WorkspacePmRoot } from "../shared/workspace-pm.ts";
import { registerArgumentCommand } from "../support/command-support.ts";
import {
  parseCommandWords,
  parseNewWorkspace,
  parseWorkspaceDescribe,
  parseWorkspaceTarget,
  WorkspaceService,
} from "./core.ts";
import { canonicalPath } from "./git.ts";
import { normalizeWorkspaceLabels, workspaceLabelText } from "./labels.ts";
import { registerLaunchPi } from "./launch-pi.ts";
import { protectPlainCheckout, workspacePmRoot } from "./pm.ts";
import { savedPullRequestLabels, savedPullRequestNumbers, savedPullRequestTarget } from "./pr-display.ts";
import { WorkspaceError } from "./process.ts";
import {
  PiSessionStore,
  sessionHasAutomaticWorkspaceName,
  WORKSPACE_SESSION_NAME_TYPE,
  WORKSPACE_SESSION_TYPE,
  workspaceMetadata,
} from "./sessions.ts";
import type { WorkspaceState } from "./state.ts";
import type {
  LeaseRecord,
  PullRequestDivergenceChoice,
  WorkspaceMetadata,
  WorkspaceRecord,
  WorkspaceStatus,
} from "./types.ts";

export const WORKSPACE_PM_SKILL_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "skills",
  "workspace-pm",
  "SKILL.md",
);

const WORKSPACE_PROMPT_GUIDANCE = `## Workspace coding guidance

- Work only in the agreed repositories, checkouts, and scope. A prepared workspace or tool access does not expand authority.
- Read repository guidance and inspect Git status before you edit.
- Preserve unrelated and concurrent changes. Do not overwrite, revert, or reformat them.
- Use targeted reads and searches. Read more context only when needed.
- Run validation that meets repository requirements and fits the change. Report verified results, checks not run, and limits.`;

export interface WorkspaceExtensionOptions {
  createService?: (cwd: string) => WorkspaceService;
  completionCwd?: () => string;
}

interface WorkspaceCompletionCandidates {
  branches: () => Promise<readonly string[]>;
  refs: () => Promise<readonly string[]>;
  pullRequests: () => Promise<readonly number[]>;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hasWorkspaceMetadata(entries: unknown): boolean {
  return (
    Array.isArray(entries) &&
    entries.some(
      (entry) =>
        entry &&
        typeof entry === "object" &&
        !Array.isArray(entry) &&
        (entry as { type?: unknown }).type === "custom" &&
        (entry as { customType?: unknown }).customType === WORKSPACE_SESSION_TYPE,
    )
  );
}

function recency(timestamp: number | undefined): string {
  if (!timestamp) return "no session";
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1_000));
  if (seconds < 60) return "now";
  if (seconds < 3_600) return `${Math.round(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.round(seconds / 3_600)}h`;
  return `${Math.round(seconds / 86_400)}d`;
}

function workspaceLabel(status: WorkspaceStatus): string {
  const parts = [status.record.branch];
  if (status.record.name) parts.push(`name: ${status.record.name}`);
  if (status.record.description) parts.push(`description: ${status.record.description}`);
  const pullRequests = savedPullRequestLabels(status.record);
  if (pullRequests.length > 0) parts.push(pullRequests.join(", "));
  parts.push(status.placement === "primary" ? "primary" : "worktree");
  parts.push(recency(status.recency));
  if (status.dirty) parts.push("dirty");
  if (status.stale) parts.push("stale");
  return parts.join(" • ");
}

function activeWorkspaceText(statuses: WorkspaceStatus[]): string {
  return statuses
    .map((status) => `${status.record.branch} (PID ${status.activeLease?.pid ?? "unknown"}, ${status.record.cwd})`)
    .join("; ");
}

const WORKSPACE_HELP_TEXT = `Usage: /workspace or /ws [target] [--worktree]
       /workspace or /ws new
       /workspace or /ws new <branch> [--from <ref|current>] [--no-worktree] [--name <text>] [--description <text>]
       /workspace or /ws describe [branch] --name <text> [--description <text>]
       /workspace or /ws describe [branch] --description <text> [--name <text>]
       /workspace or /ws adopt

No argument: Open the workspace picker.
target: Local branch, pull request number, or GitHub pull request URL.
branch:<name>: Force a local branch target.
new: Start a fresh session for the current branch; with a branch, create a managed worktree.
--from: Select the new branch base; current uses the current commit.
--name, --description: Set workspace labels when creating or describing a workspace.
describe: Set or clear labels for an existing workspace on a local branch; omit branch to use the current workspace. It does not switch workspaces. Use an empty quoted value to clear a label.
--worktree: Use a managed worktree.
--no-worktree: With new <branch>, use the primary checkout instead.
adopt: Bind this conversation to its linked worktree and create PM storage.
After the PR merges, close Pi and run piw prune --dry-run in the primary checkout.
--help, -h: Show this help.`;
const WORKSPACE_TOP_LEVEL_COMPLETIONS: readonly AutocompleteItem[] = [
  { value: "new", label: "new", description: "Create a workspace" },
  { value: "adopt", label: "adopt", description: "Bind this conversation to its linked worktree" },
  { value: "describe", label: "describe", description: "Set workspace labels" },
  { value: "--worktree", label: "--worktree", description: "Use a managed worktree" },
];
const WORKSPACE_LABEL_OPTION_COMPLETIONS: readonly AutocompleteItem[] = [
  { value: "--name", label: "--name", description: "Set the workspace name" },
  { value: "--description", label: "--description", description: "Set the workspace description" },
];
const WORKSPACE_NEW_OPTION_COMPLETIONS: readonly AutocompleteItem[] = [
  { value: "--from", label: "--from", description: "Select the base ref" },
  { value: "--worktree", label: "--worktree", description: "Use a managed worktree (default)" },
  { value: "--no-worktree", label: "--no-worktree", description: "Use the primary checkout" },
  ...WORKSPACE_LABEL_OPTION_COMPLETIONS,
];
const WORKSPACE_WORKTREE_COMPLETION: readonly AutocompleteItem[] = [
  { value: "--worktree", label: "--worktree", description: "Use a managed worktree" },
];
export const CREATE_WORKSPACE_TOOL = "create_workspace";
export const WORKSPACE_LINK_PR_TOOL = "workspace_link_pr";

function completionWord(value: string): string {
  if (value && !/[\s"'\\]/.test(value)) return value;
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function completionValue(words: readonly string[], value: string): string {
  return [...words, value].map(completionWord).join(" ");
}

function prefixedCompletions(
  words: readonly string[],
  prefix: string,
  candidates: readonly AutocompleteItem[],
): AutocompleteItem[] {
  return candidates
    .filter((candidate) => candidate.value.startsWith(prefix))
    .map((candidate) => ({ ...candidate, value: completionValue(words, candidate.value) }));
}

function requiresBranchTargetPrefix(branch: string): boolean {
  return (
    branch === "new" ||
    branch === "adopt" ||
    branch === "describe" ||
    branch === "merge" ||
    branch === "prune" ||
    /^#?\d+$/.test(branch) ||
    branch.startsWith("branch:")
  );
}

function branchTargetValue(branch: string): string {
  return requiresBranchTargetPrefix(branch) ? `branch:${branch}` : branch;
}

function branchCompletionValue(branch: string, prefix: string): string {
  if (prefix.startsWith("branch:") && !requiresBranchTargetPrefix(branch)) return `branch:${branch}`;
  return branchTargetValue(branch);
}

async function workspaceTargetCompletions(
  words: readonly string[],
  prefix: string,
  candidates: WorkspaceCompletionCandidates,
  includePullRequests = true,
): Promise<AutocompleteItem[]> {
  if (prefix.startsWith("-")) return [];
  const [localBranches, knownPullRequests] = await Promise.all([
    candidates.branches(),
    includePullRequests && /^#?\d*$/.test(prefix) ? candidates.pullRequests() : [],
  ]);
  const branches = localBranches.flatMap((branch) => {
    const value = branchCompletionValue(branch, prefix);
    if (!branch.startsWith(prefix) && !value.startsWith(prefix)) return [];
    return [
      {
        value: completionValue(words, value),
        label: branch,
        description: "Local branch",
      },
    ];
  });
  const pullRequests = knownPullRequests
    .filter((number) => {
      const value = String(number);
      return value.startsWith(prefix) || `#${value}`.startsWith(prefix);
    })
    .map((number) => ({
      value: completionValue(words, `#${number}`),
      label: `#${number}`,
      description: "Known pull request",
    }));
  return [...branches, ...pullRequests];
}

async function isKnownWorkspaceTarget(value: string, candidates: WorkspaceCompletionCandidates): Promise<boolean> {
  let target: ReturnType<typeof parseWorkspaceTarget>;
  try {
    target = parseWorkspaceTarget(value);
  } catch {
    return false;
  }
  if (!target || value.startsWith("-")) return false;
  if (target.type === "branch") {
    return (
      (value.startsWith("branch:") || !requiresBranchTargetPrefix(target.branch)) &&
      (await candidates.branches()).includes(target.branch)
    );
  }
  return (await candidates.pullRequests()).includes(target.number);
}

function completionTokens(argumentPrefix: string): { words: string[]; prefix: string } | undefined {
  try {
    const words = parseCommandWords(argumentPrefix);
    if (/\s$/.test(argumentPrefix)) return { words, prefix: "" };
    return { words: words.slice(0, -1), prefix: words.at(-1) ?? "" };
  } catch {
    return undefined;
  }
}

function newCompletionState(words: readonly string[]):
  | {
      awaitingValue: "from" | "name" | "description" | undefined;
      hasFrom: boolean;
      hasPlacement: boolean;
      hasName: boolean;
      hasDescription: boolean;
    }
  | undefined {
  let awaitingValue: "from" | "name" | "description" | undefined;
  let hasFrom = false;
  let hasPlacement = false;
  let hasName = false;
  let hasDescription = false;
  let hasBranch = false;
  for (const word of words) {
    if (awaitingValue) {
      if (awaitingValue === "from") hasFrom = true;
      else if (awaitingValue === "name") hasName = true;
      else hasDescription = true;
      awaitingValue = undefined;
      continue;
    }
    if (word === "--from") {
      if (hasFrom) return undefined;
      awaitingValue = "from";
      continue;
    }
    if (word === "--name") {
      if (hasName) return undefined;
      awaitingValue = "name";
      continue;
    }
    if (word === "--description") {
      if (hasDescription) return undefined;
      awaitingValue = "description";
      continue;
    }
    if (word === "--worktree" || word === "--no-worktree") {
      if (hasPlacement) return undefined;
      hasPlacement = true;
      continue;
    }
    if (word.startsWith("--") || hasBranch) return undefined;
    hasBranch = true;
  }
  return { awaitingValue, hasFrom, hasPlacement, hasName, hasDescription };
}

async function newWorkspaceCompletions(
  words: readonly string[],
  prefix: string,
  candidates: WorkspaceCompletionCandidates,
): Promise<AutocompleteItem[]> {
  const state = newCompletionState(words.slice(1));
  if (!state) return [];
  if (state.awaitingValue === "from") {
    const refs: AutocompleteItem[] = [
      { value: "current", label: "current", description: "Current checkout" },
      ...(await candidates.refs())
        .filter((ref) => ref !== "current")
        .map((ref) => ({ value: ref, label: ref, description: "Local Git ref" })),
    ];
    return prefixedCompletions(words, prefix, refs);
  }
  if (state.awaitingValue) return [];
  if (prefix && !prefix.startsWith("--")) return [];

  const options = WORKSPACE_NEW_OPTION_COMPLETIONS.filter(
    (option) =>
      (option.value !== "--from" || !state.hasFrom) &&
      ((option.value !== "--worktree" && option.value !== "--no-worktree") || !state.hasPlacement) &&
      (option.value !== "--name" || !state.hasName) &&
      (option.value !== "--description" || !state.hasDescription),
  );
  return prefixedCompletions(words, prefix, options);
}

async function describeWorkspaceCompletions(
  words: readonly string[],
  prefix: string,
  candidates: WorkspaceCompletionCandidates,
): Promise<AutocompleteItem[]> {
  let awaitingLabel = false;
  let hasBranch = false;
  let hasName = false;
  let hasDescription = false;
  for (const word of words.slice(1)) {
    if (awaitingLabel) {
      awaitingLabel = false;
      continue;
    }
    if (word === "--name") {
      if (hasName) return [];
      hasName = true;
      awaitingLabel = true;
      continue;
    }
    if (word === "--description") {
      if (hasDescription) return [];
      hasDescription = true;
      awaitingLabel = true;
      continue;
    }
    if (word.startsWith("--") || hasBranch || hasName || hasDescription) return [];
    hasBranch = true;
  }
  if (awaitingLabel) return [];

  const branchOptions =
    !hasBranch && !hasName && !hasDescription && !prefix.startsWith("--")
      ? await workspaceTargetCompletions(words, prefix, candidates, false)
      : [];
  const labelOptions =
    !prefix || prefix.startsWith("--")
      ? prefixedCompletions(
          words,
          prefix,
          WORKSPACE_LABEL_OPTION_COMPLETIONS.filter(
            (option) =>
              (option.value !== "--name" || !hasName) && (option.value !== "--description" || !hasDescription),
          ),
        )
      : [];
  return [...branchOptions, ...labelOptions];
}

async function getWorkspaceArgumentCompletions(
  argumentPrefix: string,
  candidates: WorkspaceCompletionCandidates,
): Promise<AutocompleteItem[] | null> {
  const tokens = completionTokens(argumentPrefix);
  if (!tokens) return null;
  const { words, prefix } = tokens;
  let completions: AutocompleteItem[];
  if (words.length === 0) {
    completions = [
      ...prefixedCompletions(words, prefix, WORKSPACE_TOP_LEVEL_COMPLETIONS),
      ...(await workspaceTargetCompletions(words, prefix, candidates)),
    ];
  } else if (words[0] === "new") {
    completions = await newWorkspaceCompletions(words, prefix, candidates);
  } else if (words[0] === "describe") {
    completions = await describeWorkspaceCompletions(words, prefix, candidates);
  } else if (words.length === 1 && words[0] === "--worktree") {
    completions = await workspaceTargetCompletions(words, prefix, candidates);
  } else if (
    words.length === 1 &&
    (!prefix || "--worktree".startsWith(prefix)) &&
    (await isKnownWorkspaceTarget(words[0]!, candidates))
  ) {
    completions = prefixedCompletions(words, prefix, WORKSPACE_WORKTREE_COMPLETION);
  } else {
    completions = [];
  }
  return completions.length > 0 ? completions : null;
}

function cacheCompletionList<T>(load: () => Promise<readonly T[]>): () => Promise<readonly T[]> {
  let cached: Promise<readonly T[]> | undefined;
  let expires = 0;
  return () => {
    // Share reads across keystrokes, but pick up changes from Git and other Pi sessions.
    if (!cached || Date.now() >= expires) {
      expires = Date.now() + 2_000;
      cached = Promise.resolve()
        .then(load)
        .catch(() => []);
    }
    return cached;
  };
}

function isTui(ctx: ExtensionCommandContext): boolean {
  if (ctx.mode === "tui") return true;
  if (ctx.hasUI) ctx.ui.notify("/ws requires TUI mode", "error");
  return false;
}

async function choosePullRequestDivergence(
  ctx: ExtensionCommandContext,
  branch: string,
  canFastForward: boolean,
): Promise<PullRequestDivergenceChoice> {
  const keep = "Keep local";
  const fastForward = "Fast-forward";
  const reset = "Reset to PR head";
  const cancel = "Cancel";
  const selected = await ctx.ui.select("Pull request changed", [
    keep,
    ...(canFastForward ? [fastForward] : []),
    reset,
    cancel,
  ]);
  if (selected === keep) return "keep-local";
  if (selected === fastForward) return "fast-forward";
  if (selected !== reset) return "cancel";
  const confirmed = await ctx.ui.confirm(
    "Reset pull request branch",
    `Reset ${branch} to the PR head? A recovery ref will be created.`,
  );
  return confirmed ? "reset" : "cancel";
}

async function waitForWorkspaceIdle(ctx: ExtensionCommandContext) {
  const session = ctx.sessionManager.getSessionFile();
  const validate = () => {
    if (ctx.sessionManager.getSessionFile() !== session) throw new WorkspaceError("The active Pi session changed");
    if (!ctx.isIdle()) throw new WorkspaceError("Pi is no longer idle. Retry the workspace command after the turn.");
  };
  await ctx.waitForIdle();
  validate();
  return { validate, session };
}

function workspaceSessionSwitcher(ctx: ExtensionCommandContext, validate: () => void) {
  return (session: string) => {
    validate();
    return ctx.switchSession(session, {
      withSession: async (replacement) => {
        replacement.ui.notify("Workspace ready", "info");
      },
    });
  };
}

async function switchWorkspace(
  service: WorkspaceService,
  ctx: ExtensionCommandContext,
  target: NonNullable<ReturnType<typeof parseWorkspaceTarget>>,
  parallel: boolean,
  idle: Awaited<ReturnType<typeof waitForWorkspaceIdle>>,
  onCurrentRename?: (record: WorkspaceRecord) => void,
): Promise<void> {
  idle.validate();
  await service.activate(target, {
    parallel,
    currentSession: idle.session,
    onCurrentRename,
    validateIdle: idle.validate,
    resolvePullRequestDivergence: async (divergence) => {
      idle.validate();
      const choice = await choosePullRequestDivergence(ctx, divergence.branch, divergence.canFastForward);
      idle.validate();
      return choice;
    },
    switchSession: workspaceSessionSwitcher(ctx, idle.validate),
  });
}

async function createWorkspace(
  service: WorkspaceService,
  ctx: ExtensionCommandContext,
  options: ReturnType<typeof parseNewWorkspace>,
): Promise<void> {
  const { validate } = await waitForWorkspaceIdle(ctx);
  validate();
  await service.create(options, {
    parallel: options.parallel,
    validateIdle: validate,
    switchSession: workspaceSessionSwitcher(ctx, validate),
  });
}

export function staleWorkspaceTarget(status: WorkspaceStatus): NonNullable<ReturnType<typeof parseWorkspaceTarget>> {
  for (const pr of status.record.prs ?? []) {
    if (pr.referenceOnly) continue;
    const target = savedPullRequestTarget(pr.url);
    if (target?.number === pr.number) return target;
  }
  return { type: "branch", branch: status.record.branch };
}

export async function picker(service: WorkspaceService, ctx: ExtensionCommandContext): Promise<void> {
  const statuses = await service.list({ forPicker: true });
  const active = statuses.filter((status) => status.active);
  const selectable = statuses.filter((status) => !status.active && !status.leaseError);
  for (const status of statuses) {
    if (status.leaseError) ctx.ui.notify(`${status.record.branch}: ${status.leaseError}`, "warning");
  }
  if (active.length > 0) ctx.ui.notify(`Active workspaces: ${activeWorkspaceText(active)}`, "info");
  const newAction = "New workspace…";
  const promoteAction = "Promote current workspace…";
  const labeledStatuses = selectable.map((status) => ({ status, label: workspaceLabel(status) }));
  const labels = [...labeledStatuses.map(({ label }) => label), newAction, promoteAction];
  const selected = await ctx.ui.select("Workspaces", labels);
  if (!selected) return;
  if (selected === newAction) {
    const branch = await ctx.ui.input("New workspace branch", "feature/name");
    if (!branch?.trim()) return;
    await createWorkspace(service, ctx, parseNewWorkspace([branch.trim()]));
    return;
  }
  if (selected === promoteAction) {
    const idle = await waitForWorkspaceIdle(ctx);
    const branch = await service.git.branch(ctx.cwd);
    await switchWorkspace(service, ctx, { type: "branch", branch }, true, idle);
    return;
  }
  const status = labeledStatuses.find((candidate) => candidate.label === selected)?.status;
  if (!status) return;
  if (status.sessionProblem) {
    const { branch, session } = status.record;
    const message =
      status.sessionProblem === "truncated"
        ? `Copy the complete entries for ${branch} to a new session? The last line is damaged. Keep the original at ${session}.`
        : `Cannot read ${session}. If it is missing, start a new session for ${branch}? Saved PRs become references until you link them again.`;
    if (!(await ctx.ui.confirm("Repair workspace", message))) return;
  } else if (status.stale) {
    const pullRequests = savedPullRequestNumbers(status.record);
    if (pullRequests.length > 0) {
      const numbers = pullRequests.map((number) => `#${number}`);
      const commands = numbers.map((number) => `/ws ${number}`);
      ctx.ui.notify(`Workspace ${numbers.join(", ")} is stale. Run ${commands.join(" or ")} to repair it.`, "info");
      return;
    }
    const unknownUrls = (status.record.prUrls ?? []).flatMap((url) => {
      const target = savedPullRequestTarget(url);
      if (!target?.url || status.record.prs?.some((pr) => pr.url.toLowerCase() === target.url)) return [];
      return [target.url];
    });
    if (unknownUrls.length > 0) {
      const commands = unknownUrls.map((url) => `/ws ${url}`);
      ctx.ui.notify(
        `Workspace ${status.record.branch} is stale. For a tracked PR, run ${commands.join(" or ")} to repair it.`,
        "info",
      );
      return;
    }
    const repair = await ctx.ui.confirm(
      "Repair workspace",
      `Verify and copy the saved conversation for ${status.record.branch}? Keep the original at ${status.record.session}.`,
    );
    if (!repair) return;
  }
  const idle = await waitForWorkspaceIdle(ctx);
  idle.validate();
  if (status.stale) await service.repair(status.record.branch, status);
  await switchWorkspace(service, ctx, { type: "branch", branch: status.record.branch }, false, idle);
}

export async function handleWorkspace(
  args: string,
  ctx: ExtensionCommandContext,
  service = new WorkspaceService(ctx.cwd),
  adopt?: () => Promise<void>,
  onRename?: (record: WorkspaceRecord, change: "label" | "branch") => void,
): Promise<void> {
  if (!isTui(ctx)) return;
  try {
    const words = parseCommandWords(args);
    if (words.length === 0) {
      await picker(service, ctx);
      return;
    }
    if (words[0] === "describe") {
      const options = parseWorkspaceDescribe(words.slice(1));
      const record = await service.describe(options);
      if (options.name !== undefined) onRename?.(record, "label");
      ctx.ui.notify(`Workspace labels updated for ${record.branch}.`, "info");
      return;
    }
    if (words[0] === "adopt") {
      if (words.length !== 1 || !adopt) throw new WorkspaceError("Use /ws adopt in a linked worktree");
      await adopt();
      return;
    }
    if (words[0] === "merge" || words[0] === "prune") {
      throw new WorkspaceError("Merge the PR on GitHub. Close Pi, then run piw prune from the primary checkout.");
    }
    if (words[0] === "new") {
      const withoutCommand = words.slice(1);
      if (withoutCommand.length === 0) {
        const { validate } = await waitForWorkspaceIdle(ctx);
        validate();
        await service.replaceCurrentSession({
          validateIdle: validate,
          switchSession: workspaceSessionSwitcher(ctx, validate),
        });
        return;
      }
      await createWorkspace(service, ctx, parseNewWorkspace(withoutCommand));
      return;
    }
    let parallel = false;
    const targets: string[] = [];
    for (const word of words) {
      if (word === "--worktree") parallel = true;
      else if (word.startsWith("--")) throw new WorkspaceError(`Unknown workspace option: ${word}`);
      else targets.push(word);
    }
    if (targets.length > 1) throw new WorkspaceError("/ws accepts one workspace target");
    if (targets.length === 0) {
      if (!parallel) {
        await picker(service, ctx);
        return;
      }
      const idle = await waitForWorkspaceIdle(ctx);
      const branch = await service.git.branch(ctx.cwd);
      await switchWorkspace(service, ctx, { type: "branch", branch }, true, idle);
      return;
    }
    const target = parseWorkspaceTarget(targets[0] ?? "");
    if (!target) throw new WorkspaceError("A workspace target is required");
    await switchWorkspace(
      service,
      ctx,
      target,
      parallel,
      await waitForWorkspaceIdle(ctx),
      onRename && ((record) => onRename(record, "branch")),
    );
  } catch (error) {
    ctx.ui.notify(errorText(error), "error");
  }
}

export default function workspaceExtension(pi: ExtensionAPI, options: WorkspaceExtensionOptions = {}): void {
  registerLaunchPi(pi);
  const createService = (cwd: string, ctx?: ExtensionContext) =>
    options.createService?.(cwd) ??
    new WorkspaceService(cwd, {
      sessions: ctx?.sessionManager ? PiSessionStore.forSession(ctx.sessionManager) : undefined,
    });
  let workspaceCwd: string | undefined;
  let completionCache: { cwd: string; candidates: WorkspaceCompletionCandidates } | undefined;
  let owned: { branch: string; cwd: string; session: string } | undefined;
  let heldLease: { state: WorkspaceState; lease: LeaseRecord } | undefined;
  let adoptedSkill: Skill | undefined;
  let initialTitle: (() => void) | undefined;
  let releasePlainCheckout: (() => Promise<void>) | undefined;
  let pmRoot: WorkspacePmRoot | undefined;
  registerWorkspacePmProvider(pi.events, (session) => (owned?.session === session ? pmRoot : undefined));

  function setWorkspaceTitle(ctx: ExtensionContext, record: WorkspaceRecord): void {
    initialTitle = undefined;
    const title = workspaceLabelText(record.name) ?? workspaceLabelText(record.branch);
    if (title && ctx.hasUI) ctx.ui.setTitle(title);
  }

  const registerPrLinkTool = (active: boolean): void => {
    if (typeof pi.registerTool !== "function") return;
    pi.registerTool({
      name: WORKSPACE_LINK_PR_TOOL,
      label: "Link workspace PR",
      description: "Link a GitHub PR to the active workspace without changing its branch or session",
      exposure: active ? "direct" : "hidden",
      parameters: Type.Object({
        pr: Type.String({ minLength: 1, description: "GitHub PR URL, or a PR number in the workspace repository" }),
      }),
      executionMode: "sequential",
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const binding = owned;
        const session = ctx.sessionManager.getSessionFile();
        if (!binding || !session || resolve(session) !== resolve(binding.session)) {
          throw new WorkspaceError("No active workspace belongs to this Pi session");
        }
        const target = parseWorkspaceTarget(params.pr);
        if (target?.type !== "pr") throw new WorkspaceError("A GitHub pull request URL or number is required");
        const { branch, pr } = await createService(binding.cwd).linkPullRequest(target, binding, (metadata) => {
          if (owned !== binding || ctx.sessionManager.getSessionFile() !== session) {
            throw new WorkspaceError("The active workspace session changed before its pull request was linked");
          }
          pi.appendEntry(WORKSPACE_SESSION_TYPE, metadata);
        });
        completionCache = undefined;
        const label = pr.referenceOnly ? `${pr.baseRepository}#${pr.number}` : `#${pr.number}`;
        const kind = pr.referenceOnly ? " as a reference" : "";
        return {
          content: [{ type: "text", text: `Linked [${label}](${pr.url}) to workspace ${branch}${kind}.` }],
          details: { branch, number: pr.number, url: pr.url, ...(pr.referenceOnly ? { referenceOnly: true } : {}) },
        };
      },
    });
  };
  registerPrLinkTool(false);

  if (typeof pi.registerTool === "function") {
    pi.registerTool({
      name: CREATE_WORKSPACE_TOOL,
      label: "Create workspace",
      description:
        "Create an inactive managed Pi workspace with a Git worktree, bound Pi session, and PM repository. Use only when a workspace is explicitly requested. For a plain Git worktree, use git worktree.",
      parameters: Type.Object({
        branch: Type.String({ minLength: 1, description: "New local Git branch name" }),
        cwd: Type.Optional(
          Type.String({ minLength: 1, description: "Repository directory; default is the current directory" }),
        ),
        from: Type.Optional(Type.String({ minLength: 1, description: "Base ref; default is local main" })),
        name: Type.Optional(Type.String({ minLength: 1, description: "Optional workspace name" })),
        description: Type.Optional(Type.String({ minLength: 1, description: "Optional workspace purpose" })),
        pm: Type.Optional(Type.String({ minLength: 1, description: "Existing PM Git worktree to link as ../pm" })),
      }),
      executionMode: "sequential",
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const branch = params.branch.trim();
        const cwd = params.cwd?.trim();
        const from = params.from?.trim();
        const labels = normalizeWorkspaceLabels(params);
        const name = labels.name;
        const description = labels.description;
        const pm = params.pm?.trim();
        if (!branch) throw new WorkspaceError("A branch name is required");
        if (params.cwd && !cwd) throw new WorkspaceError("A repository path is required");
        if (params.from && !from) throw new WorkspaceError("A base ref is required");
        if (params.name !== undefined && !name) throw new WorkspaceError("A workspace name is required");
        if (params.description !== undefined && !description)
          throw new WorkspaceError("A workspace description is required");
        if (params.pm && !pm) throw new WorkspaceError("A PM path is required");
        const repositoryCwd = cwd ? resolve(ctx.cwd, cwd) : ctx.cwd;
        const service = createService(repositoryCwd, ctx);
        const activation = await service.create(
          {
            branch,
            ...(from ? { from } : {}),
            ...(name ? { name } : {}),
            ...(description ? { description } : {}),
            ...(pm ? { pm: resolve(repositoryCwd, pm) } : {}),
            parallel: true,
          },
          {
            parallel: true,
            switchSession: async () => ({ cancelled: false }),
          },
        );
        completionCache = undefined;
        await (await service.state()).releaseLease(activation.record);
        const workspacePm = join(dirname(activation.record.cwd), "pm");
        return {
          content: [
            {
              type: "text",
              text: `Created workspace ${branch} at ${activation.record.cwd}. Use launch_pi with this directory to start its Pi session.`,
            },
          ],
          details: {
            branch,
            cwd: activation.record.cwd,
            ...(activation.record.name ? { name: activation.record.name } : {}),
            ...(activation.record.description ? { description: activation.record.description } : {}),
            pm: workspacePm,
            session: activation.record.session,
          },
        };
      },
    });
  }

  const completionCandidates = (): WorkspaceCompletionCandidates => {
    const cwd = options.completionCwd?.() ?? workspaceCwd ?? process.cwd();
    if (completionCache?.cwd === cwd) return completionCache.candidates;
    let service: WorkspaceService | undefined;
    const getService = () => {
      service ??= createService(cwd);
      return service;
    };
    const candidates: WorkspaceCompletionCandidates = {
      branches: cacheCompletionList(() => getService().git.localBranches()),
      refs: cacheCompletionList(() => getService().git.localRefs()),
      pullRequests: cacheCompletionList(async () => {
        const state = await getService().state();
        const config = await state.readWorkspaceConfig();
        const numbers = new Set<number>();
        // Config identifies candidates. A saved PR counts only if the session records it as tracked.
        for (const branch of new Set(config.sessionBranches)) {
          if (!config.getAll(state.prKey(branch)).some(savedPullRequestTarget)) continue;
          const snapshot = await state.getWorkspaceSnapshot(branch, config);
          if (snapshot) for (const number of savedPullRequestNumbers(snapshot.record)) numbers.add(number);
        }
        return [...numbers].sort((left, right) => left - right);
      }),
    };
    completionCache = { cwd, candidates };
    return candidates;
  };
  const getArgumentCompletions = (argumentPrefix: string): Promise<AutocompleteItem[] | null> =>
    getWorkspaceArgumentCompletions(argumentPrefix, {
      branches: () => completionCandidates().branches(),
      refs: () => completionCandidates().refs(),
      pullRequests: () => completionCandidates().pullRequests(),
    });
  const handleCommand = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
    const service = createService(ctx.cwd, ctx);
    const adopt = async () => {
      const manager = ctx.sessionManager;
      const session = manager.getSessionFile();
      if (!session) throw new WorkspaceError("Adoption requires a saved Pi session");
      const idle = await waitForWorkspaceIdle(ctx);
      // Pi discovers extension skills at session start. Add this skill to the next prompt without reloading extensions.
      const { getAgentDir, loadSkills } = await import("@earendil-works/pi-coding-agent");
      const { skills } = loadSkills({
        cwd: ctx.cwd,
        agentDir: getAgentDir(),
        skillPaths: [WORKSPACE_PM_SKILL_PATH],
        includeDefaults: false,
      });
      idle.validate();
      const { record, pm } = await service.adopt(session, manager.getSessionId(), (metadata) => {
        idle.validate();
        pi.appendEntry(WORKSPACE_SESSION_TYPE, metadata);
      });
      owned = { branch: record.branch, cwd: record.cwd, session: record.session };
      // The lease now protects this checkout, including across a reload.
      await releasePlainCheckout?.();
      releasePlainCheckout = undefined;
      pmRoot = pm;
      adoptedSkill = skills[0];
      registerPrLinkTool(true);
      if (!manager.getSessionName()) {
        pi.setSessionName(record.branch);
        pi.appendEntry(WORKSPACE_SESSION_NAME_TYPE, { branch: record.branch });
      }
      setWorkspaceTitle(ctx, record);
      ctx.ui.notify(`Workspace ${record.branch} is active. PM repository: ${pm.root}`, "info");
    };
    try {
      await handleWorkspace(args, ctx, service, adopt, (record, change) => {
        if (owned?.session !== record.session) return;
        if (change === "branch") {
          pi.appendEntry(
            WORKSPACE_SESSION_TYPE,
            workspaceMetadata(record.repository, record.branch, record.cwd, record.prs),
          );
          owned = { branch: record.branch, cwd: record.cwd, session: record.session };
        }
        setWorkspaceTitle(ctx, record);
      });
    } finally {
      completionCache = undefined;
    }
  };

  registerArgumentCommand(pi, "workspace", {
    description: "Open or switch a branch workspace",
    helpText: WORKSPACE_HELP_TEXT,
    getArgumentCompletions,
    handler: handleCommand,
  });
  registerArgumentCommand(pi, "ws", {
    description: "Open or switch a branch workspace",
    helpText: WORKSPACE_HELP_TEXT,
    getArgumentCompletions,
    handler: handleCommand,
  });
  pi.on("resources_discover", () => {
    // Pi writes its default title after it binds extensions and loads their resources.
    if (initialTitle) setImmediate(() => initialTitle?.());
    return { skillPaths: pmRoot ? [WORKSPACE_PM_SKILL_PATH] : [] };
  });
  pi.on("before_agent_start", (event) => {
    if (!owned) return;
    if (adoptedSkill && !event.systemPromptOptions.skills.some((skill) => skill.name === adoptedSkill?.name)) {
      event.systemPromptOptions.skills.push(adoptedSkill);
    }
    let pmGuidance = "";
    if (pmRoot) {
      pmGuidance = `\n\nActive workspace PM: ${JSON.stringify(pmRoot.root)}. Load \`workspace-pm\` to save or recover working context.`;
    }
    event.systemPromptOptions.sections.workspace = `${WORKSPACE_PROMPT_GUIDANCE}${pmGuidance}`;
  });
  pi.on("session_start", async (event, ctx) => {
    owned = undefined;
    heldLease = undefined;
    initialTitle = undefined;
    registerPrLinkTool(false);
    workspaceCwd = ctx.cwd;
    completionCache = undefined;
    adoptedSkill = undefined;
    pmRoot = undefined;
    let needsProtection = false;
    try {
      const service = createService(ctx.cwd);
      const session = ctx.sessionManager.getSessionFile();
      const worktree = await service.git.tryRun(["rev-parse", "--is-inside-work-tree"]);
      if (!worktree.ok || worktree.stdout.trim() !== "true") return;
      const state = await service.state();
      // An invalid lease for this exact file is not permission to open it as an unprotected session.
      needsProtection = Boolean(session);
      const lease = session ? await state.readLease(session) : undefined;
      if (!session || !lease || lease.pid !== process.pid || lease.hostname !== hostname()) {
        needsProtection = state.currentCwd !== state.primaryCwd;
        releasePlainCheckout = await protectPlainCheckout(state, ctx.sessionManager.getSessionId?.() ?? session);
        needsProtection = false;
        if (hasWorkspaceMetadata(ctx.sessionManager.getEntries?.())) {
          ctx.ui.notify(
            "Workspace activation skipped: this Pi process does not own the workspace lease. Run piw --current to activate workspace features.",
            "warning",
          );
        }
        return;
      }
      heldLease = { state, lease };

      let metadata: WorkspaceMetadata | undefined;
      try {
        metadata = await service.currentMetadata(session);
      } catch (error) {
        if (event.reason !== "reload") throw error;
        const result = await service.git.tryRun(["symbolic-ref", "--quiet", "HEAD"]);
        if (result.ok || result.stderr) throw error;
      }
      let record: WorkspaceRecord | undefined;
      if (metadata) {
        if (metadata.repository !== lease.repository) {
          throw new WorkspaceError("The workspace lease does not match the current repository");
        }
        record = await service.registerCurrent(session, true, { state, metadata, reload: event.reason === "reload" });
        if (!record || record.branch !== metadata.branch || record.session !== session) {
          throw new WorkspaceError("The workspace session does not match its lease");
        }
        const name = ctx.sessionManager.getSessionName();
        if (!name || sessionHasAutomaticWorkspaceName(ctx.sessionManager.getEntries(), name)) {
          pi.setSessionName(metadata.branch);
          pi.appendEntry(WORKSPACE_SESSION_NAME_TYPE, { branch: metadata.branch });
        }
        pi.appendEntry(WORKSPACE_SESSION_TYPE, metadata);
      } else {
        // A reload replaces the extension, not the session. Do not rewrite a binding for detached HEAD.
        record = await state.getWorkspace(lease.branch);
        if (
          !record ||
          record.session !== session ||
          record.repository !== lease.repository ||
          (await canonicalPath(record.cwd)) !== state.currentCwd ||
          (await service.git.branchOid()) !== (await service.git.localBranchOid(lease.branch))
        ) {
          throw new WorkspaceError("Detached HEAD does not match the leased workspace");
        }
      }
      owned = { branch: record.branch, cwd: record.cwd, session: record.session };
      registerPrLinkTool(metadata !== undefined);
      if (ctx.mode === "tui") initialTitle = () => setWorkspaceTitle(ctx, record);
      if (record.worktreeId !== undefined || (await service.git.isManagedWorktree(record.cwd, state))) {
        pmRoot = await workspacePmRoot(state, record).catch(() => undefined);
        if (!pmRoot) ctx.ui.notify("Workspace PM repository is unavailable; PM guidance is disabled.", "warning");
      }
    } catch (error) {
      const fatal = needsProtection && event.reason !== "reload";
      ctx.ui.notify(`Workspace unavailable: ${errorText(error)}`, fatal ? "error" : "warning");
      if (fatal) ctx.shutdown();
    }
  });
  pi.on("session_shutdown", async (event, ctx) => {
    initialTitle = undefined;
    pmRoot = undefined;
    registerPrLinkTool(false);
    adoptedSkill = undefined;
    try {
      if (event.reason !== "reload") {
        await releasePlainCheckout?.();
        releasePlainCheckout = undefined;
        if (heldLease) await heldLease.state.releaseLease(heldLease.lease);
        else if (owned) await (await createService(ctx.cwd).state()).releaseLease(owned);
      }
    } finally {
      heldLease = undefined;
      owned = undefined;
    }
  });
}
