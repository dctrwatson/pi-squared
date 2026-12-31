import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { SubagentActivity, type SubagentActivityQuery, type SubagentActivitySnapshot } from "./activity.ts";
import type {
  SubagentBackendFactory,
  SubagentModelUsageRecord,
  SubagentProcessEnvironment,
  SubagentProcessInvocation,
  SubagentProcessObserver,
  SubagentRun,
  SubagentRuntime,
} from "./backend.ts";
import { capAuthoritativeCompletionText, MAX_AUTHORITATIVE_COMPLETION_BYTES } from "./backend.ts";
import { createSubagentBackend } from "./backend-factory.ts";
import { type ActiveSubagentBlocker, parseStoredSubagentBlocker, parseSubagentBlockerResponse } from "./blockers.ts";
import {
  promptFingerprint,
  type SubagentPromptAttribution,
  type SubagentPromptCompletion,
  type SubagentPromptDispatch,
  type SubagentPromptSource,
  SubagentSessionController,
} from "./controller.ts";
import {
  createActiveTurnForkSnapshot,
  ForkSourceValidationError,
  type ModelForkContext,
  validateForkSourceFile,
} from "./fork.ts";
import {
  buildSubagentProcessArgs,
  normalizePersonaContextRequirements,
  SUBAGENT_LIFETIMES,
  type SubagentContextMode,
  type SubagentLifetime,
  type SubagentPersona,
  type SubagentScopedModel,
  type SubagentThinkingLevel,
} from "./personas.ts";
import { isSubagentReport, type SubagentReport, subagentReportReference } from "./report.ts";
import { runSubagentDialog } from "./ui.ts";

const REGISTRY_ENTRY_TYPE = "persistent-subagents";
export const SUBAGENT_REGISTRY_TOOL_DETAILS_KEY = "persistentSubagentRegistry";
const LEGACY_REGISTRY_VERSION = 1;
const PI_REGISTRY_VERSION = 2;
export const SUBAGENT_REGISTRY_VERSION = 3;
const PROMPT_ATTRIBUTION_VERSION = 1;
export const MAX_CONCURRENT_SUBAGENTS = 4;
export const MAX_SUBAGENT_WAIT_TIMEOUT_MS = 2_147_483_647;
export const MAX_RETAINED_SUBAGENTS = 20;
/** @deprecated Use MAX_CONCURRENT_SUBAGENTS. */
export const MAX_PERSISTENT_SUBAGENTS = MAX_CONCURRENT_SUBAGENTS;
export const MAX_RETAINED_STOPPED_SUBAGENTS = 20;
const MAX_PURPOSE_CHARS = 240;
const LAUNCH_APPROVAL_TIMEOUT_MS = 30_000;
const SUBAGENT_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const THINKING_LEVELS = new Set<SubagentThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const LIFETIMES = new Set<SubagentLifetime>(SUBAGENT_LIFETIMES);
// Keep this conversion for old registry entries, including inactive branches.
// New personas and records use model and thinking.
const LEGACY_PROFILE_DEFAULTS = {
  fast: { model: "gpt-6-luna", thinking: "high" },
  balanced: { model: "gpt-6.1-sol", thinking: "xhigh" },
  deep: { model: "gpt-6-astra", thinking: "xhigh" },
} as const;

function legacyModelDefaults(value: unknown): { model: string; thinking: SubagentThinkingLevel } | undefined {
  if (typeof value !== "string" || !Object.hasOwn(LEGACY_PROFILE_DEFAULTS, value)) return undefined;
  const defaults = LEGACY_PROFILE_DEFAULTS[value as keyof typeof LEGACY_PROFILE_DEFAULTS];
  return { ...defaults, model: `openai-codex/${defaults.model}` };
}

export type PersistentSubagentStatus =
  | "dormant"
  | "starting"
  | "idle"
  | "running"
  | "blocked"
  | "error"
  | "stopping"
  | "stopped";
export type StoredSubagentLocalLifecycle = "available" | "unavailable" | "stopped";
export interface PersistentSubagentSummary {
  id: string;
  name: string;
  runtime: SubagentRuntime;
  purpose: string;
  persona?: string;
  lifetime: SubagentLifetime;
  blocker?: ActiveSubagentBlocker;
  status: PersistentSubagentStatus;
  model?: string;
  thinking?: SubagentThinkingLevel;
  sessionFile?: string;
  runId?: string;
  createdAt: number;
  lastActiveAt: number;
}

/** A bounded, display-only target declaration. It does not grant authority. */
export interface SubagentTargetContract {
  readonly targets: readonly string[];
}

export interface CreatePersistentSubagentOptions {
  name?: string;
  purpose: string;
  persona?: SubagentPersona;
  lifetime?: SubagentLifetime;
  mode: SubagentContextMode;
  parentSessionFile?: string;
  skills?: readonly string[];
  targetContract?: SubagentTargetContract;
  model?: string;
  thinking?: SubagentThinkingLevel;
}

export interface SubagentPromptRecovery extends SubagentPromptDispatch {
  runId?: string;
  sessionFile?: string;
  sessionReport?: string;
}

/** Transient tool-request data for launch policy checks. It does not grant authority. */
export interface SubagentLaunchRequestContext {
  readonly action: "create" | "prompt";
  /** Exact tool input, before prompt formatting; absent when no context was supplied. */
  readonly context?: string;
  readonly toolCallId: string;
}

export interface PromptPersistentSubagentOptions {
  /** Not saved in registry records, run snapshots, or process settings. */
  requestContext?: SubagentLaunchRequestContext;
  signal?: AbortSignal;
  source?: SubagentPromptSource;
  onStateChange?: (summary: PersistentSubagentSummary) => void;
  parentContextProvided?: boolean;
  recovery?: SubagentPromptRecovery;
}

export interface StoredSubagentBase {
  id: string;
  name: string;
  runtime: SubagentRuntime;
  purpose: string;
  persona?: SubagentPersona;
  lifetime: SubagentLifetime;
  mode: SubagentContextMode;
  cwd: string;
  createdAt: number;
  lastActiveAt: number;
  localLifecycle: StoredSubagentLocalLifecycle;
  parentContextProvided?: boolean;
  activeBlocker?: ActiveSubagentBlocker;
}

export interface StoredPiSubagent extends StoredSubagentBase {
  runtime: "pi";
  selectedSkillPaths: string[];
  readonly targetContract?: SubagentTargetContract;
  parentSessionFile?: string;
  sessionFile?: string;
  sessionDir: string;
  model?: string;
  thinking: SubagentThinkingLevel;
  lastRunId?: string;
  promptAttributionsRef?: string;
  scopedModels: SubagentScopedModel[];
}

export type StoredSubagent = StoredPiSubagent;

type DeepReadonly<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends object
    ? { readonly [Key in keyof T]: DeepReadonly<T[Key]> }
    : T;

/** Compact, display-only host metadata for a persona. It does not grant resources. */
export interface SubagentPersonaMetadata {
  readonly skills?: readonly string[];
  readonly tools?: readonly string[];
}

/** Input for the optional Pi child-process launch policy. */
export interface SubagentPiLaunchPolicyInput {
  /** Present only for the tool request that requires this controller launch. */
  readonly requestContext?: SubagentLaunchRequestContext;
  /** Native run cancellation and approval timeout. Never saved or passed to a backend. */
  readonly signal?: AbortSignal;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: SubagentProcessEnvironment;
}

/** Complete process configuration returned by the Pi launch policy. */
export interface SubagentPiLaunchPolicyResult extends Omit<SubagentPiLaunchPolicyInput, "requestContext" | "signal"> {
  /** When set, these command and arguments are passed to spawn exactly. */
  readonly invocation?: SubagentProcessInvocation;
  /** Host-only, nonpersisted binding to the actual native child before RPC dispatch. */
  readonly onProcess?: SubagentProcessObserver;
}

/**
 * Adjust each Pi child launch before backend construction. The stored record is
 * a frozen copy; returned process settings are never saved in the registry.
 */
export type SubagentPiLaunchPolicy = ((
  input: SubagentPiLaunchPolicyInput,
  context: ExtensionContext,
  stored: DeepReadonly<StoredPiSubagent>,
) => SubagentPiLaunchPolicyResult | Promise<SubagentPiLaunchPolicyResult>) & {
  /** Read local metadata for lastRunId. Interrupted runs can still have a live writer. */
  getResultMetadata?(
    stored: DeepReadonly<StoredPiSubagent>,
    state?: SubagentRunState,
  ):
    | {
        readonly liveUsage?: object;
        readonly report?: string;
        /** Display-safe JSON for this exact run, including automatic delivery. */
        readonly handoff?: object;
      }
    | undefined;
  /** Return bounded display metadata only; it does not authorize skills or tools. */
  getPersonaMetadata?(persona: DeepReadonly<SubagentPersona>): SubagentPersonaMetadata | undefined;
};

export interface SubagentRuntimeMetadata {
  readonly kind: "pi";
  readonly runId?: string;
  readonly resultRef?: { readonly kind: "pi-session"; readonly path: string };
  readonly liveUsage?: object;
  readonly report?: string;
  readonly handoff?: object;
}

export interface SubagentRunResult extends SubagentPromptCompletion {
  readonly report?: SubagentReport;
}

export interface PromptPersistentSubagentResult extends SubagentRunResult {
  runId: string;
  summary: PersistentSubagentSummary;
  metadata: SubagentRuntimeMetadata;
}

export type OpenPersistentSubagentResult =
  | { action: "return"; text: string; summary: PersistentSubagentSummary }
  | { action: "cancel" }
  | undefined;

export type SubagentRunState =
  | "starting"
  | "running"
  | "completed"
  | "failed"
  | "blocked"
  | "cancelled"
  | "interrupted";
export interface SubagentRunMessage {
  id: string;
  runId: string;
  text: string;
  status: "queued" | "delivered" | "undelivered";
  createdAt: number;
  updatedAt: number;
  error?: string;
}

export interface SubagentRunRecord {
  id: string;
  childId: string;
  source?: SubagentPromptSource;
  state: SubagentRunState;
  createdAt: number;
  updatedAt: number;
  result?: SubagentRunResult;
  metadata?: SubagentRuntimeMetadata;
  completionIssue?: "missing-report";
  error?: string;
  messages?: SubagentRunMessage[];
  resultRef?: { kind: "subagent-run"; path: string };
}

export interface SubagentWaitResult {
  runs: SubagentRunRecord[];
  timedOut: boolean;
}

