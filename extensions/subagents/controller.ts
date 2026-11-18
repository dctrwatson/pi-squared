import { createHash } from "node:crypto";
import type { Usage } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type SubagentPromptCompletion as BackendPromptCompletion,
  capAuthoritativeCompletionText,
  type SubagentBackend,
  type SubagentBackendConnection,
  SubagentBackendError,
  type SubagentBackendEvent,
  type SubagentBackendFactory,
  type SubagentBackendPanelDetails,
  type SubagentBackendState,
  type SubagentClearedQueue,
  type SubagentExtensionUiRequest,
  type SubagentExtensionUiResponse,
  type SubagentModel,
  type SubagentProcessEnvironment,
  type SubagentProcessInvocation,
  type SubagentPromptRequestResult,
  type SubagentRun,
  type SubagentRunCompletion,
  type SubagentSessionStats,
  type SubagentThinkingLevel,
  type SubagentUsage,
} from "./backend.ts";
import type { SubagentContextMode, SubagentPersona, SubagentScopedModel } from "./personas.ts";
import { createPiRpcBackend } from "./pi-backend.ts";
import type { SubagentReport } from "./report.ts";

const MAX_TOOL_OUTPUT_CHARS = 20_000;
const MAX_ERROR_CHARS = 2_000;
const MAX_REMEMBERED_SETTLED_RUNS = 8;
export const MAX_SUBAGENT_TRANSCRIPT_ITEM_CHARS = 100_000;
export const MAX_SUBAGENT_TRANSCRIPT_TOTAL_CHARS = 500_000;
export const MAX_SUBAGENT_TRANSCRIPT_ITEMS = 200;
export const MAX_SUBAGENT_PANEL_DETAILS_CHARS = 24_000;

export type InputMode = "prompt" | "steer" | "followUp";
export type SubagentStatusLevel = "info" | "warning" | "error" | "success";
export type SubagentPromptSource = "human" | "parent";
export type SubagentControllerLifecycle = "starting" | "ready" | "stopped" | "failed";
type TranscriptPromptSource = SubagentPromptSource | "context" | "unknown";

export interface SubagentPromptAttribution {
  source: SubagentPromptSource;
  fingerprint: string;
  /** Set only by the registry that owns the accepted dispatch. */
  ownerRunId?: string;
}

