import type { ChildProcess } from "node:child_process";
import type { Usage } from "@earendil-works/pi-ai";
import type { SubagentReport } from "./report.ts";

/** The runtime that owns a subagent session. */
export type SubagentRuntime = "pi";

export type SubagentThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type SubagentBackendCapability =
  | "extension-ui"
  | "steering"
  | "queued-follow-up"
  | "settled-follow-up"
  | "model-controls"
  | "thinking-controls"
  | "session-history"
  | "session-file"
  | "usage"
  | "tool-output";

export interface SubagentBackendCapabilities {
  readonly extensionUi: boolean;
  /** Send steering text while the current run is active. */
  readonly steering: boolean;
  /** Queue a follow-up while the current run is active. */
  readonly queuedFollowUp: boolean;
  /** Send a normal follow-up after an observed run settles. */
  readonly settledFollowUp: boolean;
  readonly modelControls: boolean;
  readonly thinkingControls: boolean;
  readonly sessionHistory: boolean;
  readonly sessionFile: boolean;
  readonly usage: boolean;
  readonly toolOutput: boolean;
}

export interface SubagentBackendConnection {
  readonly runtime: SubagentRuntime;
  readonly id: string;
}

export interface SubagentRun {
  readonly id: string;
  readonly runtime: SubagentRuntime;
}

export interface SubagentModel {
  readonly provider: string;
  readonly id: string;
  readonly name?: string;
  readonly contextWindow?: number;
  readonly reasoning?: boolean;
}

/** Omitted usage values are unknown. A reported zero stays zero. */
export interface SubagentUsage {
  readonly input?: number;
  readonly output?: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
  readonly totalTokens?: number;
  readonly reasoningTokens?: number;
  readonly cost?: Partial<Usage["cost"]>;
}

export interface SubagentArtifact {
  readonly id: string;
  readonly name: string;
  readonly path?: string;
  readonly url?: string;
  readonly sizeBytes?: number;
  readonly updatedAt?: string;
}

/** Bounded repository provenance for the expanded subagent panel. */
export interface SubagentRepositoryDetails {
  readonly url: string;
  readonly startingRef?: string;
}

/**
 * Backend-neutral expanded-panel data. Adapters must sanitize and bound this
 * data before they return it. Omitted values are not available for a runtime.
 */
export interface SubagentBackendPanelDetails {
  readonly agent?: { readonly id: string };
  readonly run?: { readonly id: string };
  readonly repositories?: readonly SubagentRepositoryDetails[];
  readonly artifacts?: readonly SubagentArtifact[];
  readonly runtimeWarnings?: readonly string[];
  readonly policyWarnings?: readonly string[];
}

/** Runtime-specific availability for controls that the shared panel can render. */
export interface SubagentBackendControlAvailability {
  readonly model?: boolean;
  readonly thinking?: boolean;
}

export interface SubagentBackendState {
  readonly connection: SubagentBackendConnection;
  readonly run?: SubagentRun;
  /** Optional bounded data for the panel details view. */
  readonly details?: SubagentBackendPanelDetails;
  /** Optional selected-model control availability. */
  readonly controlAvailability?: SubagentBackendControlAvailability;
  readonly model?: SubagentModel;
  readonly thinkingLevel: SubagentThinkingLevel;
  readonly isStreaming: boolean;
  readonly isCompacting: boolean;
  readonly sessionFile?: string;
}

export interface SubagentSessionStats {
  readonly contextUsage?: {
    readonly tokens: number | null;
    readonly contextWindow: number;
  };
}

export type SubagentPromptRequestResult =
  | { readonly run: SubagentRun; readonly handledWithoutRun?: false }
  | { readonly handledWithoutRun: true; readonly run?: never };

/** Text removed from a backend queue before an interrupt. */
export interface SubagentClearedQueue {
  readonly steering: readonly string[];
  readonly followUp: readonly string[];
  /** The adapter reduced this queue to its documented payload limit. */
  readonly truncated?: true;
}

export const MAX_AUTHORITATIVE_COMPLETION_BYTES = 1_024 * 1_024;
export const AUTHORITATIVE_COMPLETION_TRUNCATION_NOTICE =
  "\n\n[Full response is limited to 1 MiB. Open the subagent session for the remaining content.]";