export interface SubagentInspection {
  childId: string;
  name: string;
  purpose: string;
  runId?: string;
  state: SubagentRunState | PersistentSubagentStatus;
  activity?: SubagentActivitySnapshot;
  unavailableReason?: string;
  messages: { id: string; status: SubagentRunMessage["status"] }[];
  omittedMessages: number;
}

interface RunSnapshotReference {
  version: 1;
  sha256?: string;
  id: string;
  childId: string;
  path: string;
}

interface LegacyRegistrySnapshot {
  version: 1;
  ownerSessionId: string;
  subagents: StoredSubagent[];
}

interface ParsedRegistryMutation {
  version: 2 | 3;
  ownerSessionId: string;
  revision?: number;
  upserts: StoredSubagent[];
  removedIds: string[];
  runs?: RunSnapshotReference[];
}

interface RegistryMutation extends ParsedRegistryMutation {
  version: 3;
  revision: number;
}

interface RunOperation {
  id: string;
  abort: AbortController;
  cancelled: boolean;
  settling?: boolean;
  dispatchAccepted?: boolean;
  messageTail?: Promise<void>;
  task?: Promise<void>;
  cancellation?: Promise<SubagentRunRecord>;
}

interface RuntimePersistentSubagent {
  stored: StoredPiSubagent;
  controller?: SubagentSessionController;
  creatingController?: boolean;
  unsubscribe?: () => void;
  promptAttributions?: SubagentPromptAttribution[];
  contextPromptFingerprints?: Set<string>;
  observedSettlementRevision?: number;
  runSlotHeld?: boolean;
  operation?: RunOperation;
  /** Keep activity only for the latest run. It is not part of durable state. */
  activity?: { runId: string; backendRun?: SubagentRun; collector: SubagentActivity };
}

function terminalRun(run: SubagentRunRecord): boolean {
  return run.state !== "starting" && run.state !== "running";
}

// A bad annotation must not prevent a report from settling or leave no space for a report page.
function boundedHandoff(value: unknown): object | undefined {
  if (value === undefined) return undefined;
  try {
    const text = JSON.stringify(value);
    if (Buffer.byteLength(text) <= 6144) {
      const copy: unknown = JSON.parse(text);
      if (isRecord(copy)) return copy;
    }
  } catch {
    // The host supplied a value that cannot be saved as JSON.
  }
  return { unavailable: "invalid_or_oversized" };
}

export function runHandoff(run: SubagentRunRecord): object | undefined {
  return run.metadata?.runId === run.id && terminalRun(run) ? boundedHandoff(run.metadata.handoff) : undefined;
}

function copyRun(run: SubagentRunRecord): SubagentRunRecord {
  return structuredClone(run);
}

function parseRunReference(value: unknown): RunSnapshotReference | undefined {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    typeof value.id !== "string" ||
    !/^[A-Za-z0-9_-]+$/.test(value.id) ||
    typeof value.childId !== "string" ||
    typeof value.path !== "string"
  )
    return undefined;
  if (value.sha256 !== undefined && (typeof value.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(value.sha256)))
    return undefined;
  return {
    version: 1,
    id: value.id,
    childId: value.childId,
    path: value.path,
    ...(typeof value.sha256 === "string" ? { sha256: value.sha256 } : {}),
  };
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isSafeModelValue(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 && /^[^\u0000-\u001f\u007f]+$/.test(value);
}
const MAX_SUBAGENT_TARGETS = 20;
const MAX_SUBAGENT_TARGET_CHARS = 128;

/** Validate and freeze a generic target contract without assigning it authority. */
export function normalizeSubagentTargetContract(value: unknown): SubagentTargetContract | undefined {
  if (value === undefined) return undefined;
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 1 ||
    !Object.hasOwn(value, "targets") ||
    !Array.isArray(value.targets) ||
    value.targets.length > MAX_SUBAGENT_TARGETS
  ) {
    throw new Error("target_contract must contain at most 20 exact target strings");
  }
  const targets = Array.from(value.targets);
  if (
    targets.some(
      (target) =>
        typeof target !== "string" ||
        !target.trim() ||
        target.length > MAX_SUBAGENT_TARGET_CHARS ||
        /[\u0000-\u001f\u007f-\u009f]/.test(target),
    )
  ) {
    throw new Error("target_contract targets must be non-empty strings of at most 128 characters without controls");
  }
  return Object.freeze({ targets: Object.freeze(targets as string[]) });
}

export function normalizeSubagentPurpose(value: string): string {
  const purpose = value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!purpose) throw new Error("Subagent purpose is required");
  if (purpose.length <= MAX_PURPOSE_CHARS) return purpose;
  return `${purpose.slice(0, MAX_PURPOSE_CHARS - 1).trimEnd()}…`;
}

function clonePersona(persona: SubagentPersona | undefined): SubagentPersona | undefined {
  if (!persona) return undefined;
  return {
    name: persona.name,
    description: persona.description,
    systemPrompt: persona.systemPrompt,
    ...(typeof persona.contextRequirements === "string" && persona.contextRequirements.trim()
      ? { contextRequirements: normalizePersonaContextRequirements(persona.contextRequirements) }
      : {}),
    ...(isSafeModelValue(persona.model) && persona.model.trim() ? { model: persona.model.trim() } : {}),
    ...(persona.thinking && THINKING_LEVELS.has(persona.thinking) ? { thinking: persona.thinking } : {}),
    extensions: Array.isArray(persona.extensions)
      ? persona.extensions.filter((extension): extension is string => typeof extension === "string")
      : [],
    skills: Array.isArray(persona.skills)
      ? persona.skills.filter((skill): skill is string => typeof skill === "string")
      : [],
    filePath: persona.filePath,
  };
}

function cloneSubagentTargetContract(contract: SubagentTargetContract): SubagentTargetContract {
  return Object.freeze({ targets: Object.freeze([...contract.targets]) });
}

function deepFreeze<T>(value: T): DeepReadonly<T> {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value as DeepReadonly<T>;
}

function validatePiLaunchPolicyResult(value: unknown): SubagentPiLaunchPolicyResult {
  if (!isRecord(value)) throw new Error("Invalid Pi launch policy result: expected an object");
  for (const key of ["args", "cwd", "env"] as const) {
    if (!Object.hasOwn(value, key)) throw new Error(`Invalid Pi launch policy result: missing ${key}`);
  }
  const strings = (input: unknown, label: string): string[] => {
    if (!Array.isArray(input) || input.some((item) => typeof item !== "string" || item.includes("\0"))) {
      throw new Error(`Invalid Pi launch policy result: ${label} must be an array of strings without null characters`);
    }
    return [...input];
  };
  const text = (input: unknown, label: string): string => {
    if (typeof input !== "string" || !input || input.includes("\0")) {
      throw new Error(`Invalid Pi launch policy result: ${label} must be a non-empty string without null characters`);
    }
    return input;
  };
  if (!isRecord(value.env)) throw new Error("Invalid Pi launch policy result: env must be an object");
  const env: Record<string, string | undefined> = Object.create(null);
  for (const [key, item] of Object.entries(value.env)) {
    if (
      !key ||
      key.includes("=") ||
      key.includes("\0") ||
      (item !== undefined && (typeof item !== "string" || item.includes("\0")))
    ) {
      throw new Error("Invalid Pi launch policy result: env must contain valid string values");
    }
    env[key] = item as string | undefined;
  }
  let invocation: SubagentProcessInvocation | undefined;
  if (value.invocation !== undefined) {
    if (!isRecord(value.invocation)) throw new Error("Invalid Pi launch policy result: invocation must be an object");
    invocation = {
      command: text(value.invocation.command, "invocation.command"),
      args: strings(value.invocation.args, "invocation.args"),
    };
  }
  if (value.onProcess !== undefined && typeof value.onProcess !== "function") {
    throw new Error("Invalid Pi launch policy result: onProcess must be a function");
  }
  return {
    args: strings(value.args, "args"),
    cwd: text(value.cwd, "cwd"),
    env,
    ...(invocation ? { invocation } : {}),
    // The host supplies the callback. Validation checks its callable shape; RPC awaits its result.
    ...(value.onProcess ? { onProcess: value.onProcess as SubagentProcessObserver } : {}),
  };
}

function cloneStoredSubagent(stored: StoredSubagent): StoredPiSubagent {
  return {
    ...stored,
    ...(stored.persona ? { persona: clonePersona(stored.persona) } : {}),
    ...(stored.activeBlocker ? { activeBlocker: { ...stored.activeBlocker } } : {}),
    ...(stored.targetContract ? { targetContract: cloneSubagentTargetContract(stored.targetContract) } : {}),
    selectedSkillPaths: [...stored.selectedSkillPaths],
    scopedModels: stored.scopedModels.map((model) => ({ ...model })),
  };
}
function storedFingerprint(stored: StoredSubagent): string {
  return JSON.stringify(cloneStoredSubagent(stored));
}
function parseStoredPersona(value: unknown): SubagentPersona | undefined {
  if (
    !isRecord(value) ||
    typeof value.name !== "string" ||
    typeof value.description !== "string" ||
    typeof value.systemPrompt !== "string" ||
    typeof value.filePath !== "string" ||
    (value.model !== undefined && (!isSafeModelValue(value.model) || !value.model.trim())) ||
    (value.thinking !== undefined && !THINKING_LEVELS.has(value.thinking as SubagentThinkingLevel)) ||
    (value.contextRequirements !== undefined &&
      (typeof value.contextRequirements !== "string" || !value.contextRequirements.trim())) ||
    (value.runtime !== undefined && value.runtime !== "pi")
  )
    return undefined;
  return clonePersona({
    name: value.name,
    description: value.description,
    systemPrompt: value.systemPrompt,
    extensions: Array.isArray(value.extensions)
      ? value.extensions.filter((entry): entry is string => typeof entry === "string")
      : [],
    skills: Array.isArray(value.skills)
      ? value.skills.filter((entry): entry is string => typeof entry === "string")
      : [],
    ...(typeof value.contextRequirements === "string" ? { contextRequirements: value.contextRequirements } : {}),
    ...legacyModelDefaults(value.preferredProfile),
    ...(typeof value.model === "string" ? { model: value.model } : {}),
    ...(value.thinking !== undefined ? { thinking: value.thinking as SubagentThinkingLevel } : {}),
    filePath: value.filePath,
  });
}