export function promptFingerprint(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

interface UsageTotals extends Usage {
  turns: number;
  reasoningTokens?: number;
}

export interface UserItem {
  kind: "user";
  text: string;
  mode: InputMode;
  source: TranscriptPromptSource;
}

export interface AssistantItem {
  kind: "assistant";
  text: string;
  thinking: string;
  streaming: boolean;
  stopReason?: string;
  errorMessage?: string;
}

export interface ToolItem {
  kind: "tool";
  toolCallId: string;
  name: string;
  args: string;
  output: string;
  status: "running" | "done" | "error";
}

export interface StatusItem {
  kind: "status";
  text: string;
  level: SubagentStatusLevel;
}

export type TranscriptItem = UserItem | AssistantItem | ToolItem | StatusItem;

interface PanelAttachment {
  readonly ctx: ExtensionContext;
  readonly refresh: () => void;
  readonly setInput: (text: string) => void;
  readonly getInput?: () => string;
}

export interface SubagentPanelControlAvailability {
  model: boolean;
  thinking: boolean;
}

export interface SubagentViewState {
  revision: number;
  connected: boolean;
  busy: boolean;
  lifecycle: SubagentControllerLifecycle;
  phase: string;
  connection?: SubagentBackendConnection;
  details?: SubagentBackendPanelDetails;
  durationMs?: number;
  readOnly: boolean;
  canFollowUp: boolean;
  controls: SubagentPanelControlAvailability;
  sessionFile?: string;
  run?: SubagentRun;
  lastRun?: SubagentRun;
  model?: SubagentModel;
  thinking: SubagentThinkingLevel;
  items: TranscriptItem[];
  omittedItems: number;
  lastCompletedAssistantText?: string;
  usage: UsageTotals;
  stats?: SubagentSessionStats;
  extensionUi: boolean;
  extensionStatuses: Map<string, string>;
  extensionWidgets: Map<string, string[]>;
}

export interface RunSubagentDialogOptions {
  args: string[];
  cwd: string;
  env?: SubagentProcessEnvironment;
  invocation?: SubagentProcessInvocation;
  mode: SubagentContextMode;
  persona?: SubagentPersona;
  initialPrompt: string;
  scopedModels: readonly SubagentScopedModel[];
  promptAttributions?: readonly SubagentPromptAttribution[];
  /** The durable latest run can invalidate an older session-history response. */
  restoredReturnText?: string | null;
  /** The registry must settle and persist the current run before panel return. */
  canReturnResult?: () => boolean;
  onPromptAccepted?: (attribution: SubagentPromptAttribution) => void;
  onPromptDelivered?: (fingerprint: string) => void;
  /** Observe live events only after the controller accepts their run identity. */
  onActivityEvent?: (event: SubagentBackendEvent) => void;
  runSlot?: {
    acquire(): void;
    release(): void;
  };
}

export interface SubagentPromptCompletion extends Omit<BackendPromptCompletion, "usage"> {
  readonly usage: SubagentUsage;
}

type SettledRun = Omit<SubagentPromptCompletion, "usage"> | Error;

export interface SubagentPromptDispatch {
  dispatched: boolean;
  run?: SubagentRun;
}

interface RunAccumulator {
  assistantText: string;
  assistantStopReason?: string;
  hadAssistant: boolean;
  failure?: Error;
  activeAssistant?: AssistantItem;
  readonly toolsById: Map<string, ToolItem>;
  truncationReported: boolean;
}

interface SettlementWaiter {
  run?: SubagentRun;
  resolve: (settlement: Omit<SubagentPromptCompletion, "usage">) => void;
  reject: (error: Error) => void;
}

interface SubagentSubmission {
  accepted: boolean;
  runResult?: SubagentPromptRequestResult;
}

function emptyUsage(): Omit<UsageTotals, "turns"> {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function boundedError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  if (message.length <= MAX_ERROR_CHARS) return new Error(message);
  return new Error(`Subagent error: …${message.slice(-(MAX_ERROR_CHARS - 18))}`);
}

function completedReturnText(settled: SettledRun | undefined): string | undefined {
  if (!settled || settled instanceof Error || settled.stopReason === "error" || settled.stopReason === "aborted")
    return undefined;
  if (settled.report ? settled.report.outcome !== "completed" : settled.stopReason !== "stop") return undefined;
  return settled.responseProduced && settled.text.trim() ? settled.text : undefined;
}

function boundedTranscriptText(text: string): string {
  if (text.length <= MAX_SUBAGENT_TRANSCRIPT_ITEM_CHARS) return text;
  const notice = "\n\n[Panel display truncated; full content remains in the subagent session.]";
  return `${text.slice(0, MAX_SUBAGENT_TRANSCRIPT_ITEM_CHARS - notice.length)}${notice}`;
}

export function formatSubagentTokens(value: number): string {
  if (value < 1_000) return String(value);
  if (value < 10_000) return `${(value / 1_000).toFixed(1)}k`;
  if (value < 1_000_000) return `${Math.round(value / 1_000)}k`;
  return `${(value / 1_000_000).toFixed(1)}M`;
}

export class SubagentSessionController {
  readonly state: SubagentViewState;
  private readonly backend: SubagentBackend;
  private readonly refreshCallbacks = new Set<() => void>();
  private readonly panelAttachments = new Map<symbol, PanelAttachment>();
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private interruptPending = false;
  private interruptPromise: Promise<void> | undefined;
  private commandPending = false;
  private runSlotHeld = false;
  private stopping = false;
  private startPromise: Promise<void> | undefined;
  private settledRevision = 0;
  // Idle refreshes belong to panel totals, not to a prompt's reported usage.
  private readonly promptUsage = emptyUsage();
  // Part counts keep prompt cost sources separate from earlier session costs.
  private usageParts = 0;
  private estimatedCostParts = 0;
  private parentCancellation: AbortController | undefined;
  private latestSettled: SettledRun | undefined;
  /** A cancelled startup must not restore return text from an older request. */
  private historyReturnInvalidated = false;
  private lastSubmissionError: Error | undefined;
  private readonly settledWaiters = new Set<SettlementWaiter>();
  private readonly settledRuns = new Map<string, SettledRun>();
  private readonly settlingRuns = new Set<string>();
  private readonly runAccumulators = new Map<string, RunAccumulator>();
  private settlementSequence = 0;
  private latestSettledSequence = 0;
  private settlementEpoch = 0;
  private activeRun: SubagentRun | undefined;
  private parentPromptDispatch: SubagentPromptDispatch | undefined;
  private readonly runStartedAt = new Map<string, number>();
  private backendControlAvailability = { model: true, thinking: true };
  private readonly promptAttributions: SubagentPromptAttribution[];
  private readonly ctx: ExtensionContext;
  private readonly options: RunSubagentDialogOptions;

  constructor(
    ctx: ExtensionContext,
    options: RunSubagentDialogOptions,
    backendFactory: SubagentBackendFactory = createPiRpcBackend,
  ) {
    this.ctx = ctx;
    this.options = options;
    this.promptAttributions = [...(options.promptAttributions ?? [])];
    this.state = {
      revision: 0,
      connected: false,
      busy: false,
      lifecycle: "starting",
      phase: "Starting Pi subagent…",
      readOnly: false,
      canFollowUp: false,
      controls: { model: false, thinking: false },
      thinking: "off",
      items: [],
      omittedItems: 0,
      usage: { ...emptyUsage(), turns: 0 },
      extensionUi: false,
      extensionStatuses: new Map(),
      extensionWidgets: new Map(),
    };
    this.backend = backendFactory({
      cwd: options.cwd,
      args: options.args,
      ...(options.env ? { env: options.env } : {}),
      ...(options.invocation ? { invocation: options.invocation } : {}),
      onEvent: (event) => this.handleEvent(event),
      onExit: (details) => {
        this.clearRefreshTimer();
        if (details.intentional || this.stopping) return;
        this.settlementEpoch++;
        this.settlingRuns.clear();
        this.runAccumulators.clear();
        this.activeRun = undefined;
        this.state.run = undefined;
        this.interruptPending = false;
        this.state.connected = false;
        this.state.busy = false;
        this.releaseRunSlot();
        this.state.lifecycle = "failed";
        this.clearReturnCandidate();
        this.state.phase = `${details.description ?? "Subagent backend"} exited`;
        const detail =
          details.diagnostics.trim() || `code=${details.code ?? "none"}, signal=${details.signal ?? "none"}`;
        const error = boundedError(`${details.description ?? "Subagent backend"} exited: ${detail}`);
        this.rejectSettledWaiters(error);
        this.addStatus(error.message, "error");
      },
    });
    this.state.extensionUi = this.backend.capabilities.extensionUi;
    this.state.phase = `Starting ${this.backend.displayName} subagent…`;
  }

  attach(
    ctx: ExtensionContext,
    refresh: () => void,
    setInput: (text: string) => void,
    getInput?: () => string,
  ): () => void {
    const attachment = Symbol("subagent-panel");
    this.panelAttachments.set(attachment, { ctx, refresh, setInput, ...(getInput ? { getInput } : {}) });
    this.refreshCallbacks.add(refresh);
    return () => {
      this.panelAttachments.delete(attachment);
      this.refreshCallbacks.delete(refresh);
      if (this.refreshCallbacks.size === 0) this.clearRefreshTimer();
    };
  }

  subscribe(refresh: () => void): () => void {
    this.refreshCallbacks.add(refresh);
    return () => {
      this.refreshCallbacks.delete(refresh);
      if (this.refreshCallbacks.size === 0) this.clearRefreshTimer();
    };
  }

  private latestPanelAttachment(): PanelAttachment | undefined {
    let latest: PanelAttachment | undefined;
    for (const attachment of this.panelAttachments.values()) latest = attachment;
    return latest;
  }

  get settlementRevision(): number {
    return this.settledRevision;
  }

  get latestSettledAssistantText(): string | undefined {
    return this.state.busy ? undefined : completedReturnText(this.latestSettled);
  }

  private clearReturnCandidate(): void {
    this.state.lastCompletedAssistantText = undefined;
    this.latestSettled = undefined;
  }

  get capabilities() {
    return this.backend.capabilities;
  }

  async start(): Promise<void> {
    if (this.stopping || this.state.connected) return;
    if (!this.startPromise) this.startPromise = this.startInternal();
    return this.startPromise;
  }

  private async startInternal(): Promise<void> {
    try {
      await this.backend.start();
      if (this.stopping) return;
      const state = await this.backend.getState();
      if (this.stopping) return;
      this.applyBackendState(state);
      if (this.backend.capabilities.sessionHistory) await this.hydrateMessages();
      if (this.stopping) return;
      if (this.options.restoredReturnText !== undefined && !this.historyReturnInvalidated) {
        this.state.lastCompletedAssistantText = this.options.restoredReturnText ?? undefined;
      }
      if (this.backend.capabilities.usage) this.state.stats = await this.backend.getSessionStats();
      if (this.stopping) return;
      this.state.connected = true;
      this.state.lifecycle = "ready";
      this.state.phase = "Ready";
      this.touch();
      const diagnostics = this.backend.getDiagnostics().trim();
      if (diagnostics) this.addStatus(`Subagent startup diagnostics: ${diagnostics.slice(-8_000)}`, "warning");
      if (this.options.initialPrompt.trim() && !this.stopping)
        await this.submit(this.options.initialPrompt, "prompt", "human");
    } catch (error) {
      if (this.stopping) return;
      this.reportStartupFailure(error);
      await this.backend.stop().catch(() => {});
      throw boundedError(error);
    }
  }

  reportStartupFailure(error: unknown): void {
    if (this.stopping || this.state.lifecycle === "failed") return;
    this.clearRefreshTimer();
    this.state.connected = false;
    this.state.busy = false;
    this.state.lifecycle = "failed";
    this.clearReturnCandidate();
    this.state.phase = "Failed to start";
    const failure = boundedError(error);
    this.addStatus(failure.message, "error");
    this.rejectSettledWaiters(failure);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.clearReturnCandidate();
    this.parentCancellation?.abort(new Error("Subagent process stopped"));
    this.interruptPending = false;
    this.settlementEpoch++;
    this.clearRefreshTimer();
    this.rejectSettledWaiters(new Error("Subagent process stopped"));
    this.settlingRuns.clear();
    this.runAccumulators.clear();
    this.runStartedAt.clear();
    this.activeRun = undefined;
    this.state.run = undefined;
    try {
      await this.backend.stop();
    } finally {
      this.state.connected = false;
      this.state.busy = false;
      this.releaseRunSlot();
      this.state.lifecycle = "stopped";
      this.state.phase = "Stopped";
      this.state.canFollowUp = false;
      this.touch();
    }
  }

  async promptAndWait(
    text: string,
    signal?: AbortSignal,
    dispatch?: SubagentPromptDispatch,
    source: SubagentPromptSource = "parent",
  ): Promise<SubagentPromptCompletion> {
    signal?.throwIfAborted();
    if (this.parentCancellation || this.commandPending || this.state.busy || this.interruptPending) {
      throw new SubagentBackendError("BUSY", "Pi already has an active run. Wait for it to settle, then retry.", "pi");
    }
    const cancellation = new AbortController();
    this.parentCancellation = cancellation;
    this.historyReturnInvalidated = true;
    this.clearReturnCandidate();
    const operationSignal = signal ? AbortSignal.any([signal, cancellation.signal]) : cancellation.signal;
    try {
      await this.waitForPromptOperation(this.start(), operationSignal);
      operationSignal.throwIfAborted();
      if (this.state.busy || this.commandPending || this.interruptPending) {
        throw new SubagentBackendError(
          "BUSY",
          "Pi already has an active run. Wait for it to settle, then retry.",
          "pi",
        );
      }
      const usageBefore = {
        ...this.promptUsage,
        cost: { ...this.promptUsage.cost },
        parts: this.usageParts,
        estimatedCostParts: this.estimatedCostParts,
      };
      const settlement = this.waitForSettlement(operationSignal);
      // Cancellation can reject the waiter before prompt acceptance returns.
      void settlement.promise.catch(() => {});
      const submission = await this.submitInternal(text, "prompt", source, operationSignal, dispatch);
      if (!submission.accepted || !submission.runResult) {
        const error = this.lastSubmissionError ?? new Error("Subagent prompt was not accepted");
        this.settledWaiters.delete(settlement.waiter);
        settlement.waiter.reject(error);
        throw error;
      }
      this.bindSettlementWaiter(settlement.waiter, submission.runResult);
      const result = await settlement.promise;
      return { ...result, usage: this.usageSince(usageBefore) };
    } finally {
      if (this.parentCancellation === cancellation) this.parentCancellation = undefined;
    }
  }

  private usageSince(before: Usage & { parts: number; estimatedCostParts: number }): SubagentUsage {
    const current = this.promptUsage;
    return {
      input: Math.max(0, current.input - before.input),
      output: Math.max(0, current.output - before.output),
      cacheRead: Math.max(0, current.cacheRead - before.cacheRead),
      cacheWrite: Math.max(0, current.cacheWrite - before.cacheWrite),
      totalTokens: Math.max(0, current.totalTokens - before.totalTokens),
      cost: {
        input: Math.max(0, current.cost.input - before.cost.input),
        output: Math.max(0, current.cost.output - before.cost.output),
        cacheRead: Math.max(0, current.cost.cacheRead - before.cost.cacheRead),
        cacheWrite: Math.max(0, current.cost.cacheWrite - before.cost.cacheWrite),
        total: Math.max(0, current.cost.total - before.cost.total),
        ...(this.usageParts > before.parts
          ? { totalFromProvider: this.estimatedCostParts === before.estimatedCostParts }
          : {}),
      },
    };
  }

  async submit(text: string, requestedMode?: InputMode, source: SubagentPromptSource = "human"): Promise<boolean> {
    return (await this.submitInternal(text, requestedMode, source)).accepted;
  }

  private async submitInternal(
    text: string,
    requestedMode?: InputMode,
    source: SubagentPromptSource = "human",
    signal?: AbortSignal,
    dispatch?: SubagentPromptDispatch,
  ): Promise<SubagentSubmission> {
    this.lastSubmissionError = undefined;
    const message = text.trim();
    if (!message) {
      this.setTransientStatus("Enter a subagent prompt first.", "warning");
      return { accepted: false };
    }
    if (!this.state.connected) {
      this.setTransientStatus("The subagent process is not connected.", "error");
      return { accepted: false };
    }
    if (this.commandPending) {
      this.setTransientStatus("A subagent command is still being accepted.", "warning");
      return { accepted: false };
    }
    if (this.interruptPending) {
      this.addStatus("The subagent is aborting. Wait for it to settle.", "warning");
      return { accepted: false };
    }
    const mode = requestedMode ?? (this.state.busy ? "steer" : "prompt");
    const wasBusy = this.state.busy;
    if (mode === "prompt" && wasBusy) {
      this.addStatus("The subagent is busy; steer it or queue a follow-up instead.", "warning");
      return { accepted: false };
    }
    if (mode === "followUp" && !wasBusy) {
      this.setTransientStatus("The subagent is idle; submit this as a normal prompt.", "warning");
      return { accepted: false };
    }
    const sendAsPrompt = mode === "prompt" || (mode === "steer" && !wasBusy);
    if (!sendAsPrompt && mode === "steer" && !this.backend.capabilities.steering) {
      this.setTransientStatus("The subagent backend does not support steering.", "warning");
      return { accepted: false };
    }
    if (mode === "followUp" && !this.backend.capabilities.queuedFollowUp) {
      this.setTransientStatus("The subagent backend does not support queued follow-ups.", "warning");
      return { accepted: false };
    }
    if (sendAsPrompt && !this.acquireRunSlot()) return { accepted: false };
    this.commandPending = true;
    this.appendItem({
      kind: "user",
      text: boundedTranscriptText(message),
      mode: sendAsPrompt ? "prompt" : mode,
      source,
    });
    if (sendAsPrompt) {
      this.historyReturnInvalidated = true;
      this.clearReturnCandidate();
      this.state.busy = true;
      this.state.canFollowUp = false;
      this.state.phase = "Starting turn…";
    } else this.state.phase = mode === "steer" ? "Steering queued" : "Follow-up queued";
    this.touch();
    if (dispatch && sendAsPrompt) this.parentPromptDispatch = dispatch;
    try {
      signal?.throwIfAborted();
      let runResult: SubagentPromptRequestResult | undefined;
      if (mode === "followUp") {
        if (dispatch) dispatch.dispatched = true;
        runResult = await this.backend.followUp(message, signal);
      } else if (sendAsPrompt) {
        if (dispatch) dispatch.dispatched = true;
        runResult = await this.backend.prompt(message, signal);
      } else await this.backend.steer(message);
      signal?.throwIfAborted();
      if (runResult?.handledWithoutRun) this.completeHandledPrompt();
      else if (runResult?.run) {
        if (dispatch && sendAsPrompt) dispatch.run = runResult.run;
        if (!this.isSettlingOrSettled(runResult.run)) this.activateRun(runResult.run);
      }
      const attribution = { source, fingerprint: promptFingerprint(message) };
      this.promptAttributions.push(attribution);
      try {
        this.options.onPromptAccepted?.(attribution);
      } catch (error) {
        this.addStatus(`Could not persist prompt attribution: ${boundedError(error).message}`, "warning");
      }
      return { accepted: true, ...(runResult ? { runResult } : {}) };
    } catch (error) {
      this.lastSubmissionError = boundedError(error);
      if (sendAsPrompt) {
        if (this.activeRun) {
          this.state.busy = true;
          this.state.phase = signal?.aborted ? "Aborting…" : "Finishing…";
        } else {
          this.state.busy = wasBusy;
          this.state.phase = "Prompt was not accepted";
          this.releaseRunSlot();
        }
      }
      this.addStatus(this.lastSubmissionError.message, "error");
      return { accepted: false };
    } finally {
      this.commandPending = false;
      if (!this.activeRun && !this.interruptPromise) this.interruptPending = false;
      if (this.parentPromptDispatch === dispatch) this.parentPromptDispatch = undefined;
    }
  }

  private acquireRunSlot(): boolean {
    if (this.runSlotHeld || !this.options.runSlot) return true;
    try {
      this.options.runSlot.acquire();
      this.runSlotHeld = true;
      return true;
    } catch (error) {
      this.lastSubmissionError = boundedError(error);
      this.setTransientStatus(this.lastSubmissionError.message, "error");
      return false;
    }
  }

  private releaseRunSlot(): void {
    if (!this.runSlotHeld) return;
    this.runSlotHeld = false;
    this.options.runSlot?.release();
  }

  async interrupt(): Promise<void> {
    this.historyReturnInvalidated = true;
    this.clearReturnCandidate();
    this.parentCancellation?.abort(new Error("Subagent response aborted"));
    await this.abortBackendRun();
  }

  private async abortBackendRun(): Promise<void> {
    if (this.interruptPromise) return this.interruptPromise;
    if (!this.state.busy || !this.state.connected || this.interruptPending || this.stopping) return;
    this.interruptPending = true;
    this.clearReturnCandidate();
    if (this.activeRun) {
      const accumulator = this.getActiveRunAccumulator(this.activeRun);
      if (accumulator) accumulator.failure ??= new Error("Subagent response aborted");
    }
    this.state.phase = "Aborting…";
    this.touch();
    const interrupt = (async () => {
      try {
        this.restoreClearedQueue(await this.backend.clearQueue?.());
      } catch {
        // An unavailable clear_queue command must not prevent abort.
      }
      try {
        await this.backend.abort();
      } catch (error) {
        this.interruptPending = false;
        this.addStatus(boundedError(error).message, "error");
      }
    })();
    this.interruptPromise = interrupt;
    try {
      await interrupt;
    } finally {
      if (this.interruptPromise === interrupt) this.interruptPromise = undefined;
      if (!this.activeRun && !this.commandPending) this.interruptPending = false;
    }
  }

  private restoreClearedQueue(queue: SubagentClearedQueue | undefined): void {
    if (!queue) return;
    const queuedText = [...queue.steering, ...queue.followUp].filter((text) => text.trim()).join("\n\n");
    const panel = this.latestPanelAttachment();
    const ui = panel?.ctx.ui ?? this.ctx.ui;
    const currentText = panel?.getInput?.() ?? ui.getEditorText?.() ?? "";
    const text = [queuedText, currentText].filter((value) => value.trim()).join("\n\n");
    if (text) {
      if (panel) panel.setInput(text);
      else ui.setEditorText(text);
    }
    if (queue.truncated)
      this.addStatus("Queued subagent messages were truncated before they returned to the editor.", "warning");
  }

  returnText(): string | undefined {
    if (this.options.canReturnResult?.() === false) {
      this.setTransientStatus("The latest run has no completed, saved result to return.", "warning");
      return undefined;
    }
    if (this.parentCancellation) {
      this.setTransientStatus("This response will return to the parent agent automatically.", "info");
      return undefined;
    }
    if (this.state.busy) {
      this.setTransientStatus("Wait for the subagent to settle before returning a response.", "warning");
      return undefined;
    }
    if (!this.state.lastCompletedAssistantText?.trim()) {
      this.setTransientStatus("The subagent has no normally completed visible response to return.", "warning");
      return undefined;
    }
    return this.state.lastCompletedAssistantText;
  }

  async selectModel(): Promise<void> {
    if (!this.canChangeRuntime("model", "model", this.backend.capabilities.modelControls)) return;
    try {
      const available = await this.backend.getAvailableModels();
      const scope = this.options.scopedModels;
      const models =
        scope.length === 0
          ? available
          : scope.flatMap((scoped) => {
              const model = available.find(
                (candidate) => candidate.provider === scoped.provider && candidate.id === scoped.id,
              );
              return model ? [model] : [];
            });
      if (models.length === 0) {
        this.setTransientStatus("No subagent model is available in the parent model scope.", "warning");
        return;
      }
      const choices = models.map((model) => `${model.name ? `${model.name} — ` : ""}${model.provider}/${model.id}`);
      const selected = await (this.latestPanelAttachment()?.ctx ?? this.ctx).ui.select(
        "Select subagent model",
        choices,
      );
      if (!selected) return;
      const model = models[choices.indexOf(selected)];
      if (!model) return;
      this.state.phase = "Changing model…";
      this.touch();
      this.state.model = await this.backend.setModel(model.provider, model.id);
      const scoped = scope.find((candidate) => candidate.provider === model.provider && candidate.id === model.id);
      if (scoped?.thinkingLevel && this.backend.capabilities.thinkingControls) {
        await this.backend.setThinkingLevel(scoped.thinkingLevel);
        this.state.thinking = scoped.thinkingLevel;
      }
      await this.refreshState();
      this.addStatus(`Subagent model: ${model.provider}/${model.id}`, "info");
    } catch (error) {
      this.addStatus(boundedError(error).message, "error");
    }
  }

  async cycleModel(): Promise<void> {
    if (!this.canChangeRuntime("model", "model", this.backend.capabilities.modelControls)) return;
    try {
      const result = await this.backend.cycleModel();
      if (!result) {
        this.setTransientStatus("No other subagent model is available.", "info");
        return;
      }
      this.state.model = result.model;
      this.state.thinking = result.thinkingLevel;
      await this.refreshState();
      this.addStatus(`Subagent model: ${result.model.provider}/${result.model.id}`, "info");
    } catch (error) {
      this.addStatus(boundedError(error).message, "error");
    }
  }

  async cycleThinking(): Promise<void> {
    if (!this.canChangeRuntime("thinking", "thinking level", this.backend.capabilities.thinkingControls)) return;
    try {
      const result = await this.backend.cycleThinkingLevel();
      if (!result) {
        this.setTransientStatus("The subagent model has no additional thinking levels.", "info");
        return;
      }
      this.state.thinking = result.level;
      this.addStatus(`Subagent thinking: ${result.level}`, "info");
    } catch (error) {
      this.addStatus(boundedError(error).message, "error");
    }
  }

  setTransientStatus(text: string, level: SubagentStatusLevel): void {
    this.state.phase = text;
    if (level === "error") this.appendItem({ kind: "status", text: boundedTranscriptText(text), level });
    this.touch();
  }

  private canChangeRuntime(
    control: keyof SubagentPanelControlAvailability,
    label: string,
    supported: boolean,
  ): boolean {
    if (!supported) {
      this.setTransientStatus(`The subagent backend does not support ${label} changes.`, "warning");
      return false;
    }
    if (!this.state.connected) {
      this.setTransientStatus("The subagent process is not connected.", "error");
      return false;
    }
    if (this.state.busy) {
      this.setTransientStatus(`Wait for the subagent to settle before changing its ${label}.`, "warning");
      return false;
    }
    if (!this.state.controls[control]) {
      this.setTransientStatus(`The selected subagent model does not support ${label} changes.`, "warning");
      return false;
    }
    return true;
  }

  /** Cancel only this wait. The shared startup operation remains available. */
  private async waitForPromptOperation(operation: Promise<void>, signal: AbortSignal): Promise<void> {
    let abort: (() => void) | undefined;
    try {
      await Promise.race([
        new Promise<never>((_resolve, reject) => {
          abort = () => reject(signal.reason instanceof Error ? signal.reason : new Error("Subagent prompt aborted"));
          if (signal.aborted) abort();
          else signal.addEventListener("abort", abort, { once: true });
        }),
        operation,
      ]);
    } finally {
      if (abort) signal.removeEventListener("abort", abort);
    }
  }

  private waitForSettlement(signal: AbortSignal): {
    waiter: SettlementWaiter;
    promise: Promise<Omit<SubagentPromptCompletion, "usage">>;
  } {
    let waiter!: SettlementWaiter;
    const promise = new Promise<Omit<SubagentPromptCompletion, "usage">>((resolve, reject) => {
      const abort = () => {
        this.settledWaiters.delete(waiter);
        void this.abortBackendRun();
        reject(signal.reason instanceof Error ? signal.reason : new Error("Subagent prompt aborted"));
      };
      waiter = {
        resolve: (value) => {
          signal.removeEventListener("abort", abort);
          resolve(value);
        },
        reject: (error) => {
          signal.removeEventListener("abort", abort);
          reject(error);
        },
      };
      if (signal.aborted) abort();
      else {
        signal.addEventListener("abort", abort, { once: true });
        this.settledWaiters.add(waiter);
      }
    });
    return { waiter, promise };
  }

  private bindSettlementWaiter(waiter: SettlementWaiter, result: SubagentPromptRequestResult): void {
    if (!this.settledWaiters.has(waiter)) return;
    if (result.handledWithoutRun) {
      this.settledWaiters.delete(waiter);
      waiter.resolve({ text: "", responseProduced: false, handledWithoutAgent: true });
      return;
    }
    waiter.run = result.run;
    const settled = this.settledRuns.get(this.runKey(result.run));
    if (settled) this.settleWaiter(waiter, settled);
    else if (!this.settlingRuns.has(this.runKey(result.run))) this.activateRun(result.run);
  }

  private settleWaiter(waiter: SettlementWaiter, settled: SettledRun): void {
    this.settledWaiters.delete(waiter);
    if (settled instanceof Error) waiter.reject(settled);
    else waiter.resolve(settled);
  }

  private runKey(run: SubagentRun): string {
    return `${run.runtime}:${run.id}`;
  }

  private isSettlingOrSettled(run: SubagentRun): boolean {
    const key = this.runKey(run);
    return this.settledRuns.has(key) || this.settlingRuns.has(key);
  }

  private activateRun(run: SubagentRun): void {
    if (this.isSettlingOrSettled(run)) return;
    if (this.activeRun && !this.isActiveRun(run)) return;
    if (this.parentPromptDispatch && !this.parentPromptDispatch.run) this.parentPromptDispatch.run = run;
    const isNew = !this.activeRun;
    this.activeRun = run;
    this.state.run = run;
    this.state.lastRun = run;
    this.state.canFollowUp = false;
    if (isNew) {
      this.historyReturnInvalidated = true;
      this.state.durationMs = undefined;
      this.clearReturnCandidate();
    }
    const key = this.runKey(run);
    if (!this.runStartedAt.has(key)) this.runStartedAt.set(key, Date.now());
  }

  private beginRun(run: SubagentRun): RunAccumulator | undefined {
    if (this.isSettlingOrSettled(run) || (this.activeRun && !this.isActiveRun(run))) return undefined;
    this.activateRun(run);
    const key = this.runKey(run);
    let accumulator = this.runAccumulators.get(key);
    if (!accumulator) {
      accumulator = {
        assistantText: "",
        hadAssistant: false,
        toolsById: new Map(),
        truncationReported: false,
      };
      this.runAccumulators.set(key, accumulator);
    }
    if (this.interruptPending) accumulator.failure ??= new Error("Subagent response aborted");
    return accumulator;
  }

  private isActiveRun(run: SubagentRun): boolean {
    return this.activeRun !== undefined && this.runKey(this.activeRun) === this.runKey(run);
  }

  private getActiveRunAccumulator(run: SubagentRun): RunAccumulator | undefined {
    if (!this.isActiveRun(run)) return undefined;
    return this.runAccumulators.get(this.runKey(run)) ?? this.beginRun(run);
  }

  private reportRunTruncation(accumulator: RunAccumulator): void {
    if (accumulator.truncationReported) return;
    accumulator.truncationReported = true;
    this.addStatus("Subagent event content was truncated for panel state.", "warning");
  }

  private completeHandledPrompt(): void {
    if (!this.interruptPromise) this.interruptPending = false;
    this.clearReturnCandidate();
    this.latestSettled = { text: "", responseProduced: false, handledWithoutAgent: true };
    this.state.busy = false;
    this.releaseRunSlot();
    this.state.canFollowUp = false;
    this.state.phase = "Ready for another prompt";
    this.settledRevision++;
    this.touch();
    void this.refreshStats();
  }

  private settlementFromCompletion(completion: SubagentRunCompletion, fallback: SettledRun): SettledRun {
    // A report cannot turn a failed or aborted run into a successful run.
    if (fallback instanceof Error) return fallback;
    const stopReason = completion.stopReason ?? fallback.stopReason;
    if (stopReason === "error") return boundedError(completion.errorMessage || "Subagent response failed");
    if (stopReason === "aborted") return new Error("Subagent response aborted");
    const text = capAuthoritativeCompletionText(
      completion.report?.result ?? completion.report?.summary ?? completion.text,
    );
    return {
      text: text.text,
      responseProduced: completion.report !== undefined || completion.responseProduced,
      handledWithoutAgent: false,
      ...(completion.report ? { report: completion.report } : {}),
      ...(completion.artifacts ? { artifacts: completion.artifacts } : {}),
      ...(completion.policyWarnings ? { policyWarnings: completion.policyWarnings } : {}),
      ...(completion.runtimeWarnings ? { runtimeWarnings: completion.runtimeWarnings } : {}),
      ...(stopReason ? { stopReason } : {}),
      ...(completion.truncated || text.truncated ? { truncated: true as const } : {}),
    };
  }

  private async finalizeRunSettlement(
    run: SubagentRun,
    fallback: SettledRun,
    sequence: number,
    epoch: number,
    aborted: boolean,
  ): Promise<void> {
    let settled = fallback;
    try {
      const completion = await this.backend.getRunCompletion?.(run);
      if (completion) settled = this.settlementFromCompletion(completion, fallback);
    } catch (error) {
      if (!this.stopping && epoch === this.settlementEpoch) {
        this.addStatus(`Could not read full subagent completion: ${boundedError(error).message}`, "warning");
      }
    }
    if (aborted && !(settled instanceof Error)) settled = new Error("Subagent response aborted");
    if (this.stopping || epoch !== this.settlementEpoch) return;
    const key = this.runKey(run);
    const startedAt = this.runStartedAt.get(key);
    this.runStartedAt.delete(key);
    this.settlingRuns.delete(key);
    this.settledRuns.set(key, settled);
    while (this.settledRuns.size > MAX_REMEMBERED_SETTLED_RUNS) {
      const oldest = this.settledRuns.keys().next().value;
      if (oldest === undefined) break;
      this.settledRuns.delete(oldest);
    }
    for (const waiter of [...this.settledWaiters]) {
      if (waiter.run && this.runKey(waiter.run) === key) this.settleWaiter(waiter, settled);
    }
    const isLatest = sequence >= this.latestSettledSequence;
    if (isLatest) {
      this.latestSettledSequence = sequence;
      this.latestSettled = settled;
    }
    if (!this.activeRun && this.settlingRuns.size === 0) {
      if (!this.interruptPromise) this.interruptPending = false;
      this.state.busy = false;
      this.releaseRunSlot();
      if (isLatest) this.state.durationMs = startedAt === undefined ? undefined : Math.max(0, Date.now() - startedAt);
      this.state.phase = "Ready for another prompt";
      if (isLatest) {
        this.state.lastCompletedAssistantText = completedReturnText(settled);
        if (!(settled instanceof Error) && settled.report) this.appendReport(settled.report);
      }
      void this.refreshStats();
    }
    this.settledRevision++;
    this.touch();
  }

  private rejectSettledWaiters(error: Error): void {
    for (const waiter of this.settledWaiters) waiter.reject(error);
    this.settledWaiters.clear();
  }

  private async hydrateMessages(): Promise<void> {
    const messages = await this.backend.getHistory();
    if (this.stopping || messages.length === 0 || this.state.items.length > 0) return;
    const sources = new Map<number, TranscriptPromptSource>();
    let cursor = this.promptAttributions.length - 1;
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (message?.role !== "user") continue;
      const fingerprint = promptFingerprint(message.text);
      for (let candidate = cursor; candidate >= 0; candidate--) {
        const attribution = this.promptAttributions[candidate];
        if (attribution?.fingerprint !== fingerprint) continue;
        sources.set(index, attribution.source);
        cursor = candidate - 1;
        break;
      }
    }
    let currentReport: SubagentReport | undefined;
    let rejectedReport = false;
    let failedResponse = false;
    for (const [index, message] of messages.entries()) {
      if (message.role === "user") {
        this.clearReturnCandidate();
        currentReport = undefined;
        rejectedReport = false;
        failedResponse = false;
        this.appendItem({
          kind: "user",
          text: boundedTranscriptText(message.text),
          mode: "prompt",
          source: sources.get(index) ?? (this.options.mode === "fork" ? "context" : "unknown"),
        });
      } else if (message.role === "report") {
        this.clearReturnCandidate();
        currentReport = message.report;
        rejectedReport = currentReport === undefined;
        if (currentReport) {
          this.appendReport(currentReport);
          if (!failedResponse && currentReport.outcome === "completed") {
            this.state.lastCompletedAssistantText = currentReport.result ?? currentReport.summary;
          }
        } else this.addStatus(message.errorMessage ?? "The saved subagent report is invalid.", "error");
      } else {
        this.clearReturnCandidate();
        this.appendItem({
          kind: "assistant",
          text: boundedTranscriptText(message.text),
          thinking: boundedTranscriptText(message.thinking),
          streaming: false,
          ...(message.stopReason ? { stopReason: message.stopReason } : {}),
          ...(message.errorMessage ? { errorMessage: boundedError(message.errorMessage).message } : {}),
        });
        if (message.stopReason === "error" || message.stopReason === "aborted") failedResponse = true;
        if (!failedResponse && !rejectedReport && message.stopReason === "stop" && message.text.trim()) {
          this.state.lastCompletedAssistantText = currentReport
            ? currentReport.outcome === "completed"
              ? (currentReport.result ?? currentReport.summary)
              : undefined
            : message.text;
        }
      }
    }
    if (this.historyReturnInvalidated) this.clearReturnCandidate();
  }

  private async refreshState(): Promise<void> {
    const state = await this.backend.getState();
    if (this.stopping) return;
    this.applyBackendState(state);
    this.touch();
  }

  private applyBackendState(state: SubagentBackendState): void {
    this.state.connection = state.connection;
    this.backendControlAvailability = {
      model: state.controlAvailability?.model ?? true,
      thinking: state.controlAvailability?.thinking ?? true,
    };
    if (state.run) this.activateRun(state.run);
    if (state.model) this.state.model = state.model;
    this.state.sessionFile = this.backend.capabilities.sessionFile ? state.sessionFile : undefined;
    this.state.thinking = state.thinkingLevel;
    // A delayed idle read must not clear a newer run or its finalization gate.
    if (!this.activeRun && this.settlingRuns.size === 0 && !this.commandPending) {
      this.state.busy = state.isStreaming || state.isCompacting;
    }
  }

  private handleEvent(event: SubagentBackendEvent): void {
    if (this.stopping || this.state.lifecycle === "failed" || this.state.lifecycle === "stopped") return;
    const run = "run" in event ? event.run : undefined;
    const accepted =
      event.type === "run_started"
        ? !this.isSettlingOrSettled(event.run) && (!this.activeRun || this.isActiveRun(event.run))
        : run
          ? this.isActiveRun(run)
          : this.activeRun !== undefined &&
            (event.type === "ui_prompt_start" || event.type === "ui_prompt_end" || event.type === "extension_error");
    if (accepted) {
      try {
        this.options.onActivityEvent?.(event);
      } catch (error) {
        // Activity capture must not block run settlement.
        this.addStatus(`Could not record subagent activity: ${boundedError(error).message}`, "warning");
      }
    }
    switch (event.type) {
      case "extension_ui_request":
        if (!this.backend.capabilities.extensionUi) {
          this.addStatus("The subagent backend sent unsupported extension UI data.", "warning");
          return;
        }
        if (event.run && !this.isActiveRun(event.run)) return;
        void this.handleExtensionUi(event.request);
        return;
      case "ui_prompt_start":
        if (event.run && !this.isActiveRun(event.run)) return;
        this.state.phase = event.title ? `Waiting for user: ${event.title}` : "Waiting for user…";
        this.touch();
        return;
      case "ui_prompt_end":
        if (event.run && !this.isActiveRun(event.run)) return;
        this.state.phase = this.state.busy ? "Subagent is working…" : "Ready for another prompt";
        this.touch();
        return;
      case "run_started":
        if (!this.beginRun(event.run)) return;
        this.state.busy = true;
        this.state.phase = "Subagent is working…";
        this.touch();
        return;
      case "run_ended":
        if (!this.isActiveRun(event.run)) return;
        this.state.phase = event.willRetry ? "Turn ended; retrying…" : "Finishing…";
        this.touch();
        return;
      case "run_settled": {
        const accumulator = this.getActiveRunAccumulator(event.run);
        if (!accumulator) return;
        const fallback: SettledRun = accumulator.failure ?? {
          text: accumulator.assistantText,
          responseProduced: accumulator.hadAssistant,
          handledWithoutAgent: false,
          ...(accumulator.assistantStopReason ? { stopReason: accumulator.assistantStopReason } : {}),
        };
        this.activeRun = undefined;
        this.state.run = undefined;
        this.state.busy = true;
        this.state.phase = "Finalizing turn…";
        this.settlingRuns.add(this.runKey(event.run));
        this.runAccumulators.delete(this.runKey(event.run));
        const sequence = ++this.settlementSequence;
        this.touch();
        void this.finalizeRunSettlement(event.run, fallback, sequence, this.settlementEpoch, event.aborted === true);
        return;
      }
      case "message_started":
        this.handleMessageStart(event);
        return;
      case "message_delta":
        this.handleMessageUpdate(event);
        return;
      case "message_completed":
        this.handleMessageEnd(event);
        return;
      case "tool_started":
        this.handleToolStart(event);
        return;
      case "tool_updated":
        this.handleToolUpdate(event);
        return;
      case "tool_completed":
        this.handleToolEnd(event);
        return;
      case "turn_completed":
        if (!this.isActiveRun(event.run)) return;
        this.state.phase = "Turn complete";
        this.touch();
        return;
      case "queue_changed":
        if (!this.isActiveRun(event.run)) return;
        if (event.steering || event.followUp)
          this.state.phase = `Queued: ${event.steering} steer, ${event.followUp} follow-up`;
        this.touch();
        return;
      case "compaction_started":
        if (!this.isActiveRun(event.run)) return;
        this.state.busy = true;
        this.state.phase = `Compacting (${event.reason})…`;
        this.addStatus(this.state.phase, "warning");
        return;
      case "compaction_completed":
        if (!this.isActiveRun(event.run)) return;
        this.addUsage(event.usage, false);
        if (event.errorMessage) this.addStatus(`Compaction failed: ${event.errorMessage}`, "error");
        else if (event.aborted) this.addStatus("Compaction aborted", "warning");
        else
          this.addStatus(
            `Compaction complete${event.tokensBefore || event.estimatedTokensAfter ? ` (${formatSubagentTokens(event.tokensBefore)} → ~${formatSubagentTokens(event.estimatedTokensAfter)})` : ""}`,
            "success",
          );
        this.state.phase = event.willRetry ? "Compacted; retrying turn…" : "Ready";
        this.touch();
        return;
      case "retry_started":
        if (!this.isActiveRun(event.run)) return;
        this.state.phase = `Retry ${event.attempt}/${event.maxAttempts} in ${Math.round(event.delayMs / 1000)}s`;
        this.addStatus(`${this.state.phase}: ${event.errorMessage}`, "warning");
        return;
      case "retry_completed": {
        const accumulator = this.getActiveRunAccumulator(event.run);
        if (!accumulator) return;
        // A successful retry replaces the earlier stream failure, not an abort.
        if (
          event.success &&
          !this.interruptPending &&
          accumulator.assistantStopReason !== "error" &&
          accumulator.assistantStopReason !== "aborted"
        )
          accumulator.failure = undefined;
        this.addStatus(
          event.success
            ? "Automatic retry succeeded"
            : `Automatic retry failed${event.finalError ? `: ${event.finalError}` : ""}`,
          event.success ? "success" : "error",
        );
        return;
      }
      case "summary_retry_scheduled":
        if (!this.isActiveRun(event.run)) return;
        this.addStatus(`Summary retry scheduled${event.errorMessage ? `: ${event.errorMessage}` : ""}`, "warning");
        return;
      case "summary_retry_started":
        if (!this.isActiveRun(event.run)) return;
        this.state.phase = "Retrying summary…";
        this.touch();
        return;
      case "summary_retry_completed":
        if (!this.isActiveRun(event.run)) return;
        this.addStatus("Summary retry finished", "info");
        return;
      case "extension_error":
        if (event.run && !this.isActiveRun(event.run)) return;
        this.addStatus(
          `Subagent extension error${event.extensionPath ? ` (${event.extensionPath})` : ""}: ${event.error}`,
          "error",
        );
        return;
      case "usage_update":
        if (!this.isActiveRun(event.run)) return;
        this.addUsage(event.usage, false);
        this.touch();
        return;
      case "cache_warmed":
        if (event.run && !this.isActiveRun(event.run)) return;
        this.addUsage(event.usage, false, event.run !== undefined);
        this.touch();
        return;
      case "status_update":
        if (!this.isActiveRun(event.run)) return;
        this.setTransientStatus(event.status, "info");
        return;
      case "runtime_warning":
      case "policy_warning":
        if (!this.isActiveRun(event.run)) return;
        this.addStatus(event.warning, "warning");
        return;
      case "thinking_changed":
        this.state.thinking = event.level;
        this.touch();
        return;
    }
  }

  private handleMessageStart(event: Extract<SubagentBackendEvent, { type: "message_started" }>): void {
    const accumulator = this.getActiveRunAccumulator(event.run);
    if (!accumulator) return;
    const { message } = event;
    this.clearReturnCandidate();
    if (message.role === "user") {
      try {
        this.options.onPromptDelivered?.(message.fullTextFingerprint ?? promptFingerprint(message.text));
      } catch (error) {
        this.addStatus(`Could not persist delivered prompt state: ${boundedError(error).message}`, "warning");
      }
      if (message.truncated) this.reportRunTruncation(accumulator);
      return;
    }
    const item: AssistantItem = {
      kind: "assistant",
      text: boundedTranscriptText(message.text),
      thinking: boundedTranscriptText(message.thinking),
      streaming: true,
    };
    accumulator.activeAssistant = item;
    this.appendItem(item);
    if (message.truncated) this.reportRunTruncation(accumulator);
    this.state.phase = "Streaming response…";
    this.touch();
  }

  private handleMessageUpdate(event: Extract<SubagentBackendEvent, { type: "message_delta" }>): void {
    const accumulator = this.getActiveRunAccumulator(event.run);
    if (!accumulator) return;
    this.clearReturnCandidate();
    if (!accumulator.activeAssistant) {
      accumulator.activeAssistant = { kind: "assistant", text: "", thinking: "", streaming: true };
      this.appendItem(accumulator.activeAssistant);
    }
    if (event.textDelta) {
      accumulator.activeAssistant.text = boundedTranscriptText(accumulator.activeAssistant.text + event.textDelta);
      this.state.phase = "Streaming response…";
    } else if (event.thinkingDelta) {
      accumulator.activeAssistant.thinking = boundedTranscriptText(
        accumulator.activeAssistant.thinking + event.thinkingDelta,
      );
      this.state.phase = "Thinking…";
    } else if (event.toolCallStarted) {
      const tool = event.toolName ?? event.toolCallId;
      this.state.phase = tool ? `Preparing ${tool}…` : "Preparing tool call…";
    }
    if (event.truncated) this.reportRunTruncation(accumulator);
    this.trimTranscript();
    this.touch(true);
  }

  private handleMessageEnd(event: Extract<SubagentBackendEvent, { type: "message_completed" }>): void {
    const accumulator = this.getActiveRunAccumulator(event.run);
    if (!accumulator) return;
    const { message } = event;
    const item: AssistantItem = accumulator.activeAssistant ?? {
      kind: "assistant",
      text: "",
      thinking: "",
      streaming: false,
    };
    if (!this.state.items.includes(item)) this.appendItem(item);
    item.text = boundedTranscriptText(message.text);
    item.thinking = boundedTranscriptText(message.thinking);
    item.streaming = false;
    item.stopReason = message.stopReason;
    item.errorMessage = message.errorMessage ? boundedError(message.errorMessage).message : undefined;
    accumulator.activeAssistant = undefined;
    this.addUsage(message.usage, true);
    accumulator.assistantText = message.text;
    accumulator.assistantStopReason = message.stopReason;
    accumulator.hadAssistant = true;
    this.trimTranscript();
    if (message.truncated) this.reportRunTruncation(accumulator);
    this.clearReturnCandidate();
    if (message.stopReason === "error") {
      accumulator.failure = boundedError(item.errorMessage || "Subagent response failed");
      this.state.phase = "Response failed";
    } else if (message.stopReason === "aborted") {
      accumulator.failure = new Error("Subagent response aborted");
      this.state.phase = "Response aborted";
    } else this.state.phase = "Finalizing turn…";
    this.touch();
  }

  private handleToolStart(event: Extract<SubagentBackendEvent, { type: "tool_started" }>): void {
    const accumulator = this.getActiveRunAccumulator(event.run);
    if (!accumulator) return;
    const item: ToolItem = {
      kind: "tool",
      toolCallId: event.toolCallId,
      name: event.name,
      args: event.args,
      output: "",
      status: "running",
    };
    accumulator.toolsById.set(event.toolCallId, item);
    this.appendItem(item);
    if (event.truncated) this.reportRunTruncation(accumulator);
    this.state.phase = `Running ${event.name}…`;
    this.touch();
  }

  private handleToolUpdate(event: Extract<SubagentBackendEvent, { type: "tool_updated" }>): void {
    const accumulator = this.getActiveRunAccumulator(event.run);
    const item = accumulator?.toolsById.get(event.toolCallId);
    if (!accumulator || !item) return;
    if (event.output) item.output = event.output.slice(-MAX_TOOL_OUTPUT_CHARS);
    if (event.truncated) this.reportRunTruncation(accumulator);
    this.trimTranscript();
    this.touch(true);
  }

  private handleToolEnd(event: Extract<SubagentBackendEvent, { type: "tool_completed" }>): void {
    const accumulator = this.getActiveRunAccumulator(event.run);
    const item = accumulator?.toolsById.get(event.toolCallId);
    if (!accumulator || !item) return;
    if (event.output) item.output = event.output.slice(-MAX_TOOL_OUTPUT_CHARS);
    item.status = event.isError ? "error" : "done";
    accumulator.toolsById.delete(event.toolCallId);
    if (event.truncated) this.reportRunTruncation(accumulator);
    this.trimTranscript();
    this.state.phase = event.isError ? `${item.name} failed` : "Streaming response…";
    this.touch();
  }

  private addUsage(usage: SubagentUsage | undefined, countTurn: boolean, includeInPrompt = true): void {
    if (!usage) return;
    const providerReported = usage.cost?.totalFromProvider === true;
    this.state.usage.cost.totalFromProvider = this.state.usage.cost.totalFromProvider !== false && providerReported;
    if (includeInPrompt) {
      this.usageParts++;
      if (!providerReported) this.estimatedCostParts++;
    }
    if (countTurn) this.state.usage.turns++;
    const totals = includeInPrompt ? [this.state.usage, this.promptUsage] : [this.state.usage];
    for (const total of totals) {
      for (const field of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const) {
        total[field] += usage[field] ?? 0;
      }
      if (usage.reasoningTokens !== undefined)
        total.reasoningTokens = (total.reasoningTokens ?? 0) + usage.reasoningTokens;
      for (const field of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) {
        total.cost[field] += usage.cost?.[field] ?? 0;
      }
    }
  }

  private async refreshStats(): Promise<void> {
    const sequence = this.settlementSequence;
    try {
      const stats = this.backend.capabilities.usage ? await this.backend.getSessionStats() : undefined;
      const state = await this.backend.getState();
      if (this.stopping || this.activeRun || this.commandPending || sequence !== this.settlementSequence) return;
      if (stats) this.state.stats = stats;
      this.applyBackendState(state);
      this.touch();
    } catch (error) {
      if (!this.stopping) this.addStatus(boundedError(error).message, "error");
    }
  }

  private async handleExtensionUi(request: SubagentExtensionUiRequest): Promise<void> {
    try {
      if (request.truncated) this.addStatus("Subagent extension UI request was truncated for panel state.", "warning");
      const panel = this.latestPanelAttachment();
      const ui = panel?.ctx.ui ?? this.ctx.ui;
      switch (request.method) {
        case "select":
          this.respondValue(
            request.id,
            await ui.select(
              request.title,
              [...request.options],
              request.timeout ? { timeout: request.timeout } : undefined,
            ),
          );
          return;
        case "confirm":
          this.backend.respondToExtensionUI({
            id: request.id,
            confirmed: await ui.confirm(
              request.title,
              request.message,
              request.timeout ? { timeout: request.timeout } : undefined,
            ),
          });
          return;
        case "input":
          this.respondValue(
            request.id,
            await ui.input(
              request.title,
              request.placeholder,
              request.timeout ? { timeout: request.timeout } : undefined,
            ),
          );
          return;
        case "editor":
          this.respondValue(request.id, await ui.editor(request.title, request.prefill));
          return;
        case "notify":
          this.addStatus(
            request.message,
            request.notifyType === "error" ? "error" : request.notifyType === "warning" ? "warning" : "info",
          );
          return;
        case "setStatus":
          if (request.statusText) this.state.extensionStatuses.set(request.statusKey, request.statusText);
          else this.state.extensionStatuses.delete(request.statusKey);
          this.touch();
          return;
        case "setWidget":
          if (request.widgetLines) this.state.extensionWidgets.set(request.widgetKey, [...request.widgetLines]);
          else this.state.extensionWidgets.delete(request.widgetKey);
          this.touch();
          return;
        case "set_editor_text":
          if (panel) panel.setInput(request.text);
          else ui.setEditorText(request.text);
          return;
        case "setTitle":
          return;
      }
    } catch (error) {
      if (!this.stopping) this.addStatus(`Subagent extension UI failed: ${boundedError(error).message}`, "error");
    }
  }

  private respondValue(id: string, value: string | undefined): void {
    const response: SubagentExtensionUiResponse = value === undefined ? { id, cancelled: true } : { id, value };
    this.backend.respondToExtensionUI(response);
  }

  /** Show validated tool details without changing the saved model transcript. */
  private appendReport(report: SubagentReport): void {
    this.appendItem({
      kind: "assistant",
      text: boundedTranscriptText(report.result ?? report.summary),
      thinking: "",
      streaming: false,
      stopReason: report.outcome === "completed" ? "stop" : "error",
      ...(report.outcome === "completed" ? {} : { errorMessage: `Subagent report: ${report.outcome}` }),
    });
  }

  private appendItem(item: TranscriptItem): void {
    this.state.items.push(item);
    this.trimTranscript();
  }

  private trimTranscript(): void {
    const itemChars = (item: TranscriptItem): number => {
      if (item.kind === "assistant") return item.text.length + item.thinking.length + (item.errorMessage?.length ?? 0);
      if (item.kind === "tool") return item.args.length + item.output.length;
      return item.text.length;
    };
    let total = this.state.items.reduce((sum, item) => sum + itemChars(item), 0);
    const protectedItems = new Set<TranscriptItem>(
      [...this.runAccumulators.values()].flatMap((value) => (value.activeAssistant ? [value.activeAssistant] : [])),
    );
    while (
      this.state.items.length > 1 &&
      (this.state.items.length > MAX_SUBAGENT_TRANSCRIPT_ITEMS || total > MAX_SUBAGENT_TRANSCRIPT_TOTAL_CHARS)
    ) {
      const index = this.state.items.findIndex((item) => !protectedItems.has(item));
      if (index < 0) break;
      const [removed] = this.state.items.splice(index, 1);
      if (!removed) break;
      total -= itemChars(removed);
      this.state.omittedItems++;
    }
  }

  private addStatus(text: string, level: SubagentStatusLevel): void {
    this.appendItem({ kind: "status", text: boundedTranscriptText(text), level });
    this.touch();
  }

  private clearRefreshTimer(): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = undefined;
  }

  private touch(throttled = false): void {
    const idle = this.state.connected && !this.state.busy;
    this.state.controls.model =
      idle && this.backend.capabilities.modelControls && this.backendControlAvailability.model;
    this.state.controls.thinking =
      idle && this.backend.capabilities.thinkingControls && this.backendControlAvailability.thinking;
    this.state.revision++;
    if (!throttled) {
      this.clearRefreshTimer();
      for (const refresh of this.refreshCallbacks) refresh();
    } else if (!this.refreshTimer) {
      this.refreshTimer = setTimeout(() => {
        this.refreshTimer = undefined;
        for (const refresh of this.refreshCallbacks) refresh();
      }, 16);
    }
  }
}