export function capAuthoritativeCompletionText(text: string): { readonly text: string; readonly truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= MAX_AUTHORITATIVE_COMPLETION_BYTES) return { text, truncated: false };
  const contentBytes =
    MAX_AUTHORITATIVE_COMPLETION_BYTES - Buffer.byteLength(AUTHORITATIVE_COMPLETION_TRUNCATION_NOTICE, "utf8");
  let usedBytes = 0;
  let end = 0;
  for (const character of text) {
    const characterBytes = Buffer.byteLength(character, "utf8");
    if (usedBytes + characterBytes > contentBytes) break;
    usedBytes += characterBytes;
    end += character.length;
  }
  return { text: `${text.slice(0, end)}${AUTHORITATIVE_COMPLETION_TRUNCATION_NOTICE}`, truncated: true };
}

export interface SubagentPromptCompletion {
  readonly report?: SubagentReport;
  readonly text: string;
  readonly usage: SubagentUsage;
  readonly responseProduced: boolean;
  readonly handledWithoutAgent: boolean;
  readonly stopReason?: string;
  /** Bounded metadata only. Artifact content is never downloaded here. */
  readonly artifacts?: readonly SubagentArtifact[];
  /** Bounded policy warnings that apply to this completed run. */
  readonly policyWarnings?: readonly string[];
  /** Bounded runtime warnings, such as a dirty repository worktree. */
  readonly runtimeWarnings?: readonly string[];
  /** The retained completion reached its content cap. */
  readonly truncated?: true;
}

/** This is final response data outside the bounded event telemetry channel. */
export interface SubagentRunCompletion {
  readonly report?: SubagentReport;
  /** This text has no more than MAX_AUTHORITATIVE_COMPLETION_BYTES UTF-8 bytes. */
  readonly text: string;
  readonly responseProduced: boolean;
  readonly stopReason?: string;
  readonly errorMessage?: string;
  /** Reported run usage. Omitted fields remain unknown. */
  readonly usage?: SubagentUsage;
  /** Valid authoritative duration reported by the backend for this run. */
  readonly durationMs?: number;
  /** Bounded metadata only. Artifact content is never downloaded here. */
  readonly artifacts?: readonly SubagentArtifact[];
  /** Bounded policy warnings that apply to this completed run. */
  readonly policyWarnings?: readonly string[];
  /** Bounded runtime warnings, such as a dirty repository worktree. */
  readonly runtimeWarnings?: readonly string[];
  /** The subagent session has response content beyond text. */
  readonly truncated?: true;
}

export interface SubagentUserMessage {
  readonly role: "user";
  readonly text: string;
  /** SHA-256 of the full delivered text before event normalization truncates it. */
  readonly fullTextFingerprint?: string;
  readonly truncated?: true;
}

export interface SubagentAssistantMessage {
  readonly role: "assistant";
  readonly text: string;
  readonly thinking: string;
  readonly stopReason?: string;
  readonly errorMessage?: string;
  readonly usage?: SubagentUsage;
  readonly truncated?: true;
}

/** A saved report result. A rejected result has no report and cannot supply return text. */
export interface SubagentReportMessage {
  readonly role: "report";
  readonly report?: SubagentReport;
  readonly errorMessage?: string;
}

export type SubagentHistoryMessage = SubagentUserMessage | SubagentAssistantMessage | SubagentReportMessage;

export type SubagentUiPromptKind = "select" | "confirm" | "input" | "editor" | "custom";

export type SubagentExtensionUiRequest = (
  | {
      readonly method: "select";
      readonly id: string;
      readonly title: string;
      readonly options: readonly string[];
      readonly timeout?: number;
    }
  | {
      readonly method: "confirm";
      readonly id: string;
      readonly title: string;
      readonly message: string;
      readonly timeout?: number;
    }
  | {
      readonly method: "input";
      readonly id: string;
      readonly title: string;
      readonly placeholder?: string;
      readonly timeout?: number;
    }
  | { readonly method: "editor"; readonly id: string; readonly title: string; readonly prefill?: string }
  | { readonly method: "notify"; readonly message: string; readonly notifyType?: "info" | "warning" | "error" }
  | { readonly method: "setStatus"; readonly statusKey: string; readonly statusText?: string }
  | { readonly method: "setWidget"; readonly widgetKey: string; readonly widgetLines?: readonly string[] }
  | { readonly method: "set_editor_text"; readonly text: string }
  | { readonly method: "setTitle" }
) & {
  /** The adapter reduced this request to its documented UI payload limit. */
  readonly truncated?: true;
};