function parseStoredBase(value: Record<string, unknown>): StoredSubagentBase | undefined {
  if (typeof value.id !== "string" || typeof value.name !== "string") return undefined;
  if (value.mode !== "fresh" && value.mode !== "fork") return undefined;
  if (typeof value.cwd !== "string") return undefined;
  if (typeof value.createdAt !== "number" || typeof value.lastActiveAt !== "number") return undefined;
  const persona = parseStoredPersona(value.persona);
  if (value.persona !== undefined && !persona) return undefined;
  const purpose = normalizeSubagentPurpose(
    typeof value.purpose === "string" && value.purpose.trim()
      ? value.purpose
      : (persona?.description ?? `Existing subagent ${value.name}; purpose was not recorded`),
  );
  const localLifecycle: StoredSubagentLocalLifecycle =
    value.localLifecycle === "available" || value.localLifecycle === "unavailable" || value.localLifecycle === "stopped"
      ? value.localLifecycle
      : value.stopped === true
        ? "stopped"
        : "available";
  const activeBlocker = parseStoredSubagentBlocker(value.activeBlocker);
  return {
    id: value.id,
    name: value.name,
    runtime: "pi",
    purpose,
    ...(persona ? { persona } : {}),
    lifetime:
      typeof value.lifetime === "string" && LIFETIMES.has(value.lifetime as SubagentLifetime)
        ? (value.lifetime as SubagentLifetime)
        : "persistent",
    mode: value.mode,
    cwd: value.cwd,
    createdAt: value.createdAt,
    lastActiveAt: value.lastActiveAt,
    localLifecycle,
    ...(value.parentContextProvided === true ? { parentContextProvided: true } : {}),
    ...(activeBlocker ? { activeBlocker } : {}),
  };
}

function parseStoredPiSubagent(value: Record<string, unknown>): StoredPiSubagent | undefined {
  const base = parseStoredBase(value);
  if (!base || typeof value.sessionDir !== "string") return undefined;
  if (typeof value.thinking !== "string" || !THINKING_LEVELS.has(value.thinking as SubagentThinkingLevel))
    return undefined;
  if (!Array.isArray(value.scopedModels)) return undefined;
  let targetContract: SubagentTargetContract | undefined;
  try {
    targetContract = normalizeSubagentTargetContract(value.targetContract);
  } catch {
    return undefined;
  }
  return {
    ...base,
    runtime: "pi",
    selectedSkillPaths: Array.isArray(value.selectedSkillPaths)
      ? [...new Set(value.selectedSkillPaths.filter((skill): skill is string => typeof skill === "string"))]
      : [],
    ...(targetContract ? { targetContract } : {}),
    ...(typeof value.parentSessionFile === "string" ? { parentSessionFile: value.parentSessionFile } : {}),
    ...(typeof value.sessionFile === "string" ? { sessionFile: value.sessionFile } : {}),
    ...(typeof value.lastRunId === "string" &&
    value.lastRunId.length <= 256 &&
    !/[\u0000-\u001f\u007f-\u009f]/.test(value.lastRunId)
      ? { lastRunId: value.lastRunId }
      : {}),
    sessionDir: value.sessionDir,
    ...(typeof value.promptAttributionsRef === "string" ? { promptAttributionsRef: value.promptAttributionsRef } : {}),
    ...(typeof value.model === "string" ? { model: value.model } : {}),
    thinking: value.thinking as SubagentThinkingLevel,
    scopedModels: value.scopedModels.filter(isRecord).flatMap((model) =>
      typeof model.provider === "string" && typeof model.id === "string"
        ? [
            {
              provider: model.provider,
              id: model.id,
              ...(typeof model.thinkingLevel === "string" &&
              THINKING_LEVELS.has(model.thinkingLevel as SubagentThinkingLevel)
                ? { thinkingLevel: model.thinkingLevel as SubagentThinkingLevel }
                : {}),
            },
          ]
        : [],
    ),
  };
}

function parseStoredSubagent(value: unknown): StoredSubagent | undefined {
  try {
    if (!isRecord(value) || (value.runtime !== undefined && value.runtime !== "pi")) return undefined;
    return parseStoredPiSubagent(value);
  } catch {
    return undefined;
  }
}
function parseLegacySnapshot(value: unknown): LegacyRegistrySnapshot | undefined {
  if (
    !isRecord(value) ||
    value.version !== LEGACY_REGISTRY_VERSION ||
    typeof value.ownerSessionId !== "string" ||
    !Array.isArray(value.subagents)
  )
    return undefined;
  return {
    version: LEGACY_REGISTRY_VERSION,
    ownerSessionId: value.ownerSessionId,
    subagents: value.subagents.flatMap((subagent) => {
      const parsed = parseStoredSubagent(subagent);
      return parsed ? [parsed] : [];
    }),
  };
}

function parseRegistryMutation(value: unknown): ParsedRegistryMutation | undefined {
  if (
    !isRecord(value) ||
    (value.version !== PI_REGISTRY_VERSION && value.version !== SUBAGENT_REGISTRY_VERSION) ||
    typeof value.ownerSessionId !== "string" ||
    !Array.isArray(value.upserts) ||
    !Array.isArray(value.removedIds)
  )
    return undefined;
  if (value.revision !== undefined && (!Number.isSafeInteger(value.revision) || (value.revision as number) < 1))
    return undefined;
  return {
    version: value.version,
    ownerSessionId: value.ownerSessionId,
    ...(typeof value.revision === "number" ? { revision: value.revision } : {}),
    upserts: value.upserts.flatMap((subagent) => {
      const parsed = parseStoredSubagent(subagent);
      return parsed ? [parsed] : [];
    }),
    removedIds: value.removedIds.filter((id): id is string => typeof id === "string"),
    runs: Array.isArray(value.runs)
      ? value.runs.flatMap((item) => {
          const reference = parseRunReference(item);
          return reference ? [reference] : [];
        })
      : [],
  };
}

function parsePromptAttributions(value: unknown): SubagentPromptAttribution[] {
  if (!isRecord(value) || value.version !== PROMPT_ATTRIBUTION_VERSION || !Array.isArray(value.entries)) return [];
  return value.entries.flatMap((entry) =>
    isRecord(entry) &&
    (entry.source === "human" || entry.source === "parent") &&
    typeof entry.fingerprint === "string" &&
    /^[a-f0-9]{64}$/.test(entry.fingerprint)
      ? [
          {
            source: entry.source,
            fingerprint: entry.fingerprint,
            ...(typeof entry.ownerRunId === "string" && /^sar_[A-Za-z0-9_-]+$/.test(entry.ownerRunId)
              ? { ownerRunId: entry.ownerRunId }
              : {}),
          },
        ]
      : [],
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class PersistentSubagentRegistry {
  private readonly records = new Map<string, RuntimePersistentSubagent>();
  private readonly runs = new Map<string, SubagentRunRecord>();
  private readonly runReferences = new Map<string, RunSnapshotReference>();
  private readonly persistedRunReferences = new Map<string, string>();
  private readonly runListeners = new Set<() => void>();
  private readonly pi: ExtensionAPI & { appendUsage?(record: SubagentModelUsageRecord & { note?: string }): void };
  private readonly backendFactory: SubagentBackendFactory;
  private readonly validateRestoredSubagent?: (stored: Readonly<StoredSubagent>) => void;
  private readonly piLaunchPolicy?: SubagentPiLaunchPolicy;
  private ownerSessionId: string | undefined;
  private artifactRoot: string | undefined;
  private readonly persistedFingerprints = new Map<string, string>();
  private readonly pendingRestoreRemovedIds = new Set<string>();
  private deferredPersistenceDepth = 0;
  private deferredMutation: RegistryMutation | undefined;
  private mutationRevision = 0;
  private shuttingDown = false;
  private epoch = 0;

  constructor(
    pi: ExtensionAPI,
    backendFactory: SubagentBackendFactory = createSubagentBackend,
    validateRestoredSubagent?: (stored: Readonly<StoredSubagent>) => void,
    piLaunchPolicy?: SubagentPiLaunchPolicy,
  ) {
    this.pi = pi;
    this.backendFactory = backendFactory;
    this.validateRestoredSubagent = validateRestoredSubagent;
    this.piLaunchPolicy = piLaunchPolicy;
  }

  restore(ctx: ExtensionContext): void {
    // Invalidate callbacks before stopping old controllers, including same-parent reloads.
    this.epoch++;
    for (const record of this.records.values()) {
      record.unsubscribe?.();
      record.operation?.abort.abort();
      void record.controller?.stop().catch(() => {});
    }
    this.ownerSessionId = ctx.sessionManager.getSessionId();
    this.artifactRoot = path.resolve(this.sessionDir(ctx));
    this.shuttingDown = false;
    this.deferredPersistenceDepth = 0;
    this.deferredMutation = undefined;
    this.mutationRevision = 0;
    this.records.clear();
    this.runs.clear();
    this.runReferences.clear();
    this.persistedRunReferences.clear();
    this.dispatchedMessages.clear();
    this.persistedFingerprints.clear();
    this.pendingRestoreRemovedIds.clear();
    const restored = new Map<string, { stored: StoredSubagent; sourceVersion: number }>();
    const revisions = new Map<string, number>();
    const runRevisions = new Map<string, number>();
    const apply = (mutation: ParsedRegistryMutation | undefined) => {
      if (!mutation || mutation.ownerSessionId !== this.ownerSessionId) return;
      const revision = mutation.revision ?? this.mutationRevision + 1;
      this.mutationRevision = Math.max(this.mutationRevision, revision);
      for (const id of mutation.removedIds) {
        if (revision < (revisions.get(id) ?? 0)) continue;
        restored.delete(id);
        revisions.set(id, revision);
      }
      for (const stored of mutation.upserts) {
        if (revision < (revisions.get(stored.id) ?? 0)) continue;
        restored.set(stored.id, { stored, sourceVersion: mutation.version });
        revisions.set(stored.id, revision);
      }
      for (const reference of mutation.runs ?? []) {
        if (revision < (runRevisions.get(reference.id) ?? 0)) continue;
        this.runReferences.set(reference.id, reference);
        runRevisions.set(reference.id, revision);
      }
    };
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === "custom" && entry.customType === REGISTRY_ENTRY_TYPE) {
        const snapshot = parseLegacySnapshot(entry.data);
        if (snapshot?.ownerSessionId === this.ownerSessionId) {
          restored.clear();
          revisions.clear();
          this.runReferences.clear();
          runRevisions.clear();
          for (const stored of snapshot.subagents) restored.set(stored.id, { stored, sourceVersion: 1 });
        } else apply(parseRegistryMutation(entry.data));
      } else if (entry.type === "message" && entry.message.role === "toolResult") {
        const details = isRecord(entry.message.details) ? entry.message.details : undefined;
        apply(parseRegistryMutation(details?.[SUBAGENT_REGISTRY_TOOL_DETAILS_KEY]));
      }
    }
    for (const { stored } of restored.values()) this.validateRestoredSubagent?.(stored);
    for (const { stored, sourceVersion } of restored.values()) {
      let normalized = false;
      if (stored.localLifecycle === "stopped" && stored.activeBlocker) {
        stored.activeBlocker = undefined;
        normalized = true;
      } else if (stored.activeBlocker && stored.lifetime === "one-shot") {
        stored.lifetime = "task";
        normalized = true;
      }
      this.records.set(stored.id, { stored });
      if (sourceVersion === SUBAGENT_REGISTRY_VERSION && !normalized) {
        this.persistedFingerprints.set(stored.id, storedFingerprint(stored));
      }
    }
    const interrupted: SubagentRunRecord[] = [];
    for (const reference of this.runReferences.values()) {
      const run = this.readRunSnapshot(reference);
      this.runs.set(run.id, run);
      this.persistedRunReferences.set(run.id, reference.path);
      if (!terminalRun(run)) {
        run.state = "interrupted";
        delete run.result;
        const record = this.records.get(run.childId);
        if (this.piLaunchPolicy?.getResultMetadata) {
          // Never apply a newer child assignment to an abandoned request.
          run.metadata =
            record?.stored.lastRunId === run.id
              ? this.runtimeMetadata(record)
              : { kind: "pi", runId: run.id, handoff: { unavailable: "run_unbound" } };
        }
        run.error = "The parent session stopped before the run settled";
        run.updatedAt = Date.now();
        this.markUndelivered(run);
        interrupted.push(run);
      }
    }
    for (const run of interrupted) this.saveRunOrFail(run);
    for (const id of this.pruneStoppedRecords()) this.pendingRestoreRemovedIds.add(id);
    this.persist();
    this.notifyRuns();
  }

  validateCreate(ctx: ExtensionContext, options: CreatePersistentSubagentOptions): void {
    this.ensureOwner(ctx);
    normalizeSubagentTargetContract(options.targetContract);
    const name = options.name?.trim() || this.nextName(options.persona?.name ?? "subagent");
    if (name.length > 64 || !SUBAGENT_NAME_PATTERN.test(name)) {
      throw new Error(
        `Invalid subagent name "${name}"; use at most 64 lowercase letters, digits, and internal hyphens`,
      );
    }
    if ([...this.records.values()].some((record) => record.stored.name === name)) {
      throw new Error(`A subagent named "${name}" already exists`);
    }
    const retainedCount = [...this.records.values()].filter(
      (record) => record.stored.localLifecycle !== "stopped",
    ).length;
    if (retainedCount >= MAX_RETAINED_SUBAGENTS) {
      throw new Error(
        `Retained subagent limit reached (${MAX_RETAINED_SUBAGENTS}). Reuse related context first. If none fits, stop only an idle, unrelated subagent whose context is no longer needed.`,
      );
    }
    if (options.mode === "fork") {
      const parentSessionFile = options.parentSessionFile ?? ctx.sessionManager.getSessionFile();
      if (!parentSessionFile) {
        throw new ForkSourceValidationError("unavailable", "there is no persisted parent session file");
      }
      validateForkSourceFile(parentSessionFile);
    }
  }

  create(ctx: ExtensionContext, options: CreatePersistentSubagentOptions): PersistentSubagentSummary {
    this.validateCreate(ctx, options);
    const name = options.name?.trim() || this.nextName(options.persona?.name ?? "subagent");
    const parentSessionFile =
      options.mode === "fork"
        ? (options.parentSessionFile ?? ctx.sessionManager.getSessionFile() ?? undefined)
        : undefined;

    const id = `sa_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const now = Date.now();
    const targetContract = normalizeSubagentTargetContract(options.targetContract);
    const sessionDir = this.artifactDirectory(undefined, true);
    const model =
      options.model ?? options.persona?.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
    const stored: StoredPiSubagent = {
      id,
      name,
      runtime: "pi",
      purpose: normalizeSubagentPurpose(options.purpose),
      ...(options.persona ? { persona: clonePersona(options.persona) } : {}),
      selectedSkillPaths: [...new Set(options.skills ?? [])],
      ...(targetContract ? { targetContract } : {}),
      lifetime: options.lifetime ?? "persistent",
      mode: options.mode,
      ...(parentSessionFile ? { parentSessionFile } : {}),
      sessionDir,
      cwd: ctx.cwd,
      ...(model ? { model } : {}),
      thinking: options.thinking ?? options.persona?.thinking ?? (this.pi.getThinkingLevel() as SubagentThinkingLevel),
      scopedModels: ctx.scopedModels.map(({ model, thinkingLevel }) => ({
        provider: model.provider,
        id: model.id,
        ...(thinkingLevel ? { thinkingLevel: thinkingLevel as SubagentThinkingLevel } : {}),
      })),
      createdAt: now,
      lastActiveAt: now,
      localLifecycle: "available",
      ...(options.mode === "fork" && options.persona?.contextRequirements ? { parentContextProvided: true } : {}),
    };
    const record = { stored };
    this.records.set(id, record);
    this.persist();
    return this.summary(record);
  }

  createActiveTurnForkSnapshot(ctx: ExtensionContext): ModelForkContext {
    this.ensureOwner(ctx);
    return createActiveTurnForkSnapshot(ctx.sessionManager, path.join(this.sessionDir(ctx), "fork-snapshots"));
  }

  deferPersistence(): () => RegistryMutation | undefined {
    const epoch = this.epoch;
    this.deferredPersistenceDepth++;
    let finished = false;
    return () => {
      if (finished) return undefined;
      finished = true;
      if (this.epoch !== epoch) return undefined;
      this.deferredPersistenceDepth--;
      if (this.deferredPersistenceDepth > 0) return undefined;
      const mutation = this.deferredMutation;
      this.deferredMutation = undefined;
      if (mutation) this.markPersisted();
      return mutation;
    };
  }

  list(): PersistentSubagentSummary[] {
    return [...this.records.values()]
      .map((record) => this.summary(record))
      .sort((left, right) => right.lastActiveAt - left.lastActiveAt);
  }

  private resolve(value: string): RuntimePersistentSubagent {
    const query = value.trim();
    if (!query) throw new Error("A subagent id or name is required");
    const exact = this.records.get(query) ?? [...this.records.values()].find((record) => record.stored.name === query);
    if (exact) return exact;
    const matches = [...this.records.values()].filter(
      (record) => record.stored.id.startsWith(query) || record.stored.name.startsWith(query),
    );
    if (matches.length === 1) return matches[0]!;
    if (matches.length > 1) throw new Error(`Ambiguous subagent id or name: ${query}`);
    throw new Error(`Unknown subagent: ${query}`);
  }

  /** Save identity and reserve capacity before any backend code can run. */
  startPrompt(
    ctx: ExtensionContext,
    target: string,
    prompt: string | ((runId: string) => string),
    options: PromptPersistentSubagentOptions = {},
  ): SubagentRunRecord {
    this.ensureOwner(ctx);
    if (this.shuttingDown) throw new Error("Persistent subagent registry is shutting down");
    const record = this.resolve(target);
    this.assertAvailable(record);
    const id = `sar_${randomUUID()}`;
    const text = typeof prompt === "string" ? prompt : prompt(id);
    if (!text.trim()) throw new Error("A subagent prompt is required");
    if (record.operation || record.controller?.state.busy) throw new Error("The subagent already has an active run");
    const requirements = record.stored.persona?.contextRequirements;
    if (
      options.source !== "human" &&
      requirements &&
      !record.stored.parentContextProvided &&
      !options.parentContextProvided
    ) {
      throw new Error(
        `${record.stored.persona?.name ?? record.stored.name} requires context before its first parent prompt: ${requirements}. Retry with context.`,
      );
    }
    this.acquireConcurrentSlot(record);
    const now = Date.now();
    const run: SubagentRunRecord = {
      id,
      childId: record.stored.id,
      source: options.source ?? "parent",
      state: "starting",
      createdAt: now,
      updatedAt: now,
      messages: [],
    };
    const operation: RunOperation = { id: run.id, abort: new AbortController(), cancelled: false };
    const previousRunId = record.stored.lastRunId;
    const previousLastActiveAt = record.stored.lastActiveAt;
    record.operation = operation;
    record.stored.lastRunId = run.id;
    record.stored.lastActiveAt = now;
    this.runs.set(run.id, run);
    try {
      this.saveRun(run);
    } catch (error) {
      record.operation = undefined;
      record.runSlotHeld = false;
      this.runs.delete(run.id);
      this.runReferences.delete(run.id);
      record.stored.lastRunId = previousRunId;
      record.stored.lastActiveAt = previousLastActiveAt;
      throw error;
    }
    record.activity = { runId: run.id, collector: new SubagentActivity(run.id, now) };
    const epoch = this.epoch;
    // Snapshot request fields before yielding. Keep recovery and callback objects unchanged.
    const promptOptions = {
      ...options,
      requestContext: options.requestContext
        ? Object.freeze({
            action: options.requestContext.action,
            context: options.requestContext.context,
            toolCallId: options.requestContext.toolCallId,
          })
        : undefined,
    };
    // The caller must receive the run ID before controller construction or dispatch.
    operation.task = new Promise<void>((resolve) => setImmediate(resolve)).then(() =>
      this.executePrompt(ctx, record, run, operation, epoch, text, promptOptions),
    );
    this.notifyRuns();
    return copyRun(run);
  }

  runFor(id: string): SubagentRunRecord {
    const run = this.runs.get(id);
    if (!run) throw new Error(`Unknown subagent run: ${id}`);
    return copyRun(run);
  }

  runsFor(target: string): SubagentRunRecord[] {
    const childId = this.runs.get(target)?.childId ?? this.resolve(target).stored.id;
    return [...this.runs.values()].filter((run) => run.childId === childId).map(copyRun);
  }

  /** Current-branch runs in creation order. Reads do not consume results. */
  listRuns(target?: string, outcome?: SubagentRunState): SubagentRunRecord[] {
    let selected = [...this.runs.values()];
    if (target) {
      const run = this.runs.get(target);
      const childId = run
        ? undefined
        : selected.some((item) => item.childId === target)
          ? target
          : this.resolve(target).stored.id;
      selected = run ? [run] : selected.filter((item) => item.childId === childId);
    }
    return selected.filter((run) => !outcome || run.state === outcome).map(copyRun);
  }

  /** Read only a known snapshot; report references do not authorize artifact reads. */
  readReport(target: string, offset = 0, limit = 4_096, sha256?: string) {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 8_192)
      throw new Error("Report offset or byte limit is invalid");
    const id = this.runs.has(target) ? target : this.resolve(target).stored.lastRunId;
    const reference = id ? this.runReferences.get(id) : undefined;
    if (!reference) throw new Error("No saved report reference is available");
    const run = this.readRunSnapshot(reference);
    const report = run.result?.report;
    if (!report) throw new Error(run.error ?? "No valid completion report is available for this run");
    const reportReference = subagentReportReference(report);
    if (sha256 !== undefined && sha256 !== reportReference.sha256) throw new Error("Report digest mismatch");
    const bytes = Buffer.from(JSON.stringify(report), "utf8");
    if (offset > bytes.length) throw new Error("Report offset exceeds saved bytes");
    // Base64 permits byte-exact pages across UTF-8 code points and JSON escapes.
    const end = Math.min(offset + limit, bytes.length);
    const handoff = offset === 0 ? runHandoff(run) : undefined;
    return {
      runId: run.id,
      ...(handoff ? { handoff } : {}),
      childId: run.childId,
      state: run.state,
      outcome: report.outcome,
      verification: "structure checked, claims unverified",
      ...reportReference,
      offset,
      nextOffset: end < bytes.length ? end : null,
      encoding: "base64",
      data: bytes.subarray(offset, end).toString("base64"),
    };
  }

  wait(
    runIds: readonly string[],
    mode: "all" | "any" = "all",
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<SubagentWaitResult> {
    if (!runIds.length) return Promise.reject(new Error("At least one run ID is required"));
    if (mode !== "all" && mode !== "any") return Promise.reject(new Error("Wait mode must be all or any"));
    if (
      timeoutMs !== undefined &&
      (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_SUBAGENT_WAIT_TIMEOUT_MS)
    ) {
      return Promise.reject(
        new Error(`Wait timeout must be between 0 and ${MAX_SUBAGENT_WAIT_TIMEOUT_MS} milliseconds`),
      );
    }
    const ids = [...new Set(runIds)];
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let finished = false;
      const cleanup = () => {
        finished = true;
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        this.runListeners.delete(check);
      };
      const abort = () => {
        if (finished) return;
        cleanup();
        reject(signal?.reason ?? new Error("Subagent wait aborted"));
      };
      const check = (timedOut = false) => {
        if (finished) return;
        let runs: SubagentRunRecord[];
        try {
          runs = ids.map((id) => this.runFor(id));
        } catch (error) {
          cleanup();
          reject(error);
          return;
        }
        if (timedOut || (mode === "all" ? runs.every(terminalRun) : runs.some(terminalRun))) {
          cleanup();
          resolve({ runs, timedOut });
        }
      };
      this.runListeners.add(check);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) {
        abort();
        return;
      }
      check();
      if (!finished && timeoutMs !== undefined) timer = setTimeout(() => check(true), timeoutMs);
    });
  }

  async prompt(
    ctx: ExtensionContext,
    target: string,
    text: string,
    options: PromptPersistentSubagentOptions = {},
  ): Promise<PromptPersistentSubagentResult> {
    const run = this.startPrompt(ctx, target, text, options);
    // The prompt signal can cancel a prompt. A wait signal never does this.
    const cancel = () => {
      void this.cancel(run.id).catch(() => {});
    };
    options.signal?.addEventListener("abort", cancel, { once: true });
    if (options.signal?.aborted) cancel();
    try {
      const settled = (await this.wait([run.id])).runs[0];
      if (!settled) throw new Error("Subagent run is missing");
      if (!settled.result || settled.state === "cancelled" || settled.state === "interrupted") {
        throw new Error(settled.error ?? `Subagent run ${settled.state}`);
      }
      return {
        ...settled.result,
        runId: run.id,
        summary: this.summaryFor(target),
        metadata: this.runtimeMetadataFor(target),
      };
    } finally {
      options.signal?.removeEventListener("abort", cancel);
    }
  }

  async send(target: string, text: string): Promise<SubagentRunMessage> {
    if (!text.trim()) throw new Error("A subagent message is required");
    const record = this.recordForTarget(target);
    const operation = record.operation;
    const run = operation ? this.runs.get(operation.id) : undefined;
    if (
      !run ||
      terminalRun(run) ||
      operation?.cancelled ||
      operation?.settling ||
      (this.runs.has(target) && target !== run.id)
    ) {
      throw new Error("The subagent has no active run for this message");
    }
    const now = Date.now();
    const message: SubagentRunMessage = {
      id: `sam_${randomUUID()}`,
      runId: run.id,
      text: text.trim(),
      status: "queued",
      createdAt: now,
      updatedAt: now,
    };
    run.messages ??= [];
    run.messages.push(message);
    try {
      this.saveRun(run);
    } catch (error) {
      run.messages = run.messages.filter((item) => item.id !== message.id);
      throw error;
    }
    if (operation?.dispatchAccepted && run.state === "running" && record.controller?.state.busy) {
      await this.dispatchMessage(record, run, message, this.epoch);
    }
    return structuredClone(message);
  }

  async cancel(target: string): Promise<SubagentRunRecord> {
    const retained = this.runs.get(target);
    if (retained && terminalRun(retained) && this.records.get(retained.childId)?.operation?.id !== retained.id) {
      return copyRun(retained);
    }
    const record = this.recordForTarget(target);
    const operation = record.operation;
    if (!operation || (this.runs.has(target) && operation.id !== target)) {
      if (this.runs.has(target)) return this.runFor(target);
      const last = this.runsFor(target).at(-1);
      if (last) return last;
      throw new Error("The subagent has no run to cancel");
    }
    if (operation.cancellation) return operation.cancellation;
    operation.cancelled = true;
    operation.abort.abort(new Error("Subagent run cancelled"));
    const epoch = this.epoch;
    operation.cancellation = (async () => {
      const controller = record.controller;
      try {
        await controller?.interrupt();
        // Stop the local process to fence late dispatch and clear all queued text.
        // The saved Pi session keeps the child conversation for the next prompt.
        await controller?.stop();
      } finally {
        if (this.epoch === epoch && this.records.get(record.stored.id) === record) {
          this.captureRuntimeState(record);
          record.unsubscribe?.();
          record.unsubscribe = undefined;
          record.controller = undefined;
          const run = this.runs.get(operation.id);
          if (run) {
            delete run.result;
            run.state = "cancelled";
            run.metadata = this.runtimeMetadata(record);
            run.error = "Subagent run cancelled";
            run.updatedAt = Date.now();
            this.markUndelivered(run);
            record.operation = undefined;
            record.runSlotHeld = false;
            this.saveRunOrFail(run);
          }
        }
      }
      return this.runFor(operation.id);
    })();
    return operation.cancellation;
  }

  private async executePrompt(
    ctx: ExtensionContext,
    record: RuntimePersistentSubagent,
    run: SubagentRunRecord,
    operation: RunOperation,
    epoch: number,
    text: string,
    options: PromptPersistentSubagentOptions,
  ): Promise<void> {
    let unsubscribe: (() => void) | undefined;
    let outcome: SubagentRunState = "failed";
    let result: SubagentRunResult | undefined;
    let failure: string | undefined;
    const current = () => this.epoch === epoch && record.operation === operation && !operation.cancelled;
    const fingerprint = options.parentContextProvided ? promptFingerprint(text.trim()) : undefined;
    try {
      if (!current()) return;
      if (fingerprint) {
        record.contextPromptFingerprints ??= new Set();
        record.contextPromptFingerprints.add(fingerprint);
      }
      const controller = await this.ensureController(ctx, record, options.requestContext);
      if (!current()) return;
      unsubscribe = controller.subscribe(() => {
        if (!current()) return;
        options.onStateChange?.(this.summary(record));
        if (run.state === "starting" && controller.state.busy) {
          run.state = "running";
          run.updatedAt = Date.now();
          this.saveRunOrFail(run);
          this.notifyRuns();
        }
      });
      const completion: SubagentRunResult = await controller.promptAndWait(
        text,
        operation.abort.signal,
        options.recovery,
        run.source,
      );
      if (!current()) return;
      this.captureRuntimeState(record);
      if (options.parentContextProvided && !completion.handledWithoutAgent) record.stored.parentContextProvided = true;
      const bounded = capAuthoritativeCompletionText(completion.text);
      result = structuredClone({
        ...completion,
        text: bounded.text,
        ...(bounded.truncated ? { truncated: true } : {}),
      });
      if (completion.report !== undefined && !isSubagentReport(completion.report))
        result = { ...result, report: undefined };
      record.stored.activeBlocker = parseSubagentBlockerResponse(completion.text);
      outcome = result.report?.outcome ?? "failed";
      if (completion.stopReason === "aborted") {
        outcome = "interrupted";
        result = { ...result, report: undefined };
        failure = "Subagent run interrupted";
      } else if (!result.report) {
        run.completionIssue = "missing-report";
        failure =
          "The subagent stopped without a valid completion report. Retained session and usage are available; this is not proof of a report-schema defect. For recovery, explicitly prompt the retained child to report from saved evidence only, with zero new live allocation enforced by the host. Do not replay the task.";
      }
      if (record.stored.activeBlocker && result.report?.outcome === "completed" && outcome !== "interrupted")
        outcome = "blocked";
      if (outcome === "blocked" && record.stored.lifetime === "one-shot") record.stored.lifetime = "task";
    } catch (error) {
      if (!current()) return;
      this.captureRuntimeState(record);
      outcome =
        error instanceof Error && (error.name === "AbortError" || error.message === "Subagent response aborted")
          ? "interrupted"
          : "failed";
      failure = errorMessage(error);
      if (options.recovery?.dispatched) {
        options.recovery.runId = run.id;
        options.recovery.sessionFile = record.stored.sessionFile;
        options.recovery.sessionReport = this.runtimeMetadata(record).report;
      }
    } finally {
      unsubscribe?.();
      if (fingerprint) record.contextPromptFingerprints?.delete(fingerprint);
      if (current()) {
        operation.settling = true;
        run.updatedAt = Date.now();
        record.stored.lastActiveAt = run.updatedAt;
        const hasQueuedMessages = run.messages?.some((message) => message.status === "queued");
        this.markUndelivered(run);
        if (hasQueuedMessages && record.controller) {
          const controller = record.controller;
          this.captureRuntimeState(record);
          record.unsubscribe?.();
          record.unsubscribe = undefined;
          record.controller = undefined;
          await controller.stop().catch(() => {});
        }
        if (current()) {
          run.state = outcome;
          run.metadata = this.runtimeMetadata(record);
          run.result = result;
          run.error = failure;
          record.operation = undefined;
          record.runSlotHeld = false;
          this.saveRunOrFail(run);
        }
      }
    }
  }

  private recordForTarget(target: string): RuntimePersistentSubagent {
    return this.resolve(this.runs.get(target)?.childId ?? target);
  }

  private async dispatchMessage(
    record: RuntimePersistentSubagent,
    run: SubagentRunRecord,
    message: SubagentRunMessage,
    epoch: number,
  ): Promise<void> {
    if (
      message.status !== "queued" ||
      terminalRun(run) ||
      record.operation?.cancelled ||
      this.dispatchedMessages.has(message.id)
    )
      return;
    this.dispatchedMessages.add(message.id);
    const operation = record.operation;
    const previous = operation?.messageTail ?? Promise.resolve();
    const dispatch = previous.then(async () => {
      if (
        this.epoch !== epoch ||
        record.operation !== operation ||
        operation?.cancelled ||
        operation?.settling ||
        terminalRun(run)
      )
        return;
      await this.submitMessage(record, run, message, epoch);
    });
    if (operation) operation.messageTail = dispatch.catch(() => {});
    await dispatch;
  }

  private async submitMessage(
    record: RuntimePersistentSubagent,
    run: SubagentRunRecord,
    message: SubagentRunMessage,
    epoch: number,
  ): Promise<void> {
    try {
      const accepted = await record.controller?.submit(message.text, "steer", "parent");
      if (this.epoch !== epoch || terminalRun(run)) return;
      if (!accepted && message.status === "queued") {
        message.status = "undelivered";
        message.error = "The subagent did not accept the message";
      }
    } catch (error) {
      if (this.epoch !== epoch || terminalRun(run)) return;
      if (message.status === "queued") {
        message.status = "undelivered";
        message.error = errorMessage(error);
      }
    }
    if (this.epoch === epoch && !terminalRun(run)) {
      message.updatedAt = Date.now();
      this.saveRunOrFail(run);
    }
  }

  private markUndelivered(run: SubagentRunRecord): void {
    for (const message of run.messages ?? []) {
      this.dispatchedMessages.delete(message.id);
      if (message.status !== "queued") continue;
      message.status = "undelivered";
      message.updatedAt = Date.now();
      message.error = "The run stopped before message delivery";
    }
  }

  private notifyRuns(): void {
    for (const listener of [...this.runListeners]) listener();
  }

  private saveRun(run: SubagentRunRecord): void {
    run.updatedAt = Date.now();
    // Parent context selects storage, never a restored record or result reference.
    const directory = this.artifactDirectory("runs", true);
    const target = path.join(directory, `${run.id}-${randomUUID()}.json`);
    const snapshot = { ...run };
    delete snapshot.resultRef;
    const bytes = `${JSON.stringify({ version: 1, run: snapshot })}\n`;
    fs.writeFileSync(target, bytes, { mode: 0o600, flag: "wx" });
    run.resultRef = { kind: "subagent-run", path: target };
    this.runReferences.set(run.id, {
      version: 1,
      id: run.id,
      childId: run.childId,
      path: target,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
    this.persistDurable(true);
  }

  private saveRunOrFail(run: SubagentRunRecord): void {
    try {
      this.saveRun(run);
    } catch (error) {
      run.state = "failed";
      run.error = `Could not persist subagent run: ${errorMessage(error)}`;
      delete run.result;
      this.markUndelivered(run);
      try {
        this.saveRun(run);
      } catch {
        /* Restore will interrupt the last durable active snapshot. */
      }
    }
    const record = this.records.get(run.childId);
    if (terminalRun(run) && record?.operation?.id !== run.id) {
      const activity = record?.activity;
      if (activity?.runId === run.id) activity.collector.finish(run.state);
    }
    this.notifyRuns();
  }

  private readRunSnapshot(reference: RunSnapshotReference): SubagentRunRecord {
    try {
      const directory = this.artifactDirectory("runs");
      const value = this.readArtifact(reference.path, directory, reference.sha256);
      if (!isRecord(value) || value.version !== 1 || !isRecord(value.run)) throw new Error("Invalid run snapshot");
      const run = value.run;
      if (
        run.id !== reference.id ||
        run.childId !== reference.childId ||
        typeof run.createdAt !== "number" ||
        !Number.isFinite(run.createdAt) ||
        typeof run.updatedAt !== "number" ||
        !Number.isFinite(run.updatedAt) ||
        !["starting", "running", "completed", "failed", "blocked", "cancelled", "interrupted"].includes(
          String(run.state),
        )
      ) {
        throw new Error("Invalid run snapshot identity");
      }
      // All snapshot fields are local JSON data. Identity and state are checked above.
      const restored = run as unknown as SubagentRunRecord;
      if (restored.source !== undefined && restored.source !== "parent" && restored.source !== "human") {
        throw new Error("Invalid run source");
      }
      restored.source ??= "parent";
      if (
        restored.result &&
        (typeof restored.result.text !== "string" ||
          Buffer.byteLength(restored.result.text, "utf8") > MAX_AUTHORITATIVE_COMPLETION_BYTES)
      )
        throw new Error("Invalid run result");
      if (restored.result?.report !== undefined && !isSubagentReport(restored.result.report))
        throw new Error("Invalid run report");
      if ((restored.state === "completed" || restored.state === "blocked") && !restored.result?.report) {
        throw new Error("The saved run has no valid completion report");
      }
      if (restored.state === "completed" && restored.result?.report?.outcome !== "completed") {
        throw new Error("The saved run outcome does not match its report");
      }
      if (restored.state === "cancelled" || restored.state === "interrupted") delete restored.result;
      if (
        restored.messages !== undefined &&
        (!Array.isArray(restored.messages) ||
          restored.messages.some(
            (message) =>
              !isRecord(message) ||
              typeof message.id !== "string" ||
              message.runId !== restored.id ||
              typeof message.text !== "string" ||
              !["queued", "delivered", "undelivered"].includes(String(message.status)),
          ))
      )
        throw new Error("Invalid run messages");
      restored.resultRef = { kind: "subagent-run", path: path.join(directory, path.basename(reference.path)) };
      return restored;
    } catch (error) {
      const now = Date.now();
      return {
        id: reference.id,
        childId: reference.childId,
        state: "failed",
        createdAt: now,
        updatedAt: now,
        error: `Could not restore subagent run: ${errorMessage(error)}`,
      };
    }
  }

  async open(ctx: ExtensionContext, target: string, initialPrompt = ""): Promise<OpenPersistentSubagentResult> {
    this.ensureOwner(ctx);
    const record = this.resolve(target);
    this.assertAvailable(record);
    const epoch = this.epoch;
    const controller = await this.ensureController(ctx, record);
    const persona = record.stored.persona ? ` · ${record.stored.persona.name}` : "";
    const result = await runSubagentDialog(
      ctx,
      controller,
      `Subagent · ${record.stored.name}${persona}`,
      initialPrompt,
      undefined,
      async (text, mode) => {
        if (this.epoch !== epoch || this.records.get(record.stored.id) !== record || record.controller !== controller) {
          controller.setTransientStatus("This subagent panel is no longer active. Open the child again.", "warning");
          return false;
        }
        try {
          this.assertAvailable(record);
          if (record.operation) {
            if (record.operation.cancelled || record.operation.settling || !controller.state.busy) {
              controller.setTransientStatus("Wait for the subagent prompt to start or settle, then retry.", "warning");
              return false;
            }
            // Pi keeps active steering and queued follow-ups in the same run.
            return await controller.submit(text, mode ?? "steer", "human");
          }
          this.startPrompt(ctx, record.stored.id, text, { source: "human" });
          return true;
        } catch (error) {
          controller.setTransientStatus(errorMessage(error), "error");
          return false;
        }
      },
    );
    if (this.epoch === epoch && this.records.get(record.stored.id) === record) {
      record.stored.lastActiveAt = Date.now();
      this.captureRuntimeState(record);
      this.persist();
    }
    return result?.action === "return" ? { ...result, summary: this.summary(record) } : result;
  }

  async setLifetime(target: string, lifetime: SubagentLifetime): Promise<PersistentSubagentSummary> {
    const record = this.resolve(target);
    this.assertAvailable(record);
    if (!LIFETIMES.has(lifetime)) throw new Error("Invalid subagent lifetime");
    if (record.operation || record.controller?.state.busy)
      throw new Error("Wait for the active subagent run to settle");
    const previous = record.stored.lifetime;
    record.stored.lifetime = lifetime;
    record.stored.lastActiveAt = Date.now();
    if (previous !== lifetime && record.controller) {
      record.stored.localLifecycle = "unavailable";
      record.unsubscribe?.();
      this.captureRuntimeState(record);
      try {
        await record.controller.stop();
      } finally {
        this.captureRuntimeState(record);
        record.controller = undefined;
        record.unsubscribe = undefined;
        if (this.summary(record).status !== "stopped") record.stored.localLifecycle = "available";
      }
    }
    if (this.records.get(record.stored.id) === record) this.persist();
    return this.summary(record);
  }

  async stop(target: string): Promise<PersistentSubagentSummary> {
    const record = this.resolve(target);
    record.stored.localLifecycle = "unavailable";
    if (record.operation) await this.cancel(record.operation.id);
    record.unsubscribe?.();
    record.unsubscribe = undefined;
    if (record.controller) {
      await record.controller.stop();
      this.captureRuntimeState(record);
      record.controller = undefined;
    }
    record.runSlotHeld = false;
    record.promptAttributions = undefined;
    record.stored.activeBlocker = undefined;
    record.stored.localLifecycle = "stopped";
    record.stored.lastActiveAt = Date.now();
    const summary = this.summary(record);
    if (this.records.get(record.stored.id) === record) {
      this.pruneStoppedRecords();
      this.persist();
    }
    return summary;
  }

  summaryFor(target: string): PersistentSubagentSummary {
    return this.summary(this.resolve(target));
  }
  runtimeMetadataFor(target: string): SubagentRuntimeMetadata {
    return this.runtimeMetadata(this.resolve(target));
  }
  async status(target: string): Promise<PersistentSubagentSummary> {
    return this.summaryFor(target);
  }

  inspect(target: string, query: SubagentActivityQuery = {}): SubagentInspection {
    const record = this.recordForTarget(target);
    const run = this.runs.get(target) ?? (record.stored.lastRunId ? this.runs.get(record.stored.lastRunId) : undefined);
    const activity = record.activity?.runId === run?.id ? record.activity?.collector : undefined;
    const messages = run?.messages ?? [];
    return {
      childId: record.stored.id,
      name: record.stored.name,
      purpose: record.stored.purpose,
      ...(run ? { runId: run.id } : {}),
      state: run?.state ?? this.summary(record).status,
      ...(activity
        ? { activity: activity.inspect(query) }
        : {
            unavailableReason: "Live activity is not retained for this run. Inspection does not start or replay work.",
          }),
      messages: messages.slice(-5).map(({ id, status }) => ({ id, status })),
      omittedMessages: Math.max(0, messages.length - 5),
    };
  }

  async shutdown(): Promise<void> {
    const epoch = this.epoch;
    this.shuttingDown = true;
    await Promise.allSettled(
      [...this.records.values()].map(async (record) => {
        if (record.operation) await this.cancel(record.operation.id);
        record.unsubscribe?.();
        record.unsubscribe = undefined;
        await record.controller?.stop();
        this.captureRuntimeState(record);
        record.controller = undefined;
        record.runSlotHeld = false;
      }),
    );
    if (this.epoch !== epoch) return;
    this.persistDurable(true);
    this.epoch++;
  }

  private assertAvailable(record: RuntimePersistentSubagent): void {
    if (this.shuttingDown) throw new Error("Persistent subagent registry is shutting down");
    if (record.stored.localLifecycle !== "available")
      throw new Error(`Subagent ${record.stored.name} has been stopped or is stopping`);
  }

  private acquireConcurrentSlot(record: RuntimePersistentSubagent): void {
    if (record.runSlotHeld || record.operation) return;
    const count = [...this.records.values()].filter(
      (candidate) => candidate.runSlotHeld || candidate.operation || candidate.controller?.state.busy,
    ).length;
    if (count >= MAX_CONCURRENT_SUBAGENTS)
      throw new Error(
        `Concurrent subagent limit reached (${MAX_CONCURRENT_SUBAGENTS}). Wait for a running subagent to settle, then retry`,
      );
    record.runSlotHeld = true;
  }

  private async ensureController(
    ctx: ExtensionContext,
    record: RuntimePersistentSubagent,
    requestContext?: SubagentLaunchRequestContext,
  ): Promise<SubagentSessionController> {
    if (this.shuttingDown) throw new Error("Persistent subagent registry is shutting down");
    if (record.controller) {
      if (record.controller.state.connected || record.controller.state.lifecycle === "starting")
        return record.controller;
      record.unsubscribe?.();
      record.unsubscribe = undefined;
      record.controller = undefined;
    }
    if (record.creatingController) throw new Error("Subagent controller creation is already pending");
    record.creatingController = true;
    try {
      return await this.createController(ctx, record, requestContext);
    } finally {
      record.creatingController = false;
    }
  }

  private async createController(
    ctx: ExtensionContext,
    record: RuntimePersistentSubagent,
    requestContext?: SubagentLaunchRequestContext,
  ): Promise<SubagentSessionController> {
    const stored = record.stored;
    const sessionFile = stored.sessionFile && fs.existsSync(stored.sessionFile) ? stored.sessionFile : undefined;
    if (!sessionFile && stored.mode === "fork") {
      if (!stored.parentSessionFile)
        throw new ForkSourceValidationError("unavailable", "the saved fork has no source session file");
      validateForkSourceFile(stored.parentSessionFile);
    }
    const args = buildSubagentProcessArgs({
      mode: sessionFile ? "fresh" : stored.mode,
      parentSessionFile: sessionFile ? undefined : stored.parentSessionFile,
      sessionFile,
      sessionDir: stored.sessionDir,
      sessionName: stored.name,
      purpose: stored.purpose,
      lifetime: stored.lifetime,
      persona: stored.persona,
      model: stored.model,
      thinking: stored.thinking,
      scopedModels: stored.scopedModels,
      skills: stored.selectedSkillPaths,
    });
    const approvalEpoch = this.epoch;
    const operation = record.operation;
    const runId = stored.lastRunId;
    const launchCurrent = () =>
      this.epoch === approvalEpoch &&
      !this.shuttingDown &&
      this.records.get(stored.id) === record &&
      stored.localLifecycle === "available" &&
      stored.lastRunId === runId &&
      record.operation === operation &&
      !operation?.cancelled &&
      !operation?.abort.signal.aborted;
    let launch: SubagentPiLaunchPolicyResult | undefined;
    if (this.piLaunchPolicy) {
      const policy = this.piLaunchPolicy;
      const timeout = new AbortController();
      const signal = operation ? AbortSignal.any([operation.abort.signal, timeout.signal]) : timeout.signal;
      // Do not freeze AbortSignal internals. Only the copied request and process settings are deep-frozen.
      const input = Object.freeze({
        ...deepFreeze({
          args: [...args],
          cwd: stored.cwd,
          env: { ...process.env },
          ...(requestContext ? { requestContext } : {}),
        }),
        signal,
      });
      const snapshot = deepFreeze(cloneStoredSubagent(stored));
      let abortApproval: () => void = () => {};
      const aborted = new Promise<never>((_, reject) => {
        abortApproval = () => reject(signal.reason ?? new Error("Pi launch approval aborted"));
        signal.addEventListener("abort", abortApproval, { once: true });
        if (signal.aborted) abortApproval();
      });
      const timer = setTimeout(
        () => timeout.abort(new Error("Timed out waiting for Pi launch approval")),
        LAUNCH_APPROVAL_TIMEOUT_MS,
      );
      try {
        const approved = await Promise.race([
          Promise.resolve().then(() => {
            signal.throwIfAborted();
            if (!launchCurrent()) throw new Error("Pi launch approval is no longer current");
            return policy(input, ctx, snapshot);
          }),
          aborted,
        ]);
        signal.throwIfAborted();
        if (!launchCurrent()) throw new Error("Pi launch approval is no longer current");
        launch = validatePiLaunchPolicyResult(approved);
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", abortApproval);
      }
    }
    if (!launchCurrent()) throw new Error("Pi launch approval is no longer current");
    if (record.controller) throw new Error("Subagent controller changed during launch approval");
    if (stored.sessionFile && !sessionFile) stored.sessionFile = undefined;
    const attributions = record.promptAttributions ?? this.readPromptAttributions(stored);
    record.promptAttributions = attributions;
    const lastRun = stored.lastRunId ? this.runs.get(stored.lastRunId) : undefined;
    const epoch = this.epoch;
    const current = (): boolean =>
      this.epoch === epoch && this.records.get(stored.id) === record && record.controller === controller;
    // Pi before 1.8 has no usage API.
    const appendUsage = typeof this.pi.appendUsage === "function" ? this.pi.appendUsage.bind(this.pi) : undefined;
    const controller: SubagentSessionController = new SubagentSessionController(
      ctx,
      {
        args: [...(launch?.args ?? args)],
        cwd: launch?.cwd ?? stored.cwd,
        ...(launch ? { env: launch.env, ...(launch.invocation ? { invocation: launch.invocation } : {}) } : {}),
        mode: stored.mode,
        persona: stored.persona,
        initialPrompt: "",
        scopedModels: stored.scopedModels,
        promptAttributions: attributions,
        canReturnResult: () => {
          const latest = stored.lastRunId ? this.runs.get(stored.lastRunId) : undefined;
          return (
            current() &&
            stored.localLifecycle === "available" &&
            !record.operation &&
            (!latest || latest.state === "completed")
          );
        },
        ...(lastRun
          ? { restoredReturnText: lastRun.state === "completed" ? (lastRun.result?.text ?? null) : null }
          : {}),
        runSlot: {
          acquire: () => {
            if (current()) this.acquireConcurrentSlot(record);
          },
          release: () => {
            if (current()) record.runSlotHeld = false;
          },
        },
        onPromptAccepted: (attribution) => {
          if (!current() || record.operation?.cancelled) return;
          const ownerRunId = record.operation?.id;
          attributions.push({
            source: attribution.source,
            fingerprint: attribution.fingerprint,
            ...(ownerRunId ? { ownerRunId } : {}),
          });
          const directory = this.artifactDirectory(undefined, true);
          const target = path.join(directory, `${stored.id}-attributions-${randomUUID()}.json`);
          if (path.dirname(target) !== directory) throw new Error("Unsafe subagent attribution identity");
          fs.writeFileSync(target, JSON.stringify({ version: PROMPT_ATTRIBUTION_VERSION, entries: attributions }), {
            mode: 0o600,
            flag: "wx",
          });
          stored.promptAttributionsRef = target;
          this.persist();
          const operation = record.operation;
          const run = operation ? this.runs.get(operation.id) : undefined;
          if (operation) operation.dispatchAccepted = true;
          if (run && !terminalRun(run) && !operation?.cancelled) {
            void Promise.resolve().then(async () => {
              for (const message of run.messages ?? []) {
                if (!current() || record.operation !== operation || operation?.cancelled || !controller.state.busy)
                  break;
                await this.dispatchMessage(record, run, message, epoch);
              }
            });
          }
        },
        onActivityEvent: (event) => {
          if (!current() || record.operation?.cancelled || record.operation?.settling) return;
          const activity = record.activity;
          if (!activity || activity.runId !== record.operation?.id) return;
          const run = "run" in event && event.run ? event.run : controller.state.run;
          if (!run) return;
          activity.backendRun ??= run;
          if (run.id !== activity.backendRun.id || run.runtime !== activity.backendRun.runtime) return;
          activity.collector.observe(event);
        },
        onPromptDelivered: (fingerprint) => {
          if (!current()) return;
          if (record.contextPromptFingerprints?.delete(fingerprint)) stored.parentContextProvided = true;
          const operation = record.operation;
          const run = operation ? this.runs.get(operation.id) : undefined;
          const message = run?.messages?.find(
            (item) =>
              item.status === "queued" &&
              this.dispatchedMessages.has(item.id) &&
              promptFingerprint(item.text) === fingerprint,
          );
          if (run && message && !operation?.cancelled && !terminalRun(run)) {
            message.status = "delivered";
            message.updatedAt = Date.now();
            this.saveRunOrFail(run);
          } else this.persist();
        },
      },
      (options) =>
        this.backendFactory({
          ...options,
          ...(launch?.onProcess ? { onProcess: launch.onProcess } : {}),
          ...(appendUsage
            ? {
                onUsage: (usage) => {
                  // Ownership follows the controller, not a wait or prompt signal. An aborted response can have usage.
                  if (!current() || this.ownerSessionId !== ctx.sessionManager.getSessionId()) return;
                  try {
                    appendUsage({ ...usage, kind: "subagent", note: `child_id=${stored.id}; operation=${usage.kind}` });
                  } catch (error) {
                    if (ctx.hasUI) ctx.ui.notify(`Could not record subagent usage: ${errorMessage(error)}`, "warning");
                  }
                },
              }
            : {}),
        }),
    );
    record.controller = controller;
    record.observedSettlementRevision = controller.settlementRevision;
    record.unsubscribe = controller.subscribe(() => {
      if (!current()) return;
      let changed = this.captureRuntimeState(record);
      if (controller.settlementRevision > (record.observedSettlementRevision ?? 0)) {
        record.observedSettlementRevision = controller.settlementRevision;
        const response = controller.latestSettledAssistantText;
        if (response !== undefined && !record.operation?.cancelled) {
          stored.activeBlocker = parseSubagentBlockerResponse(response);
          changed = true;
        }
      }
      if (changed) {
        try {
          this.persist();
        } catch {
          /* The run settlement retries the write and records a persistence failure. */
        }
      }
    });
    return controller;
  }

  private readonly dispatchedMessages = new Set<string>();

  private artifactDirectory(child?: "runs", create = false): string {
    if (!this.artifactRoot) throw new Error("Subagent storage has no parent identity");
    const base = path.dirname(path.dirname(this.artifactRoot));
    if (create) fs.mkdirSync(base, { recursive: true });
    let directory = base;
    for (const name of ["persistent-subagents", path.basename(this.artifactRoot), ...(child ? [child] : [])]) {
      directory = path.join(directory, name);
      if (create) fs.mkdirSync(directory, { recursive: true });
      const stat = fs.lstatSync(directory);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Unsafe subagent storage directory");
    }
    return directory;
  }

  private readArtifact(target: string, directory: string, sha256?: string): unknown {
    if (
      !path.isAbsolute(target) ||
      path.resolve(target) !== target ||
      fs.realpathSync(path.dirname(target)) !== fs.realpathSync(directory)
    )
      throw new Error("Subagent artifact is outside the owning parent storage");
    const descriptor = fs.openSync(
      path.join(directory, path.basename(target)),
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
    );
    try {
      if (!fs.fstatSync(descriptor).isFile()) throw new Error("Subagent artifact is not a regular file");
      const bytes = fs.readFileSync(descriptor);
      if (sha256 && createHash("sha256").update(bytes).digest("hex") !== sha256)
        throw new Error("Subagent snapshot digest mismatch");
      return JSON.parse(bytes.toString("utf8"));
    } finally {
      fs.closeSync(descriptor);
    }
  }

  private readPromptAttributions(stored: StoredPiSubagent): SubagentPromptAttribution[] {
    try {
      const directory = this.artifactDirectory();
      const target = stored.promptAttributionsRef ?? path.join(directory, `${stored.id}-prompt-attributions.json`);
      return parsePromptAttributions(this.readArtifact(target, directory));
    } catch {
      return [];
    }
  }

  private captureRuntimeState(record: RuntimePersistentSubagent): boolean {
    const state = record.controller?.state;
    if (!state) return false;
    let changed = false;
    if (state.sessionFile && fs.existsSync(state.sessionFile) && state.sessionFile !== record.stored.sessionFile) {
      record.stored.sessionFile = state.sessionFile;
      changed = true;
    }
    if (state.connected && state.model) {
      const model = `${state.model.provider}/${state.model.id}`;
      if (model !== record.stored.model) {
        record.stored.model = model;
        changed = true;
      }
    }
    if (state.connected && state.thinking !== record.stored.thinking) {
      record.stored.thinking = state.thinking;
      changed = true;
    }
    return changed;
  }

  private runtimeMetadata(record: RuntimePersistentSubagent): SubagentRuntimeMetadata {
    const stored = record.stored;
    let metadata: ReturnType<NonNullable<SubagentPiLaunchPolicy["getResultMetadata"]>>;
    try {
      const state = stored.lastRunId ? this.runs.get(stored.lastRunId)?.state : undefined;
      metadata = this.piLaunchPolicy?.getResultMetadata?.(deepFreeze(cloneStoredSubagent(stored)), state);
    } catch {
      metadata = undefined;
    }
    const handoff = boundedHandoff(metadata?.handoff);
    return {
      kind: "pi",
      ...(handoff ? { handoff } : {}),
      ...(stored.lastRunId ? { runId: stored.lastRunId } : {}),
      ...(stored.sessionFile ? { resultRef: { kind: "pi-session", path: stored.sessionFile } } : {}),
      ...(metadata?.liveUsage ? { liveUsage: metadata.liveUsage } : {}),
      ...(metadata?.report ? { report: metadata.report } : {}),
    };
  }

  private summary(record: RuntimePersistentSubagent): PersistentSubagentSummary {
    const stored = record.stored;
    const state = record.controller?.state;
    const run = record.operation ? this.runs.get(record.operation.id) : undefined;
    const lastRun = stored.lastRunId ? this.runs.get(stored.lastRunId) : undefined;
    const status: PersistentSubagentStatus =
      stored.localLifecycle === "stopped"
        ? "stopped"
        : stored.localLifecycle === "unavailable"
          ? "stopping"
          : run && !terminalRun(run)
            ? run.state === "starting"
              ? "starting"
              : "running"
            : state?.connected && state.busy
              ? "running"
              : state?.lifecycle === "starting"
                ? "starting"
                : stored.activeBlocker || lastRun?.state === "blocked"
                  ? "blocked"
                  : !record.controller
                    ? "dormant"
                    : state?.connected
                      ? "idle"
                      : "error";
    return {
      id: stored.id,
      name: stored.name,
      runtime: "pi",
      purpose: stored.purpose,
      ...(stored.persona ? { persona: stored.persona.name } : {}),
      lifetime: stored.lifetime,
      ...(stored.activeBlocker ? { blocker: { ...stored.activeBlocker } } : {}),
      status,
      ...(state?.model
        ? { model: `${state.model.provider}/${state.model.id}` }
        : stored.model
          ? { model: stored.model }
          : {}),
      thinking: state?.connected ? state.thinking : stored.thinking,
      ...(stored.sessionFile ? { sessionFile: stored.sessionFile } : {}),
      ...(stored.lastRunId ? { runId: stored.lastRunId } : {}),
      createdAt: stored.createdAt,
      lastActiveAt: stored.lastActiveAt,
    };
  }

  private pruneStoppedRecords(): string[] {
    const removedIds: string[] = [];
    const stopped = [...this.records.values()]
      .filter((record) => record.stored.localLifecycle === "stopped")
      .reverse()
      .sort((left, right) => right.stored.lastActiveAt - left.stored.lastActiveAt);
    for (const record of stopped.slice(MAX_RETAINED_STOPPED_SUBAGENTS)) {
      this.records.delete(record.stored.id);
      removedIds.push(record.stored.id);
    }
    return removedIds;
  }

  private persist(): void {
    if (this.shuttingDown || !this.ownerSessionId) return;
    const mutation = this.currentMutation();
    if (!mutation) return;
    if (this.deferredPersistenceDepth > 0) {
      this.deferredMutation = mutation;
      return;
    }
    this.pi.appendEntry(REGISTRY_ENTRY_TYPE, mutation);
    this.markPersisted();
  }

  private persistDurable(allowDuringShutdown = false): void {
    if ((this.shuttingDown && !allowDuringShutdown) || !this.ownerSessionId) return;
    const mutation = this.currentMutation();
    if (!mutation) return;
    this.pi.appendEntry(REGISTRY_ENTRY_TYPE, mutation);
    this.markPersisted();
    this.deferredMutation = undefined;
  }

  private currentMutation(): RegistryMutation | undefined {
    if (!this.ownerSessionId) return undefined;
    const upserts: StoredSubagent[] = [];
    const currentFingerprints = new Map<string, string>();
    for (const { stored } of this.records.values()) {
      const fingerprint = storedFingerprint(stored);
      currentFingerprints.set(stored.id, fingerprint);
      if (this.persistedFingerprints.get(stored.id) !== fingerprint) {
        upserts.push(cloneStoredSubagent(stored));
      }
    }
    const removedIds = [
      ...new Set([
        ...[...this.persistedFingerprints.keys()].filter((id) => !currentFingerprints.has(id)),
        ...this.pendingRestoreRemovedIds,
      ]),
    ];
    const runs = [...this.runReferences.values()].filter(
      (reference) => this.persistedRunReferences.get(reference.id) !== reference.path,
    );
    if (upserts.length === 0 && removedIds.length === 0 && runs.length === 0) return undefined;
    return {
      version: SUBAGENT_REGISTRY_VERSION,
      ownerSessionId: this.ownerSessionId,
      revision: ++this.mutationRevision,
      upserts,
      removedIds,
      ...(runs.length ? { runs: runs.map((reference) => ({ ...reference })) } : {}),
    };
  }

  private markPersisted(): void {
    this.pendingRestoreRemovedIds.clear();
    this.persistedFingerprints.clear();
    this.persistedRunReferences.clear();
    for (const reference of this.runReferences.values()) this.persistedRunReferences.set(reference.id, reference.path);
    for (const { stored } of this.records.values()) {
      this.persistedFingerprints.set(stored.id, storedFingerprint(stored));
    }
  }

  private ensureOwner(ctx: ExtensionContext): void {
    if (this.shuttingDown) throw new Error("Persistent subagent registry is shutting down");
    const ownerSessionId = ctx.sessionManager.getSessionId();
    if (!this.ownerSessionId) {
      this.ownerSessionId = ownerSessionId;
      this.artifactRoot = path.resolve(this.sessionDir(ctx));
    }
    if (this.ownerSessionId !== ownerSessionId) {
      throw new Error("Persistent subagent registry belongs to a different parent session");
    }
  }

  private nextName(base: string): string {
    const normalized =
      base
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "") || "subagent";
    const used = new Set([...this.records.values()].map((record) => record.stored.name));
    if (!used.has(normalized)) return normalized;
    for (let index = 2; index < 10_000; index++) {
      const candidate = `${normalized}-${index}`;
      if (!used.has(candidate)) return candidate;
    }
    throw new Error(`Could not allocate a unique subagent name for ${base}`);
  }

  private sessionDir(ctx: ExtensionContext): string {
    const owner = this.ownerSessionId ?? ctx.sessionManager.getSessionId();
    const parentSessionFile = ctx.sessionManager.getSessionFile();
    const base = parentSessionFile
      ? path.dirname(parentSessionFile)
      : path.join(getAgentDir(), "sessions", "subagents");
    return path.join(base, "persistent-subagents", owner);
  }
}

export function formatSubagentSummary(summary: PersistentSubagentSummary): string {
  const persona = summary.persona ? ` · ${summary.persona}` : "";
  const model = summary.model ? ` · ${summary.model}` : "";
  const blocker = summary.blocker ? ` · needs: ${summary.blocker.need}` : "";
  return `${summary.name} (${summary.id}) · ${summary.runtime} · ${summary.status} · ${summary.lifetime} · purpose: ${summary.purpose}${persona}${model}${blocker}`;
}

export function registryErrorMessage(error: unknown): string {
  return errorMessage(error);
}