export type SubagentExtensionUiResponse =
  | { readonly id: string; readonly value: string }
  | { readonly id: string; readonly cancelled: true }
  | { readonly id: string; readonly confirmed: boolean };

export type SubagentBackendEvent =
  | { readonly type: "run_started"; readonly run: SubagentRun }
  | { readonly type: "run_ended"; readonly run: SubagentRun; readonly willRetry: boolean }
  | { readonly type: "run_settled"; readonly run: SubagentRun; readonly aborted?: boolean }
  | {
      readonly type: "message_started";
      readonly run: SubagentRun;
      readonly message: SubagentUserMessage | SubagentAssistantMessage;
    }
  | {
      readonly type: "message_delta";
      readonly run: SubagentRun;
      readonly textDelta?: string;
      readonly thinkingDelta?: string;
      readonly toolCallStarted?: true;
      readonly toolCallId?: string;
      readonly toolName?: string;
      readonly truncated?: true;
    }
  | { readonly type: "message_completed"; readonly run: SubagentRun; readonly message: SubagentAssistantMessage }
  | { readonly type: "turn_completed"; readonly run: SubagentRun }
  | {
      readonly type: "tool_started";
      readonly run: SubagentRun;
      readonly toolCallId: string;
      readonly name: string;
      readonly args: string;
      readonly truncated?: true;
    }
  | {
      readonly type: "tool_updated";
      readonly run: SubagentRun;
      readonly toolCallId: string;
      readonly output: string;
      readonly truncated?: true;
    }
  | {
      readonly type: "tool_completed";
      readonly run: SubagentRun;
      readonly toolCallId: string;
      readonly output: string;
      readonly isError: boolean;
      readonly truncated?: true;
    }
  | { readonly type: "queue_changed"; readonly run: SubagentRun; readonly steering: number; readonly followUp: number }
  | {
      readonly type: "compaction_started";
      readonly run: SubagentRun;
      readonly reason: string;
      readonly truncated?: true;
    }
  | {
      readonly type: "compaction_completed";
      readonly run: SubagentRun;
      readonly usage?: SubagentUsage;
      readonly errorMessage?: string;
      readonly aborted: boolean;
      readonly willRetry: boolean;
      readonly tokensBefore: number;
      readonly estimatedTokensAfter: number;
      readonly truncated?: true;
    }
  | {
      readonly type: "retry_started";
      readonly run: SubagentRun;
      readonly attempt: number;
      readonly maxAttempts: number;
      readonly delayMs: number;
      readonly errorMessage: string;
      readonly truncated?: true;
    }
  | {
      readonly type: "retry_completed";
      readonly run: SubagentRun;
      readonly success: boolean;
      readonly finalError?: string;
      readonly truncated?: true;
    }
  | {
      readonly type: "summary_retry_scheduled";
      readonly run: SubagentRun;
      readonly errorMessage?: string;
      readonly truncated?: true;
    }
  | { readonly type: "summary_retry_started"; readonly run: SubagentRun }
  | { readonly type: "summary_retry_completed"; readonly run: SubagentRun }
  | {
      readonly type: "extension_error";
      readonly run?: SubagentRun;
      readonly extensionPath?: string;
      readonly error: string;
      readonly truncated?: true;
    }
  | { readonly type: "usage_update"; readonly run: SubagentRun; readonly usage: SubagentUsage }
  | { readonly type: "cache_warmed"; readonly run?: SubagentRun; readonly usage: SubagentUsage }
  | { readonly type: "status_update"; readonly run: SubagentRun; readonly status: string; readonly truncated?: true }
  | { readonly type: "runtime_warning"; readonly run: SubagentRun; readonly warning: string; readonly truncated?: true }
  | { readonly type: "policy_warning"; readonly run: SubagentRun; readonly warning: string; readonly truncated?: true }
  | { readonly type: "thinking_changed"; readonly level: SubagentThinkingLevel }
  | {
      readonly type: "ui_prompt_start";
      readonly run?: SubagentRun;
      readonly kind: SubagentUiPromptKind;
      readonly title?: string;
      readonly truncated?: true;
    }
  | {
      readonly type: "ui_prompt_end";
      readonly run?: SubagentRun;
      readonly kind: SubagentUiPromptKind;
      readonly title?: string;
      readonly truncated?: true;
    }
  | { readonly type: "extension_ui_request"; readonly run?: SubagentRun; readonly request: SubagentExtensionUiRequest };

export interface SubagentBackendExit {
  readonly description?: string;
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly diagnostics: string;
  readonly intentional: boolean;
}

export type SubagentProcessEnvironment = Readonly<Record<string, string | undefined>>;

export interface SubagentProcessInvocation {
  readonly command: string;
  readonly args: readonly string[];
}

/** Host-only process binding. Never persist this callback or expose it as a tool argument. */
export type SubagentProcessObserver = (child: ChildProcess) => Promise<void> | void;

export interface SubagentModelUsageRecord {
  readonly kind: string;
  readonly provider: string;
  readonly model: string;
  readonly usage: Usage;
}

export interface SubagentBackendOptions {
  readonly cwd: string;
  readonly args: readonly string[];
  /** Optional Pi child-process environment. Omitted values keep the inherited environment. */
  readonly env?: SubagentProcessEnvironment;
  /** Optional complete spawn invocation for a Pi child process. */
  readonly invocation?: SubagentProcessInvocation;
  /** Awaited after native handlers are installed and before the first RPC command. */
  readonly onProcess?: SubagentProcessObserver;
  /** Live model usage only. Do not send this to the controller or model. */
  readonly onUsage?: (record: SubagentModelUsageRecord) => void;
  readonly onEvent: (event: SubagentBackendEvent) => void;
  readonly onExit: (details: SubagentBackendExit) => void;
}

export interface SubagentBackend {
  readonly runtime: SubagentRuntime;
  readonly displayName: string;
  readonly capabilities: SubagentBackendCapabilities;
  start(): Promise<void>;
  stop(): Promise<void>;
  getDiagnostics(): string;
  prompt(message: string, signal?: AbortSignal): Promise<SubagentPromptRequestResult>;
  steer(message: string): Promise<void>;
  followUp(message: string, signal?: AbortSignal): Promise<SubagentPromptRequestResult>;
  /** Clear queued messages before an interrupt when the backend supports it. */
  clearQueue?(): Promise<SubagentClearedQueue | undefined>;
  abort(): Promise<void>;
  getState(): Promise<SubagentBackendState>;
  getRunCompletion?(run: SubagentRun): Promise<SubagentRunCompletion | undefined>;
  getHistory(): Promise<readonly SubagentHistoryMessage[]>;
  getSessionStats(): Promise<SubagentSessionStats>;
  getAvailableModels(): Promise<readonly SubagentModel[]>;
  setModel(provider: string, modelId: string): Promise<SubagentModel>;
  cycleModel(): Promise<{ readonly model: SubagentModel; readonly thinkingLevel: SubagentThinkingLevel } | null>;
  setThinkingLevel(level: SubagentThinkingLevel): Promise<void>;
  cycleThinkingLevel(): Promise<{ readonly level: SubagentThinkingLevel } | null>;
  respondToExtensionUI(response: SubagentExtensionUiResponse): void;
}

export type SubagentBackendFactory = (options: SubagentBackendOptions) => SubagentBackend;

export type SubagentBackendErrorCode = "MODEL_UNAVAILABLE" | "BUSY" | "CANCELLED" | "BACKEND_FAILED";

export class SubagentBackendError extends Error {
  readonly code: SubagentBackendErrorCode;
  readonly runtime: SubagentRuntime;

  constructor(code: SubagentBackendErrorCode, message: string, runtime: SubagentRuntime) {
    super(message);
    this.name = "SubagentBackendError";
    this.code = code;
    this.runtime = runtime;
  }
}
