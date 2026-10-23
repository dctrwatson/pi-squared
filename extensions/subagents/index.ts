/**
 * Persistent Pi subagents.
 *
 * Personas are reusable templates. Each subagent instance owns an isolated,
 * persisted Pi RPC session that the parent model and user can both revisit.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { StringEnum, type Usage } from "@earendil-works/pi-ai";
import {
    getAgentDir,
    parseFrontmatter,
    truncateHead,
    type ExtensionAPI,
    type ExtensionCommandContext,
    type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { registerArgumentCommand } from "../support/command-support.ts";
import type { ToolFailureDetails } from "../agent-tools/tool-result.ts";
import { getForkSourceFailureDetails } from "./fork.ts";
import type { SubagentBackendFactory, SubagentRuntime, SubagentThinkingLevel, SubagentUsage } from "./backend.ts";
import { DEFAULT_CURSOR_MODEL, DEFAULT_CURSOR_THINKING } from "./cursor-models.ts";
import { hasSubagentDetailsAvailable } from "./completion.ts";
import {
    BUNDLED_PERSONA_DIRECTORY,
    getSubagentCommandArgumentCompletions,
    loadSubagentPersonas,
    loadSubagentPersonasFromDirectories,
    parseSubagentCommandArgs,
    SUBAGENT_COMMAND_HELP_TEXT,
    SUBAGENT_LIFETIMES,
    type SubagentPersona,
    type SubagentLifetime,
} from "./personas.ts";
import {
    formatSubagentSummary,
    MAX_CONCURRENT_SUBAGENTS,
    MAX_RETAINED_SUBAGENTS,
    normalizeSubagentPurpose,
    PersistentSubagentRegistry,
    normalizeSubagentTargetContract,
    registryErrorMessage,
    CURSOR_DELIVERY_RECEIPT_VERSION,
    SUBAGENT_CURSOR_DELIVERY_RECEIPT_KEY,
    SUBAGENT_REGISTRY_TOOL_DETAILS_KEY,
    SubagentCursorPromptFailure,
    type CursorSubagentLifecyclePort,
    type CursorDeliveryReceipt,
    type PersistentSubagentSummary,
    type SubagentPersonaMetadata,
    type StoredSubagent,
    type SubagentPiLaunchPolicy,
    type SubagentPromptRecovery,
} from "./registry.ts";

export {
    BUNDLED_PERSONA_DIRECTORY,
    buildSubagentProcessArgs,
    formatSubagentModelScope,
    formatSubagentContinuityPrompt,
    getSubagentCommandArgumentCompletions,
    loadSubagentPersonas,
    loadSubagentPersonasFromDirectories,
    parseSubagentCommandArgs,
    SUBAGENT_COMMAND_HELP_TEXT,
    SUBAGENT_EXTENSION_PATHS,
    type CursorPersonaRepository,
    type SubagentContextMode,
    type SubagentPersona,
    type SubagentPersonaDiscovery,
    type SubagentProcessOptions,
    type SubagentScopedModel,
    SUBAGENT_LIFETIMES,
    type SubagentThinkingLevel,
    type SubagentLifetime,
} from "./personas.ts";
export {
    parseSubagentBlockerResponse,
    type ActiveSubagentBlocker,
    type ParsedSubagentBlocker,
} from "./blockers.ts";
export { getPiInvocation } from "./rpc.ts";
export {
    SubagentBackendError,
    type SubagentBackend,
    type SubagentBackendCapabilities,
    type SubagentBackendErrorCode,
    type SubagentBackendEvent,
    type SubagentBackendFactory,
    type SubagentBackendState,
    type SubagentModel,
    type SubagentPromptRequestResult,
    type SubagentRun,
    type SubagentRunCompletion,
    type SubagentRuntime,
    type SubagentProcessEnvironment,
    type SubagentProcessInvocation,
} from "./backend.ts";
export { getSubagentPanelWidths } from "./ui.ts";
export {
    CursorCloudBackend,
    createCursorSubagentLifecyclePort,
    type CursorCloudBackendConfiguration,
} from "./cursor-backend.ts";
export { createSubagentBackend } from "./backend-factory.ts";
export {
    CursorSdkGateway,
    loadCursorSdkPort,
    mapCursorSdkError,
    requireCursorApiKey,
    type CursorSdkGatewayOptions,
    type CursorSdkLoader,
    type CursorSdkPort,
    type CursorSdkAgent,
    type CursorSdkRun,
} from "./cursor-sdk.ts";
export {
    buildCursorRepositoryList,
    CursorConnectedRepositoryLookup,
    detectCursorPrimaryRepository,
    normalizeCursorGitHubUrl,
    normalizeCursorStartingRef,
    systemGitCommandPort,
    type CursorPrimaryRepository,
    type CursorRepository,
    type GitCommandPort,
    type GitCommandResult,
} from "./cursor-repositories.ts";
export {
    DEFAULT_CURSOR_MODEL,
    DEFAULT_CURSOR_THINKING,
    CursorModelCatalog,
    normalizeCursorModelCatalog,
    persistableCursorModelSelection,
    type CursorCatalogModel,
    type CursorCatalogParameter,
    type CursorCatalogVariant,
    type CursorModelCatalogClient,
    type CursorModelParameterSelection,
    type CursorPanelModel,
    type CursorResolvedModel,
    type PersistedCursorModelSelection,
} from "./cursor-models.ts";
export {
    buildCursorCloudBootstrap,
    buildCursorCloudFollowUp,
    createCursorForkHandoff,
    createCursorForkHandoffFromSession,
    createCursorForkHandoffWithPiSummary,
    createPiCursorForkSummaryGenerator,
    omitCursorRepositorySource,
    persistableCursorForkHandoff,
    prepareCursorForkSummarySource,
    redactCursorHandoffCredentials,
    type CursorBootstrapOptions,
    type CursorBranchSummaryPrimitive,
    type CursorForkHandoff,
    type CursorForkHandoffMetadata,
    type CursorForkParentSession,
    type CursorForkSummaryGenerator,
    type CursorPiForkContext,
    type CursorPiForkSummaryGeneratorOptions,
    type PersistedCursorForkHandoff,
} from "./cursor-context.ts";
export {
    createActiveTurnForkSnapshot,
    getForkSourceFailureDetails,
    selectForkSnapshotEntries,
    type ForkSourceFailureCategory,
    type ForkSourceValidationFailureProtocol,
    type FreshForkFallback,
    type ModelForkContext,
    type ParentForkSnapshot,
} from "./fork.ts";
export {
    formatSubagentSummary,
    MAX_CONCURRENT_SUBAGENTS,
    MAX_PERSISTENT_SUBAGENTS,
    MAX_RETAINED_SUBAGENTS,
    MAX_RETAINED_STOPPED_SUBAGENTS,
    CURSOR_DELIVERY_RECEIPT_VERSION,
    SUBAGENT_CURSOR_DELIVERY_RECEIPT_KEY,
    SUBAGENT_REGISTRY_TOOL_DETAILS_KEY,
    SUBAGENT_REGISTRY_VERSION,
    PersistentSubagentRegistry,
    SubagentCursorPromptFailure,
    type CursorSubagentLifecyclePort,
    type CursorSubagentReconciliation,
    type CursorSubagentStopOutcome,
    type CursorSubagentStopProgress,
    type StoredCursorSubagent,
    type StoredPiSubagent,
    type StoredSubagent,
    type SubagentPiLaunchPolicy,
    type SubagentPiLaunchPolicyInput,
    type SubagentPiLaunchPolicyResult,
    type SubagentPersonaMetadata,
    type SubagentTargetContract,
    type PersistentSubagentStatus,
    type PersistentSubagentSummary,
    type SubagentRuntimeMetadata,
    type CursorRemoteMetadata,
    type CursorDeliveryReceipt,
} from "./registry.ts";

const MAX_PARENT_CONTEXT_CHARS = 8_000;
// Inline delivery thresholds, not limits on report generation.
export const MAX_SUBAGENT_RESPONSE_BYTES = 16 * 1_024;
export const MAX_SUBAGENT_RESPONSE_LINES = 400;
const MAX_SUBAGENT_ERROR_BYTES = 2_000;
export function resolveSubagentCreationSettings(
    persona?: SubagentPersona,
    runtime: SubagentRuntime = persona?.runtime ?? "pi",
): { model: string; thinking: SubagentThinkingLevel } {
    return {
        model: persona?.model ?? (runtime === "cursor-cloud" ? DEFAULT_CURSOR_MODEL : "openai-codex/gpt-6.1-sol"),
        thinking: persona?.thinking ?? (runtime === "cursor-cloud" ? DEFAULT_CURSOR_THINKING : "xhigh"),
    };
}

type SubagentErrorCode = "INVALID_INPUT" | "CANCELLED" | "SUBAGENT_FAILED";

const SubagentParameters = Type.Object({
    action: StringEnum(["create", "list", "prompt", "result", "status", "stop"] as const),
    id: Type.Optional(Type.String({ maxLength: 64, description: "Existing name or ID" })),
    name: Type.Optional(Type.String({ maxLength: 64, description: "New instance name" })),
    purpose: Type.Optional(Type.String({ maxLength: 240, description: "Stable objective for creation and reuse" })),
    persona: Type.Optional(Type.String({
        maxLength: 64,
        description: "Exact listed persona; required for Pi",
    })),
    runtime: Type.Optional(StringEnum(["pi", "cursor-cloud"] as const, {
        description: "Runtime; persona-less create requires cursor-cloud",
    })),
    lifetime: Type.Optional(StringEnum(SUBAGENT_LIFETIMES, {
        description: "task default; one-shot needs prompt",
    })),
    mode: Type.Optional(StringEnum(["fresh", "fork"] as const, {
        description: "fresh default; fork parent history",
    })),
    skills: Type.Optional(Type.Array(Type.String({ maxLength: 64 }), {
        maxItems: 20,
        description: "Exact discovered parent skill names (Pi only)",
    })),
    target_contract: Type.Optional(Type.Object({
        targets: Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { maxItems: 20 }),
    }, { additionalProperties: false, description: "Host may enforce" })),
    prompt: Type.Optional(Type.String({ description: "Current request; starts create or prompt" })),
    wait_for_result: Type.Optional(Type.Boolean({ description: "Wait for prompt result (default true); false returns after start; use result" })),
    context: Type.Optional(Type.String({
        maxLength: MAX_PARENT_CONTEXT_CHARS,
        description: "Concise background sent only with prompt; required by some personas first",
    })),
    kind: Type.Optional(StringEnum(["subagents", "personas"] as const, {
        description: "List type",
    })),
    offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 10_000, description: "List offset" })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: "List count; 20 default" })),
});

type SubagentToolInput = Static<typeof SubagentParameters>;

function prepareSubagentArguments(rawInput: unknown): SubagentToolInput {
    if (typeof rawInput !== "object" || rawInput === null || Array.isArray(rawInput)) {
        return { action: "list", context: "invalid input" };
    }
    const prepared = { ...rawInput } as Record<string, unknown>;
    const stringFields = ["id", "name", "purpose", "persona", "prompt", "context"] as const;
    const invalidString = stringFields.some((field) => prepared[field] !== undefined && typeof prepared[field] !== "string");
    const maximumLengths = { id: 64, name: 64, purpose: 240, persona: 64, context: MAX_PARENT_CONTEXT_CHARS } as const;
    const invalidLength = Object.entries(maximumLengths).some(([field, maximum]) => (
        typeof prepared[field] === "string" && prepared[field].length > maximum
    ));
    const invalidWaitForResult = prepared.wait_for_result !== undefined && typeof prepared.wait_for_result !== "boolean";
    const invalidAction = !["create", "list", "prompt", "result", "status", "stop"].includes(prepared.action as string);
    const invalidRuntime = prepared.runtime !== undefined && !["pi", "cursor-cloud"].includes(prepared.runtime as string);
    const invalidLifetime = prepared.lifetime !== undefined && !SUBAGENT_LIFETIMES.includes(prepared.lifetime as SubagentLifetime);
    const invalidMode = prepared.mode !== undefined && !["fresh", "fork"].includes(prepared.mode as string);
    const invalidSkills = prepared.skills !== undefined && (!Array.isArray(prepared.skills)
        || prepared.skills.length > 20
        || prepared.skills.some((skill) => typeof skill !== "string" || skill.length > 64));
    let invalidTargetContract = false;
    if (prepared.target_contract !== undefined) {
        try { normalizeSubagentTargetContract(prepared.target_contract); }
        catch { invalidTargetContract = true; }
    }
    const invalidKind = prepared.kind !== undefined && !["subagents", "personas"].includes(prepared.kind as string);
    const invalidOffset = prepared.offset !== undefined && (!Number.isInteger(prepared.offset) || (prepared.offset as number) < 0 || (prepared.offset as number) > 10_000);
    const invalidLimit = prepared.limit !== undefined && (!Number.isInteger(prepared.limit) || (prepared.limit as number) < 1 || (prepared.limit as number) > 50);
    if (invalidString || invalidLength || invalidWaitForResult || invalidAction || invalidRuntime || invalidLifetime || invalidMode || invalidSkills || invalidTargetContract || invalidKind || invalidOffset || invalidLimit) {
        return { action: "list", context: "invalid input" };
    }
    return prepared as SubagentToolInput;
}

function subagentFailure(error: unknown, signal: AbortSignal | undefined): {
    content: [{ type: "text"; text: string }];
    details: ToolFailureDetails<"subagent", SubagentErrorCode>;
} {
    const forkSourceError = getForkSourceFailureDetails(error);
    const message = forkSourceError?.message ?? (error instanceof Error ? error.message : String(error));
    const code: SubagentErrorCode = signal?.aborted
        ? "CANCELLED"
        : /(^context |^runtime |^lifetime |^mode |^skills? |^target_contract |^offset |^persona |^purpose |^one-shot |^id |^prompt |^No pending asynchronous result|^Result for .* is (?:already being delivered|pending)|^No subagent personas|^Unknown subagent (?:persona|skill)|^Ambiguous subagent skill|^Selected skill|^Persona-less|is not valid|requires an accompanying|wait_for_result)/.test(message)
            ? "INVALID_INPUT"
            : "SUBAGENT_FAILED";
    const bounded = Buffer.byteLength(message) <= MAX_SUBAGENT_ERROR_BYTES
        ? message
        : `${utf8Prefix(message, MAX_SUBAGENT_ERROR_BYTES - 3)}...`;
    const display = bounded.replace(/[\u0000-\u001f\u007f-\u009f\[\]]/g, (character) => {
        if (character === "\n") return "\\n";
        if (character === "\r") return "\\r";
        if (character === "\t") return "\\t";
        if (character === "[") return "\\[";
        if (character === "]") return "\\]";
        return `\\u${(character.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`;
    });
    const prefix = `[subagent error: ${code}; `;
    const displayBytes = MAX_SUBAGENT_ERROR_BYTES - Buffer.byteLength(prefix, "utf8") - 1;
    const safeDisplay = Buffer.byteLength(display, "utf8") <= displayBytes
        ? display
        : `${utf8Prefix(display, displayBytes - 3)}...`;
    const details = {
        ok: false as const,
        tool: "subagent" as const,
        error: {
            code,
            message: bounded,
            ...(forkSourceError ? { category: forkSourceError.category, recovery_action: forkSourceError.recoveryAction } : {}),
        },
    };
    return {
        content: [{ type: "text", text: `${prefix}${safeDisplay}]` }],
        details,
    };
}

const MAX_DIAGNOSTIC_NAMES = 20;
const MAX_DIAGNOSTIC_NAME_CHARS = 128;

function boundedNames(values: readonly string[]): { names: string[]; omitted: number } {
    const unique = [...new Set(values.filter((value) => typeof value === "string" && value.trim()
        && value.length <= MAX_DIAGNOSTIC_NAME_CHARS && !/\p{Cc}/u.test(value)))];
    return { names: unique.slice(0, MAX_DIAGNOSTIC_NAMES), omitted: Math.max(0, unique.length - MAX_DIAGNOSTIC_NAMES) };
}

function allowedPersonaHint(personas: readonly SubagentPersona[]): string {
    const { names, omitted } = boundedNames(personas.map((persona) => persona.name));
    return names.length === 0 ? "none" : `${names.join(", ")}${omitted ? `, plus ${omitted} more` : ""}`;
}

function allowedSkillHint(skills: readonly ParentDiscoveredSkill[]): string {
    const { names, omitted } = boundedNames(skills.map((skill) => skill.name));
    return names.length === 0 ? "none" : `${names.join(", ")}${omitted ? `, plus ${omitted} more` : ""}`;
}

function personaByName(personas: readonly SubagentPersona[], name: string | undefined): SubagentPersona {
    if (personas.length === 0) {
        throw new Error("No subagent personas are configured; create requires an existing persona");
    }
    const requested = name?.trim();
    if (!requested) {
        throw new Error('persona is required for create; list personas with action "list" and kind "personas"');
    }
    const persona = personas.find((candidate) => candidate.name === requested);
    if (persona) return persona;
    throw new Error(`Unknown subagent persona "${requested}"; allowed personas: ${allowedPersonaHint(personas)}. List personas with action "list" and kind "personas"`);
}

export interface ParentDiscoveredSkill {
    name: string;
    filePath: string;
}

interface SkillFrontmatter extends Record<string, unknown> {
    name?: unknown;
}

function declaredSkillName(filePath: string): string | undefined {
    try {
        const { frontmatter } = parseFrontmatter<SkillFrontmatter>(fs.readFileSync(filePath, "utf8"));
        return typeof frontmatter.name === "string" && frontmatter.name.trim()
            ? frontmatter.name.trim()
            : undefined;
    } catch {
        return undefined;
    }
}

function canonicalPath(filePath: string): string {
    try {
        return fs.realpathSync.native(filePath);
    } catch {
        return path.resolve(filePath);
    }
}

export function validateSelectedPersonaSkills(
    persona: SubagentPersona | undefined,
    requestedNames: readonly string[] | undefined,
    discoveredSkills: readonly ParentDiscoveredSkill[],
): void {
    if (!persona || !requestedNames?.length) return;

    const selectedByName = new Map(
        discoveredSkills
            .filter((skill) => requestedNames.includes(skill.name))
            .map((skill) => [skill.name, canonicalPath(skill.filePath)]),
    );
    for (const personaSkillPath of persona.skills) {
        const name = declaredSkillName(personaSkillPath);
        const selectedPath = name ? selectedByName.get(name) : undefined;
        if (!name || !selectedPath || selectedPath === canonicalPath(personaSkillPath)) continue;
        throw new Error(
            `Selected skill "${name}" conflicts with persona "${persona.name}", which declares the same skill name from a different path; omit the selected skill or use a different persona. Allowed skills: ${allowedSkillHint(discoveredSkills)}`,
        );
    }
}

export function resolveSelectedSubagentSkills(
    requestedNames: readonly string[] | undefined,
    discoveredSkills: readonly ParentDiscoveredSkill[],
): string[] {
    const resolved: string[] = [];
    const names = new Set<string>();
    for (const name of requestedNames ?? []) {
        if (names.has(name)) continue;
        names.add(name);
        const matches = discoveredSkills.filter((skill) => skill.name === name);
        if (matches.length === 0) {
            throw new Error(`Unknown subagent skill "${name}"; use an exact parent skill name. Allowed skills: ${allowedSkillHint(discoveredSkills)}`);
        }
        if (matches.length > 1) {
            throw new Error(`Ambiguous subagent skill "${name}"; use a unique exact parent skill name. Allowed skills: ${allowedSkillHint(discoveredSkills)}`);
        }
        const filePath = matches[0]!.filePath;
        if (!resolved.includes(filePath)) resolved.push(filePath);
    }
    return resolved;
}

function validatePersonaLessModelCreate(params: SubagentToolInput): void {
    if (params.runtime !== "cursor-cloud") {
        throw new Error("Persona-less Pi create is not valid; list personas and select by output. Use explorer for investigation or advice; worker only for explicitly assigned changes or state-changing workflows.");
    }
    if (!params.purpose?.trim()) {
        throw new Error("Persona-less Cursor Cloud create requires an explicit purpose");
    }
}

function utf8Prefix(text: string, maxBytes: number): string {
    const bytes = Buffer.from(text, "utf8");
    if (bytes.length <= maxBytes) return text;
    let end = maxBytes;
    while (end > 0 && bytes[end] !== undefined && (bytes[end]! & 0xc0) === 0x80) end--;
    return bytes.subarray(0, end).toString("utf8");
}

function boundedText(text: string, truncationNotice: string): string {
    const maxBytes = MAX_SUBAGENT_RESPONSE_BYTES;
    const maxLines = MAX_SUBAGENT_RESPONSE_LINES;
    const truncated = truncateHead(text, { maxBytes, maxLines });
    if (!truncated.truncated) return truncated.content;

    const suffix = `\n\n[${truncationNotice}]`;
    const contentBytes = Math.max(1, maxBytes - Buffer.byteLength(suffix, "utf8"));
    const bounded = truncateHead(text, {
        maxBytes: contentBytes,
        maxLines: Math.max(1, maxLines - 2),
    });
    const content = bounded.firstLineExceedsLimit
        ? utf8Prefix(text, contentBytes)
        : bounded.content;
    return `${content}${suffix}`;
}

function responseDiscoveryNotice(name: string): string {
    return `Response from ${name} requires progressive discovery; no report body is shown inline. Use action "prompt" with id "${name}" to request a concise overview and numbered section index, then request the sections you need. Do not repeat the underlying task.`;
}

function responseNeedsDiscovery(text: string): boolean {
    return truncateHead(text, {
        maxBytes: MAX_SUBAGENT_RESPONSE_BYTES,
        maxLines: MAX_SUBAGENT_RESPONSE_LINES,
    }).truncated;
}

/** Deliver a whole response or a continuation notice, never a cut-off report. */
export function boundedSubagentResponse(text: string, name: string): string {
    const response = text.trim() || "(no visible response)";
    return responseNeedsDiscovery(response) ? responseDiscoveryNotice(name) : response;
}

function requireText(value: string | undefined, field: string): string {
    const text = value?.trim();
    if (!text) throw new Error(`${field} is required`);
    return text;
}

function parentContext(value: string | undefined): string | undefined {
    const context = value?.trim();
    if (!context) return undefined;
    if (context.length > MAX_PARENT_CONTEXT_CHARS) {
        throw new Error(`context exceeds ${MAX_PARENT_CONTEXT_CHARS} characters`);
    }
    return context;
}

export function formatSubagentRequest(prompt: string, context?: string): string {
    const request = prompt.trim();
    const background = context?.trim();
    if (!background) return request;
    return `## Parent-provided context\n\n${background}\n\n## Request\n\n${request}`;
}

function requiredContextError(persona: SubagentPersona): Error {
    return new Error(
        `${persona.name} requires context before its first parent prompt: ${persona.contextRequirements}. Retry with context.`,
    );
}

function formatSubagentStopResult(summary: PersistentSubagentSummary): string {
    switch (summary.status) {
        case "stopped":
            return `Stopped ${summary.name}.`;
        case "archive-pending":
            return `Cancellation was confirmed for ${summary.name}, but archival is pending. Retry action "stop".`;
        case "remote-state-unknown":
            return `Stop for ${summary.name} is not confirmed because remote state is unknown. Use action "status", then retry action "stop".`;
        case "stopping":
            return `Stopping ${summary.name}. Use action "status" to confirm completion.`;
        default:
            return `Stop for ${summary.name} is not complete (${summary.status}). Use action "status", then retry action "stop".`;
    }
}

function formatSubagentForModel(summary: PersistentSubagentSummary, includeRuntime = false): string {
    const blocker = summary.blocker
        ? `; blocked: ${summary.blocker.reason}; needs: ${summary.blocker.need}`
        : "";
    const runtime = includeRuntime ? `${summary.runtime}, ` : "";
    return `${summary.name} [${runtime}${summary.status}, ${summary.lifetime}]: ${summary.purpose}${blocker}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

const MAX_PERSONA_METADATA_ITEMS = 20;
const MAX_PERSONA_METADATA_VALUE_CHARS = 128;

function readPersonaMetadata(
    policy: SubagentPiLaunchPolicy | undefined,
    persona: SubagentPersona,
): SubagentPersonaMetadata | undefined {
    if (!policy?.getPersonaMetadata) return undefined;
    const input = Object.freeze({
        ...persona,
        extensions: Object.freeze([...persona.extensions]),
        skills: Object.freeze([...persona.skills]),
        ...(persona.cursorMcps ? { cursorMcps: Object.freeze([...persona.cursorMcps]) } : {}),
        ...(persona.cursorRepos ? {
            cursorRepos: Object.freeze(persona.cursorRepos.map((repository) => Object.freeze({ ...repository }))),
        } : {}),
    });
    try {
        const raw: unknown = policy.getPersonaMetadata(input);
        if (!isRecord(raw) || Object.keys(raw).some((key) => key !== "skills" && key !== "tools")) return undefined;
        const values = (key: "skills" | "tools"): readonly string[] | undefined => {
            if (!Object.hasOwn(raw, key) || raw[key] === undefined) return undefined;
            const list = raw[key];
            if (!Array.isArray(list) || list.length > MAX_PERSONA_METADATA_ITEMS
                || list.some((value) => typeof value !== "string" || !value.trim()
                    || value.length > MAX_PERSONA_METADATA_VALUE_CHARS || /\p{Cc}/u.test(value))) return undefined;
            return Object.freeze([...list]) as string[];
        };
        const skills = values("skills");
        const tools = values("tools");
        if ((Object.hasOwn(raw, "skills") && raw.skills !== undefined && skills === undefined)
            || (Object.hasOwn(raw, "tools") && raw.tools !== undefined && tools === undefined)) return undefined;
        if (skills === undefined && tools === undefined) return undefined;
        return Object.freeze({ ...(skills === undefined ? {} : { skills }), ...(tools === undefined ? {} : { tools }) });
    } catch {
        return undefined;
    }
}

export function formatPersonaForModel(persona: SubagentPersona, metadata?: SubagentPersonaMetadata): string {
    const requirement = persona.contextRequirements
        ? ` [context required: ${persona.contextRequirements}]`
        : "";
    const displayMetadata = [
        ...(metadata?.skills?.length ? [`skills: ${metadata.skills.join(", ")}`] : []),
        ...(metadata?.tools?.length ? [`tools: ${metadata.tools.join(", ")}`] : []),
    ];
    const metadataText = displayMetadata.length ? ` [${displayMetadata.join("; ")}]` : "";
    return `${persona.name} [${persona.runtime}]: ${normalizeSubagentPurpose(persona.description)}${requirement}${metadataText}`;
}

export type SubagentsCommandArgs =
    | { action: "open" | "stop"; target: string }
    | { action: "enable" | "disable"; target: "" }
    | { action: "open"; target: ""; error: string };

const SUBAGENT_ACTION_FIELDS: Record<string, ReadonlySet<string>> = {
    create: new Set(["action", "name", "purpose", "persona", "runtime", "lifetime", "mode", "skills", "target_contract", "prompt", "context", "wait_for_result"]),
    list: new Set(["action", "kind", "offset", "limit"]),
    prompt: new Set(["action", "id", "prompt", "context", "wait_for_result"]),
    result: new Set(["action", "id"]),
    status: new Set(["action", "id"]),
    stop: new Set(["action", "id"]),
};

function validateSubagentActionFields(params: Record<string, unknown>): void {
    const action = typeof params.action === "string" ? params.action : "";
    const allowed = SUBAGENT_ACTION_FIELDS[action];
    if (!allowed) return;
    const invalid = Object.entries(params)
        .filter(([key, value]) => value !== undefined && !allowed.has(key))
        .map(([key]) => key);
    if (invalid.length > 0) {
        throw new Error(`${invalid.join(", ")} ${invalid.length === 1 ? "is" : "are"} not valid for subagent action "${action}"`);
    }
}

function deferredRegistryDetails(mutation: unknown): Record<string, unknown> {
    return mutation === undefined ? {} : { [SUBAGENT_REGISTRY_TOOL_DETAILS_KEY]: mutation };
}

/** The Pi tool protocol has no representation for partial usage. Omit it rather
 * than turn unreported Cloud fields into confirmed zero values. */
function completeToolUsage(usage: SubagentUsage): Usage | undefined {
    if (usage.input === undefined || usage.output === undefined || usage.cacheRead === undefined
        || usage.cacheWrite === undefined || usage.totalTokens === undefined
        || usage.cost?.input === undefined || usage.cost.output === undefined
        || usage.cost.cacheRead === undefined || usage.cost.cacheWrite === undefined || usage.cost.total === undefined) return undefined;
    return {
        input: usage.input,
        output: usage.output,
        cacheRead: usage.cacheRead,
        cacheWrite: usage.cacheWrite,
        totalTokens: usage.totalTokens,
        cost: {
            input: usage.cost.input,
            output: usage.cost.output,
            cacheRead: usage.cost.cacheRead,
            cacheWrite: usage.cost.cacheWrite,
            total: usage.cost.total,
        },
    };
}

/** Keep reported partial Cloud fields in details without inventing accounting values. */
function partialToolUsage(usage: SubagentUsage): SubagentUsage | undefined {
    const cost = usage.cost;
    const partialCost = cost && (cost.input !== undefined || cost.output !== undefined
        || cost.cacheRead !== undefined || cost.cacheWrite !== undefined || cost.total !== undefined)
        ? {
            ...(cost.input !== undefined ? { input: cost.input } : {}),
            ...(cost.output !== undefined ? { output: cost.output } : {}),
            ...(cost.cacheRead !== undefined ? { cacheRead: cost.cacheRead } : {}),
            ...(cost.cacheWrite !== undefined ? { cacheWrite: cost.cacheWrite } : {}),
            ...(cost.total !== undefined ? { total: cost.total } : {}),
        }
        : undefined;
    const partial = {
        ...(usage.input !== undefined ? { input: usage.input } : {}),
        ...(usage.output !== undefined ? { output: usage.output } : {}),
        ...(usage.cacheRead !== undefined ? { cacheRead: usage.cacheRead } : {}),
        ...(usage.cacheWrite !== undefined ? { cacheWrite: usage.cacheWrite } : {}),
        ...(usage.totalTokens !== undefined ? { totalTokens: usage.totalTokens } : {}),
        ...(usage.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
        ...(partialCost ? { cost: partialCost } : {}),
    };
    return Object.keys(partial).length > 0 ? partial : undefined;
}

function incompleteResponseReason(result: {
    text: string;
    responseProduced?: boolean;
    handledWithoutAgent?: boolean;
    stopReason?: string;
    truncated?: true;
}): string | undefined {
    if (result.handledWithoutAgent) return "the prompt was handled without an agent response";
    const responseProduced = result.responseProduced ?? Boolean(result.text.trim());
    if (!responseProduced || !result.text.trim()) return "the subagent produced no visible response";
    if (result.truncated) return "the retained completion reached its size limit";
    if (result.stopReason === "length") return "the model reached its output limit";
    if (result.stopReason && result.stopReason !== "stop") {
        return `the model stopped with reason ${result.stopReason}`;
    }
    return undefined;
}

export function parseSubagentsCommandArgs(args: string): SubagentsCommandArgs {
    const trimmed = args.trim();
    if (!trimmed) return { action: "open", target: "" };
    const [first, ...rest] = trimmed.split(/\s+/);
    if (first === "--stop") return { action: "stop", target: rest.join(" ") };
    if (first === "--enable" || first === "--disable") {
        if (rest.length > 0) {
            return { action: "open", target: "", error: `${first} does not accept a target` };
        }
        return { action: first === "--enable" ? "enable" : "disable", target: "" };
    }
    if (first?.startsWith("--")) {
        return { action: "open", target: "", error: `Unknown subagents option: ${first}` };
    }
    return { action: "open", target: trimmed };
}

const SUBAGENTS_HELP_TEXT = `Usage: /subagents [name-or-id]
       /subagents --stop [name-or-id]
       /subagents --enable | --disable

name-or-id: Open an active subagent.
--stop: Stop an active subagent.
--enable, --disable: Enable or disable the model subagent tool.
--help, -h: Show this help.`;
const SUBAGENTS_COMMAND_COMPLETIONS: readonly AutocompleteItem[] = [
    { value: "--stop", label: "--stop", description: "Stop an active subagent" },
    { value: "--enable", label: "--enable", description: "Enable the model subagent tool" },
    { value: "--disable", label: "--disable", description: "Disable the model subagent tool" },
];
const MAX_SUBAGENT_COMPLETION_DESCRIPTION_CHARS = 80;

function subagentCompletionDescription(subagent: PersistentSubagentSummary): string {
    const purpose = subagent.purpose.trim();
    if (!purpose) return subagent.status;
    const abbreviatedPurpose = purpose.length <= MAX_SUBAGENT_COMPLETION_DESCRIPTION_CHARS
        ? purpose
        : `${purpose.slice(0, MAX_SUBAGENT_COMPLETION_DESCRIPTION_CHARS - 3)}...`;
    return `${subagent.status}: ${abbreviatedPurpose}`;
}

function subagentTargetCompletions(
    targetPrefix: string,
    valuePrefix: string,
    subagents: readonly PersistentSubagentSummary[],
): AutocompleteItem[] {
    return subagents
        .filter((subagent) => subagent.status !== "stopped")
        .slice(0, MAX_RETAINED_SUBAGENTS)
        .flatMap((subagent) => {
            const target = subagent.name.startsWith(targetPrefix)
                ? subagent.name
                : subagent.id.startsWith(targetPrefix)
                    ? subagent.id
                    : undefined;
            if (!target) return [];
            return [{
                value: `${valuePrefix}${target}`,
                label: target === subagent.name ? subagent.name : `${subagent.name} (${subagent.id})`,
                description: subagentCompletionDescription(subagent),
            }];
        });
}

function getSubagentsArgumentCompletions(
    argumentPrefix: string,
    subagents: readonly PersistentSubagentSummary[],
): AutocompleteItem[] | null {
    const stopMatch = argumentPrefix.match(/^--stop\s+(.*)$/);
    if (stopMatch) {
        const targetPrefix = stopMatch[1] ?? "";
        if (/\s/.test(targetPrefix)) return null;
        const completions = subagentTargetCompletions(targetPrefix, "--stop ", subagents);
        return completions.length > 0 ? completions : null;
    }
    if (/\s/.test(argumentPrefix)) return null;

    const commandCompletions = SUBAGENTS_COMMAND_COMPLETIONS.filter((item) =>
        item.value.startsWith(argumentPrefix));
    const targetCompletions = argumentPrefix.startsWith("--")
        ? []
        : subagentTargetCompletions(argumentPrefix, "", subagents);
    const completions = [...commandCompletions, ...targetCompletions];
    return completions.length > 0 ? completions : null;
}

export const SUBAGENT_EXTENSION_CAPABILITIES = {
    validateRestoredSubagent: true,
    piLaunchPolicy: true,
} as const;

export interface SubagentExtensionOptions {
    readonly personaDirectory?: string;
    /** Validate all restored records before installation or runtime effects. Throw to reject restore. */
    readonly validateRestoredSubagent?: (stored: Readonly<StoredSubagent>) => void;
    /** Control every Pi child launch before the backend is constructed. */
    readonly piLaunchPolicy?: SubagentPiLaunchPolicy;
}

export interface SubagentExtensionTestSeam {
    /** Replace backend construction for isolated extension integration tests. */
    readonly backendFactory?: SubagentBackendFactory;
    /** Replace Cursor lifecycle transport for isolated extension integration tests. */
    readonly cursorLifecycle?: CursorSubagentLifecyclePort;
}

export default function (
    pi: ExtensionAPI,
    options: SubagentExtensionOptions & SubagentExtensionTestSeam = {},
) {
    const discovery = options.personaDirectory
        ? loadSubagentPersonas(options.personaDirectory)
        : loadSubagentPersonasFromDirectories([
            BUNDLED_PERSONA_DIRECTORY,
            path.join(getAgentDir(), "personas"),
        ]);
    const registry = new PersistentSubagentRegistry(
        pi,
        options.backendFactory,
        options.cursorLifecycle,
        options.validateRestoredSubagent,
        options.piLaunchPolicy,
    );
    let parentDiscoveredSkills: ParentDiscoveredSkill[] = [];
    let diagnosticsShown = false;
    const runtimeDetailsFor = (summary: PersistentSubagentSummary) => {
        try {
            return registry.runtimeMetadataFor(summary.id);
        } catch {
            // Test seams and older registry implementations can provide only a summary.
            return { kind: summary.runtime };
        }
    };

    const finalizeModelPrompt = async (
        result: Awaited<ReturnType<PersistentSubagentRegistry["prompt"]>>,
        action: "create" | "prompt" | "result",
        deliveryPrefix = "",
        savedAs = action === "create",
    ) => {
        const policyWarnings = [...new Set(result.policyWarnings ?? [])]
            .map((warning) => warning.trim())
            .filter(Boolean)
            .slice(0, 4);
        const runtimeWarnings = [...new Set(result.runtimeWarnings ?? [])]
            .map((warning) => warning.trim())
            .filter(Boolean)
            .slice(0, 4);
        const warningPrefix = [
            ...(policyWarnings.length ? [`Policy warning: ${policyWarnings.join(" ")}`] : []),
            ...(runtimeWarnings.length ? [`Runtime warning: ${runtimeWarnings.join(" ")}`] : []),
        ].join("\n");
        const visibleResponse = result.text.trim() || "(no visible response)";
        const report = result.metadata?.report?.trim();
        const visible = [warningPrefix, report, visibleResponse].filter(Boolean).join("\n\n");
        const partialUsage = result.summary.runtime === "cursor-cloud"
            ? partialToolUsage(result.usage)
            : undefined;
        const usage = completeToolUsage(result.usage);
        const incomplete = incompleteResponseReason(result);
        const detailsAvailable = hasSubagentDetailsAvailable(result.text);
        const oneShot = result.summary.lifetime === "one-shot" || result.delivery?.archiveAfterDelivery === true;
        const parentResponse = (prefix = "", discoveryRequired = false): string => {
            const combined = `${deliveryPrefix}${prefix ? `${prefix}\n\n` : ""}${visible}`;
            if (!discoveryRequired && !responseNeedsDiscovery(combined)) return combined;
            const blocker = result.summary.blocker;
            const metadata = [
                ...(blocker ? [`BLOCKED: ${blocker.reason}\nNEEDS: ${blocker.need}`] : []),
                deliveryPrefix.trim(),
                prefix,
                responseDiscoveryNotice(result.summary.name),
                warningPrefix,
            ].filter(Boolean).join("\n\n");
            return boundedText(metadata, "Continuation metadata limited; inspect tool-result details for complete warnings.");
        };
        const receiptFor = (
            summary: PersistentSubagentSummary,
            archiveAfterDelivery: boolean,
        ): CursorDeliveryReceipt | undefined => result.delivery
            ? {
                version: CURSOR_DELIVERY_RECEIPT_VERSION,
                subagentId: summary.id,
                runId: result.delivery.runId,
                ...(archiveAfterDelivery ? { archiveAfterDelivery: true } : {}),
            }
            : undefined;
        const detailsFor = (summary: PersistentSubagentSummary, receipt?: CursorDeliveryReceipt) => ({
            // Reuse the settlement snapshot; do not rescan the child transcript after prompt completion.
            runtime: result.metadata ?? runtimeDetailsFor(summary),
            ...(result.artifacts?.length ? { artifacts: result.artifacts } : {}),
            ...(policyWarnings.length ? { policyWarnings } : {}),
            ...(runtimeWarnings.length ? { runtimeWarnings } : {}),
            ...(partialUsage ? { usage: partialUsage } : {}),
            ...(receipt ? { [SUBAGENT_CURSOR_DELIVERY_RECEIPT_KEY]: receipt } : {}),
        });
        const retainedResult = async (reason: string, discoveryRequired = false) => {
            // Persist this lifetime decision before the ToolResult receipt. If this
            // fails, the durable result remains available for a later delivery attempt.
            const retained = await registry.setLifetime(result.summary.id, "task");
            const text = parentResponse(`Retained ${retained.name} as a task because ${reason}.`, discoveryRequired);
            const receipt = receiptFor(retained, false);
            return {
                content: [{ type: "text" as const, text }],
                details: { ok: true, tool: "subagent", action, subagent: retained, ...detailsFor(retained, receipt) },
                ...(usage ? { usage } : {}),
            };
        };

        if (oneShot && result.summary.blocker) return retainedResult("it is blocked");
        if (oneShot && incomplete) return retainedResult(incomplete);
        if (oneShot && detailsAvailable) return retainedResult("it offers further sections");
        const completed = `${deliveryPrefix}Completed one-shot ${result.summary.name}.\n\n${visible}`;
        const cursorCompleted = `${deliveryPrefix}Completed one-shot ${result.summary.name}. Cursor cleanup starts after this result is recorded.\n\n${visible}`;
        const potentialPiCleanup = `\n\n${formatSubagentStopResult({ ...result.summary, status: "remote-state-unknown" })}`;
        // Reserve cleanup text before delivery. Oversized one-shots remain available
        // for progressive discovery instead of delivering a cut-off report.
        const oneShotVisible = result.summary.runtime === "cursor-cloud"
            ? cursorCompleted
            : `${completed}${potentialPiCleanup}`;
        if (oneShot && responseNeedsDiscovery(oneShotVisible)) return retainedResult("its response needs progressive discovery", true);

        if (oneShot) {
            if (result.summary.runtime === "cursor-cloud") {
                const receipt = receiptFor(result.summary, true);
                return {
                    content: [{
                        type: "text" as const,
                        text: cursorCompleted,
                    }],
                    details: { ok: true, tool: "subagent", action, subagent: result.summary, ...detailsFor(result.summary, receipt) },
                    ...(usage ? { usage } : {}),
                };
            }
            // Pi has no durable Cursor result. Its existing one-shot cleanup remains
            // local to this completed execution.
            const stopped = await registry.stop(result.summary.id);
            const cleanupNotice = stopped.status === "stopped"
                ? ""
                : `\n\n${formatSubagentStopResult(stopped)}`;
            return {
                content: [{ type: "text" as const, text: `${completed}${cleanupNotice}` }],
                details: { ok: stopped.status === "stopped", tool: "subagent", action, subagent: stopped, ...detailsFor(stopped) },
                ...(usage ? { usage } : {}),
            };
        }

        const prefix = [
            ...(savedAs ? [`Saved as ${result.summary.name}.`] : []),
            ...(incomplete ? [`Incomplete subagent response: ${incomplete}. Reprompt ${result.summary.name} for continuation.`] : []),
        ].join("\n\n");
        const text = parentResponse(prefix);
        const receipt = receiptFor(result.summary, false);
        return {
            content: [{ type: "text" as const, text }],
            details: { ok: true, tool: "subagent", action, subagent: result.summary, ...detailsFor(result.summary, receipt) },
            ...(usage ? { usage } : {}),
        };
    };

    type BackgroundPromptOutcome =
        | { readonly result: Awaited<ReturnType<PersistentSubagentRegistry["prompt"]>> }
        | { readonly error: unknown };
    interface BackgroundPrompt {
        readonly action: "create" | "prompt";
        readonly recovery: SubagentPromptRecovery;
        readonly completion: Promise<BackgroundPromptOutcome>;
        delivering?: boolean;
    }
    const backgroundPrompts = new Map<string, BackgroundPrompt>();
    const assertNoBackgroundResult = (id: string): void => {
        if (backgroundPrompts.has(id)) {
            throw new Error(`Result for ${id} is pending; retrieve it with action "result" before sending another prompt`);
        }
    };
    const startBackgroundPrompt = async (
        ctx: ExtensionContext,
        id: string,
        prompt: string,
        action: "create" | "prompt",
        recovery: SubagentPromptRecovery,
        signal: AbortSignal | undefined,
        parentContextProvided: boolean,
    ): Promise<PersistentSubagentSummary> => {
        assertNoBackgroundResult(id);
        if (backgroundPrompts.size >= MAX_RETAINED_SUBAGENTS) throw new Error("Too many asynchronous subagent results are waiting to be returned");
        signal?.throwIfAborted();
        const dispatchAbort = new AbortController();
        let removeAbortListener = () => {};
        let resolveStarted!: (summary: PersistentSubagentSummary) => void;
        const started = new Promise<PersistentSubagentSummary>((resolve) => { resolveStarted = resolve; });
        const abortBeforeRun = () => {
            if (!recovery.run) dispatchAbort.abort(signal?.reason);
        };
        if (signal) {
            signal.addEventListener("abort", abortBeforeRun, { once: true });
            removeAbortListener = () => signal.removeEventListener("abort", abortBeforeRun);
            if (signal.aborted) abortBeforeRun();
        }
        const promptResult = registry.prompt(ctx, id, prompt, {
            signal: dispatchAbort.signal,
            recovery,
            parentContextProvided,
            onStateChange: (summary) => {
                if (!recovery.run) return;
                removeAbortListener();
                resolveStarted(summary);
            },
        });
        const completion = promptResult.then(
            (result): BackgroundPromptOutcome => ({ result }),
            (error): BackgroundPromptOutcome => ({ error }),
        );
        backgroundPrompts.set(id, { action, recovery, completion });
        const first = await Promise.race([
            started.then((summary) => ({ kind: "started" as const, summary })),
            completion.then((outcome) => ({ kind: "settled" as const, outcome })),
        ]);
        removeAbortListener();
        if (first.kind === "started") return first.summary;
        if ("error" in first.outcome && !recovery.run) {
            backgroundPrompts.delete(id);
            throw first.outcome.error;
        }
        return "result" in first.outcome ? first.outcome.result.summary : registry.summaryFor(id);
    };
    const waitForCompletion = async <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> => {
        if (!signal) return await promise;
        if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Result wait cancelled");
        return await new Promise<T>((resolve, reject) => {
            const abort = () => reject(signal.reason instanceof Error ? signal.reason : new Error("Result wait cancelled"));
            signal.addEventListener("abort", abort, { once: true });
            promise.then(
                (value) => { signal.removeEventListener("abort", abort); resolve(value); },
                (error) => { signal.removeEventListener("abort", abort); reject(error); },
            );
        });
    };

    const stopFailedOneShot = async (summary: PersistentSubagentSummary, signal?: AbortSignal): Promise<void> => {
        if (summary.lifetime !== "one-shot") return;
        if (signal?.aborted && summary.runtime === "pi") {
            await registry.setLifetime(summary.id, "task");
            return;
        }
        await registry.stop(summary.id).catch(() => undefined);
    };
    const cancellationBeforeDispatchNotice = (summary: PersistentSubagentSummary): string => [
        `Cancelled before dispatch. ${summary.name} remains available as ${summary.lifetime}.`,
        "No work was started for this request. Retry it when ready.",
        `Delegate ID: ${summary.id}.`,
    ].join("\n");
    const recoveryNotice = (summary: PersistentSubagentSummary, request: SubagentPromptRecovery): string => [
        `Retained ${summary.name} as ${summary.lifetime} after the parent wait was cancelled.`,
        `Request was dispatched. Delegate ID: ${summary.id}${request.runId ? `; Run ID: ${request.runId}` : ""}.`,
        ...(request.sessionFile ? [`Shared Pi session reference (may include earlier requests): ${JSON.stringify(request.sessionFile)}.`] : []),
        ...(request.sessionReport ? [`Session-level report (may include earlier requests): ${request.sessionReport}`] : []),
        "Check which retained captures cover this request before deciding whether to repeat live reads. Ask the same delegate to verify coverage; repeat only reads it confirms are missing.",
    ].join("\n");
    const resultWaitCancellationNotice = (summary: PersistentSubagentSummary, request: SubagentPromptRecovery): string => [
        `The wait for ${summary.name}'s result was cancelled; the background run and result delivery remain pending.`,
        `Delegate ID: ${summary.id}${request.runId ? `; Run ID: ${request.runId}` : ""}.`,
        `Check status for ${summary.id}, then call action "result" with that ID. Do not reprompt or retry live reads.`,
    ].join("\n");
    const requestRuntimeDetails = (
        summary: PersistentSubagentSummary,
        request: SubagentPromptRecovery,
    ): ReturnType<typeof runtimeDetailsFor> => summary.runtime === "pi"
        ? {
            kind: "pi",
            ...(request.runId ? { runId: request.runId } : {}),
            ...(request.sessionFile ? { resultRef: { kind: "pi-session" as const, path: request.sessionFile } } : {}),
        }
        : { kind: summary.runtime };
    const withoutRuntimeCaptures = (summary: PersistentSubagentSummary): PersistentSubagentSummary => {
        const { runId: _runId, sessionFile: _sessionFile, ...visible } = summary;
        return visible;
    };
    const receiptForCursorFailure = (error: unknown): { readonly failure: SubagentCursorPromptFailure; readonly receipt?: CursorDeliveryReceipt } | undefined => {
        if (!(error instanceof SubagentCursorPromptFailure)) return undefined;
        const { delivery } = error;
        return {
            failure: error,
            ...(delivery ? {
                receipt: {
                    version: CURSOR_DELIVERY_RECEIPT_VERSION,
                    subagentId: error.summary.id,
                    runId: delivery.runId,
                    ...(delivery.archiveAfterDelivery ? { archiveAfterDelivery: true } : {}),
                },
            } : {}),
        };
    };

    const showDiagnostics = (ctx: ExtensionContext): void => {
        if (diagnosticsShown || discovery.diagnostics.length === 0) return;
        diagnosticsShown = true;
        for (const diagnostic of discovery.diagnostics) ctx.ui.notify(diagnostic, "warning");
    };

    const handoffPanelReturn = async (
        ctx: ExtensionContext,
        result: { action: "return"; text: string; summary: PersistentSubagentSummary; delivery?: {
            archiveAfterDelivery: boolean;
            completion?: { text: string; responseProduced?: boolean; handledWithoutAgent?: boolean; stopReason?: string; truncated?: true };
            acknowledge(): Promise<{ acknowledged: boolean; archiveAfterDelivery: boolean }>;
        } },
    ): Promise<void> => {
        // Place text in the editor before acknowledgement. A thrown editor handoff
        // leaves the Cursor result durable for a later return attempt.
        ctx.ui.setEditorText(result.text);
        const delivery = result.delivery;
        if (delivery) {
            const completion = delivery.completion
                ? { ...delivery.completion, text: result.text }
                : { text: result.text };
            const incomplete = incompleteResponseReason(completion);
            const retain = delivery.archiveAfterDelivery
                && (Boolean(result.summary.blocker) || Boolean(incomplete) || hasSubagentDetailsAvailable(result.text));
            if (retain) await registry.setLifetime(result.summary.id, "task");
            const acknowledgement = await delivery.acknowledge();
            if (acknowledgement.acknowledged && acknowledgement.archiveAfterDelivery && !retain) {
                try {
                    const stopped = await registry.stop(result.summary.id);
                    if (stopped.status !== "stopped") ctx.ui.notify(formatSubagentStopResult(stopped), "warning");
                } catch {
                    ctx.ui.notify(formatSubagentStopResult(registry.summaryFor(result.summary.id)), "warning");
                }
            }
        }
        ctx.ui.notify("Subagent response placed in the parent editor. Review and submit when ready.", "info");
    };

    const createAndOpen = async (
        args: string,
        ctx: ExtensionCommandContext,
        persona?: SubagentPersona,
    ): Promise<void> => {
        if (ctx.mode !== "tui") {
            if (ctx.hasUI) ctx.ui.notify("/subagent requires TUI mode", "error");
            return;
        }
        showDiagnostics(ctx);
        const parsed = parseSubagentCommandArgs(args);
        if (parsed.error) {
            ctx.ui.notify(`${parsed.error}. Usage: /subagent${persona ? `:${persona.name}` : ""} [--fork] [prompt]`, "error");
            return;
        }
        if (parsed.mode === "fork") {
            if (!ctx.isIdle()) {
                ctx.ui.notify("Forked subagents can only be created while the parent agent is idle.", "error");
                return;
            }
            const parentSessionFile = ctx.sessionManager.getSessionFile();
            if (!parentSessionFile || !fs.existsSync(parentSessionFile)) {
                ctx.ui.notify("Cannot fork a parent session that has not been persisted yet. Use /subagent without --fork.", "error");
                return;
            }
        }

        try {
            const purpose = parsed.prompt
                || persona?.description
                || (parsed.mode === "fork"
                    ? "Analysis using inherited parent-session context"
                    : "General project research");
            const settings = persona ? resolveSubagentCreationSettings(persona) : undefined;
            const summary = await registry.create(ctx, {
                mode: parsed.mode,
                purpose,
                persona,
                ...settings,
            });
            const result = await registry.open(ctx, summary.id, parsed.prompt);
            if (result?.action === "return") await handoffPanelReturn(ctx, result);
        } catch (error) {
            ctx.ui.notify(`Could not create subagent: ${registryErrorMessage(error)}`, "error");
        }
    };

    const manageExisting = async (args: string, ctx: ExtensionContext): Promise<void> => {
        if (ctx.mode !== "tui") {
            if (ctx.hasUI) ctx.ui.notify("/subagents requires TUI mode", "error");
            return;
        }
        showDiagnostics(ctx);
        const parsed = parseSubagentsCommandArgs(args);
        if ("error" in parsed) {
            ctx.ui.notify(`${parsed.error}. Usage: /subagents [--enable|--disable|--stop] [name-or-id]`, "error");
            return;
        }
        try {
            if (parsed.action === "enable" || parsed.action === "disable") {
                const activeTools = pi.getActiveTools();
                const enabled = activeTools.includes("subagent");
                if (parsed.action === "enable" && !enabled) {
                    pi.setActiveTools([...activeTools, "subagent"]);
                } else if (parsed.action === "disable" && enabled) {
                    pi.setActiveTools(activeTools.filter((name) => name !== "subagent"));
                }
                ctx.ui.notify(
                    `Model subagent tool ${parsed.action === "enable" ? "enabled" : "disabled"}.`,
                    "info",
                );
                return;
            }
            let target = parsed.target;
            if (!target) {
                const available = registry.list().filter((subagent) => subagent.status !== "stopped");
                if (available.length === 0) {
                    ctx.ui.notify("No subagents yet. Use /subagent to create one.", "info");
                    return;
                }
                const choices = available.map(formatSubagentSummary);
                const selected = await ctx.ui.select(
                    parsed.action === "stop" ? "Stop subagent" : "Open subagent",
                    choices,
                );
                if (!selected) return;
                const index = choices.indexOf(selected);
                target = available[index]?.id ?? "";
            }
            if (parsed.action === "stop") {
                const summary = registry.summaryFor(target);
                if (summary.status === "stopped") {
                    ctx.ui.notify(`${summary.name} is already stopped.`, "info");
                    return;
                }
                const confirmed = await ctx.ui.confirm(
                    "Stop subagent",
                    `Stop ${summary.name} (${summary.id})? Its session will be retained, but it cannot be prompted again.`,
                );
                if (!confirmed) return;
                const stopped = await registry.stop(summary.id);
                ctx.ui.notify(
                    `${formatSubagentStopResult(stopped)} (${stopped.id})`,
                    stopped.status === "stopped" ? "info" : "warning",
                );
                return;
            }
            const result = await registry.open(ctx, target);
            if (result?.action === "return") await handoffPanelReturn(ctx, result);
        } catch (error) {
            const operation = parsed.action === "stop"
                ? "stop subagent"
                : parsed.action === "enable" || parsed.action === "disable"
                    ? `${parsed.action} model subagent tool`
                    : "open subagent";
            ctx.ui.notify(`Could not ${operation}: ${registryErrorMessage(error)}`, "error");
        }
    };

    registerArgumentCommand(pi, "subagent", {
        description: "Create and open a persistent subagent; add --fork for parent context",
        helpText: SUBAGENT_COMMAND_HELP_TEXT,
        getArgumentCompletions: getSubagentCommandArgumentCompletions,
        handler: async (args, ctx) => createAndOpen(args, ctx),
    });

    for (const persona of discovery.personas) {
        registerArgumentCommand(pi, `subagent:${persona.name}`, {
            description: `${persona.description} (persistent subagent)`,
            helpText: SUBAGENT_COMMAND_HELP_TEXT,
            getArgumentCompletions: getSubagentCommandArgumentCompletions,
            handler: async (args, ctx) => createAndOpen(args, ctx, persona),
        });
    }

    registerArgumentCommand(pi, "subagents", {
        description: "Manage named subagents or toggle model access with --enable/--disable",
        helpText: SUBAGENTS_HELP_TEXT,
        getArgumentCompletions: (argumentPrefix) =>
            getSubagentsArgumentCompletions(argumentPrefix, registry.list()),
        handler: manageExisting,
    });
    pi.registerShortcut("ctrl+shift+a", {
        description: "Show subagents",
        handler: async (ctx) => manageExisting("", ctx),
    });
    pi.registerTool({
        name: "subagent",
        label: "Subagent",
        description: `Delegate isolated work. Retain ${MAX_RETAINED_SUBAGENTS}; run ${MAX_CONCURRENT_SUBAGENTS}. Pi shares local authority; Cursor Cloud uses pushed commits and configured MCPs.`,
        promptSnippet: "Delegate scoped work; reuse context",
        promptGuidelines: [
            "Before subagent create, check retained agents and list unknown personas. Choose by output; use a specialist or explorer. Use worker only for explicitly owned changes or workflows.",
            "For create, include concise context with prompt when required; omit both for dormant creation. Meet persona first-prompt requirements. Persona-less create needs cursor-cloud.",
            "Use wait_for_result:false with Promise.all for independent starts; fetch each once with action result. Each gets its normal budget; use status while active.",
            `Default to task; one-shot only when continuity cannot help; persistent for open work. Run at most ${MAX_CONCURRENT_SUBAGENTS}; idle use no slots. Satisfy NEEDS; no blind retries.`,
            "Reuse relevant agents for follow-ups, integration, and validation. Do not stop after a result. Stop on request, when no longer useful, or to free retention capacity.",
            "Give each agent its objective, scope, and output. Parent owns coordination. Parallelize only distinct scopes with non-overlapping worker ownership.",
            "Prefer fresh context for concise handoffs; fork only when parent history matters. For DETAILS_AVAILABLE, ask the same agent for an overview or named sections.",
        ],
        parameters: SubagentParameters,
        prepareArguments: prepareSubagentArguments,
        async execute(_toolCallId, params, signal, onUpdate, ctx) {
            let deferredMutation: unknown;
            let recoveryId: string | undefined;
            let recoveryAttempt: SubagentPromptRecovery | undefined;
            let resultWaitInterrupted = false;
            let fallbackDetails: Record<string, unknown> = {};
            let fallbackText = "";
            try {
                const context = parentContext(params.context);
            if (context && params.action !== "create" && params.action !== "prompt") {
                throw new Error("context is only valid with create or prompt");
            }
            if (params.lifetime && params.action !== "create") {
                throw new Error("lifetime is only valid with create");
            }
            validateSubagentActionFields(params as Record<string, unknown>);
            switch (params.action) {
                case "create": {
                    const hasPersona = Boolean(params.persona?.trim());
                    if (!hasPersona) validatePersonaLessModelCreate(params);
                    const persona = hasPersona ? personaByName(discovery.personas, params.persona) : undefined;
                    const runtime = params.runtime ?? persona?.runtime ?? "pi";
                    if (params.runtime && persona && params.runtime !== persona.runtime) {
                        throw new Error(`runtime "${params.runtime}" does not match persona "${persona.name}" runtime "${persona.runtime}"`);
                    }
                    if (runtime === "cursor-cloud" && params.skills?.length) {
                        throw new Error("skills are not valid for runtime cursor-cloud");
                    }
                    const targetContract = normalizeSubagentTargetContract(params.target_contract);
                    const selectedSkillPaths = resolveSelectedSubagentSkills(params.skills, parentDiscoveredSkills);
                    validateSelectedPersonaSkills(persona, params.skills, parentDiscoveredSkills);
                    const initialPrompt = params.prompt?.trim();
                    const waitForResult = params.wait_for_result !== false;
                    const lifetime: SubagentLifetime = params.lifetime ?? "task";
                    if (context && !initialPrompt) throw new Error("context requires an accompanying prompt");
                    if (!waitForResult && !initialPrompt) throw new Error("wait_for_result:false requires an initial prompt");
                    if (lifetime === "one-shot" && !initialPrompt) {
                        throw new Error("one-shot subagents require an initial prompt");
                    }
                    const purpose = persona
                        ? params.purpose?.trim() || initialPrompt || persona.description
                        : requireText(params.purpose, "purpose");
                    const normalizedPurpose = normalizeSubagentPurpose(purpose);
                    const reusable = registry.list().find((candidate) =>
                        candidate.runtime === runtime
                        && candidate.status !== "stopped"
                        && candidate.purpose.toLowerCase() === normalizedPurpose.toLowerCase());
                    if (reusable) {
                        throw new Error(
                            `${reusable.name} already retains context for this purpose; reuse it with action "prompt"`,
                        );
                    }
                    const settings = resolveSubagentCreationSettings(persona, runtime);
                    const requestedMode = params.mode ?? "fresh";
                    const createOptions = {
                        runtime,
                        mode: "fresh" as const,
                        purpose: normalizedPurpose,
                        ...(params.name?.trim() ? { name: params.name.trim() } : {}),
                        ...(persona ? { persona } : {}),
                        skills: selectedSkillPaths,
                        ...(targetContract ? { targetContract } : {}),
                        lifetime,
                        ...settings,
                    };
                    // Validate before a fork snapshot copies parent history.
                    registry.validateCreate(ctx, createOptions);
                    const forkContext = requestedMode === "fork" && runtime === "pi"
                        ? registry.createActiveTurnForkSnapshot(ctx)
                        : { mode: requestedMode };
                    if (initialPrompt && persona?.contextRequirements && !context && forkContext.mode !== "fork") {
                        throw requiredContextError(persona);
                    }
                    const finishDeferredPersistence = requestedMode === "fork"
                        ? registry.deferPersistence()
                        : undefined;
                    let forkPersistenceFinished = false;
                    const finishForkPersistence = () => {
                        if (forkPersistenceFinished) return {};
                        forkPersistenceFinished = true;
                        const mutation = finishDeferredPersistence?.();
                        if (mutation !== undefined) deferredMutation = mutation;
                        return deferredRegistryDetails(mutation);
                    };
                    const fallback = forkContext.mode === "fresh" && "fallback" in forkContext
                        ? forkContext.fallback
                        : undefined;
                    let summary: PersistentSubagentSummary;
                    try {
                        summary = await registry.create(ctx, {
                            ...createOptions,
                            mode: forkContext.mode,
                            ...(forkContext.mode === "fork" && "parentSessionFile" in forkContext
                                ? { parentSessionFile: forkContext.parentSessionFile }
                                : {}),
                        });
                    } catch (error) {
                        finishForkPersistence();
                        if (forkContext.mode === "fork" && "parentSessionFile" in forkContext
                            && typeof forkContext.parentSessionFile === "string") {
                            fs.rmSync(forkContext.parentSessionFile, { force: true });
                        }
                        throw error;
                    }
                    recoveryId = summary.id;
                    fallbackDetails = fallback
                        ? { fork: { requested: "fork", mode: "fresh", fallback } }
                        : {};
                    fallbackText = fallback
                        ? "Parent session was not persisted; created with fresh context.\n\n"
                        : "";
                    if (!initialPrompt) {
                        const persistenceDetails = finishForkPersistence();
                        return {
                            content: [{ type: "text", text: `${fallbackText}Created ${summary.name}.` }],
                            details: {
                                ok: true,
                                tool: "subagent",
                                action: "create",
                                subagent: summary,
                                runtime: { kind: summary.runtime },
                                ...fallbackDetails,
                                ...persistenceDetails,
                            },
                        };
                    }
                    if (!waitForResult) {
                        try {
                            recoveryAttempt = { dispatched: false };
                            const persistenceDetails = finishForkPersistence();
                            const started = await startBackgroundPrompt(
                                ctx,
                                summary.id,
                                formatSubagentRequest(initialPrompt, context),
                                "create",
                                recoveryAttempt,
                                signal,
                                context !== undefined,
                            );
                            return {
                                content: [{ type: "text", text: `${fallbackText}Started ${started.name}; retrieve its result with action "result".` }],
                                details: {
                                    ok: true,
                                    tool: "subagent",
                                    action: "create",
                                    subagent: started,
                                    runtime: runtimeDetailsFor(started),
                                    ...fallbackDetails,
                                    ...persistenceDetails,
                                },
                            };
                        } catch (error) {
                            try { await stopFailedOneShot(summary, signal); }
                            catch { /* Preserve the prompt failure. */ }
                            finishForkPersistence();
                            throw error;
                        }
                    }
                    let lastProgress = "";
                    let promptReturned = false;
                    onUpdate?.({
                        content: [{ type: "text", text: `Created ${summary.name}; waiting for its result.` }],
                        details: { ok: true, tool: "subagent", action: "create", subagent: summary, runtime: { kind: summary.runtime } },
                    });
                    try {
                        recoveryAttempt = { dispatched: false };
                        const result = await registry.prompt(
                            ctx,
                            summary.id,
                            formatSubagentRequest(initialPrompt, context),
                            {
                                signal,
                                recovery: recoveryAttempt,
                                parentContextProvided: context !== undefined,
                                onStateChange: (current) => {
                                    const progress = `${current.name} · ${current.status}`;
                                    if (progress === lastProgress) return;
                                    lastProgress = progress;
                                    onUpdate?.({
                                        content: [{ type: "text", text: progress }],
                                        details: { ok: true, tool: "subagent", action: "prompt", subagent: current, runtime: { kind: current.runtime } },
                                    });
                                },
                            },
                        );
                        promptReturned = true;
                        const finalized = await finalizeModelPrompt(result, "create", fallbackText);
                        const persistenceDetails = finishForkPersistence();
                        return {
                            ...finalized,
                            details: { ...finalized.details, ...fallbackDetails, ...persistenceDetails },
                        };
                    } catch (error) {
                        // A returned Cursor result can still be pending acknowledgement.
                        // Do not archive it when output preparation fails, but retry Pi
                        // one-shot cleanup when finalization or stop itself rejects.
                        if ((!promptReturned || summary.runtime === "pi") && !(error instanceof SubagentCursorPromptFailure)) {
                            try { await stopFailedOneShot(summary, signal); }
                            catch { /* Preserve the prompt failure and always release deferred fork persistence. */ }
                        }
                        finishForkPersistence();
                        throw error;
                    }
                }
                case "list": {
                    const offset = params.offset ?? 0;
                    const limit = params.limit ?? 20;
                    if (params.kind === "personas") {
                        const page: SubagentPersona[] = [];
                        const personaMetadata = new Map<SubagentPersona, SubagentPersonaMetadata | undefined>();
                        const metadataFor = (persona: SubagentPersona) => {
                            if (!personaMetadata.has(persona)) personaMetadata.set(persona, readPersonaMetadata(options.piLaunchPolicy, persona));
                            return personaMetadata.get(persona);
                        };
                        const displayPersona = (persona: SubagentPersona) => formatPersonaForModel(persona, metadataFor(persona));
                        let nextOffset = offset;
                        while (nextOffset < discovery.personas.length && page.length < limit) {
                            const persona = discovery.personas[nextOffset]!;
                            const candidate = [...page, persona].map(displayPersona).join("\n");
                            const candidateNextOffset = nextOffset + 1;
                            const candidateText = candidateNextOffset < discovery.personas.length
                                ? `${candidate}\nMore personas available: repeat list with offset ${candidateNextOffset}.`
                                : candidate;
                            if (truncateHead(candidateText, {
                                maxBytes: MAX_SUBAGENT_RESPONSE_BYTES,
                                maxLines: MAX_SUBAGENT_RESPONSE_LINES,
                            }).truncated) break;
                            page.push(persona);
                            nextOffset = candidateNextOffset;
                        }
                        const remaining = Math.max(0, discovery.personas.length - nextOffset);
                        const pageText = page.length > 0
                            ? page.map(displayPersona).join("\n")
                            : discovery.personas.length === 0
                                ? "No subagent personas are configured."
                                : offset >= discovery.personas.length
                                    ? "No subagent personas at this offset."
                                    : "No subagent persona fits in one result page.";
                        const text = remaining > 0 && page.length > 0
                            ? `${pageText}\nMore personas available: repeat list with offset ${nextOffset}.`
                            : pageText;
                        const personas = page.map((persona) => {
                            const metadata = metadataFor(persona);
                            return {
                                name: persona.name,
                                description: persona.description,
                                runtime: persona.runtime,
                                ...(persona.contextRequirements ? { contextRequirements: persona.contextRequirements } : {}),
                                ...(metadata ? { metadata } : {}),
                            };
                        });
                        return {
                            content: [{ type: "text", text: boundedText(text, "Persona page truncated") }],
                            details: { ok: true, tool: "subagent", action: "list", kind: "personas", personas, omitted: remaining },
                        };
                    }
                    const reusable = registry.list().filter((subagent) => subagent.status !== "stopped");
                    const page: PersistentSubagentSummary[] = [];
                    let nextOffset = offset;
                    while (nextOffset < reusable.length && page.length < limit) {
                        const subagent = reusable[nextOffset]!;
                        const candidate = [...page, subagent].map((summary) => formatSubagentForModel(summary, true)).join("\n");
                        const candidateNextOffset = nextOffset + 1;
                        const candidateText = candidateNextOffset < reusable.length
                            ? `${candidate}\nMore subagents available: repeat list with offset ${candidateNextOffset}.`
                            : candidate;
                        if (responseNeedsDiscovery(candidateText)) break;
                        page.push(subagent);
                        nextOffset = candidateNextOffset;
                    }
                    const remaining = Math.max(0, reusable.length - nextOffset);
                    const pageText = page.length > 0
                        ? page.map((subagent) => formatSubagentForModel(subagent, true)).join("\n")
                        : reusable.length === 0
                            ? "No reusable subagents."
                            : offset >= reusable.length
                                ? "No reusable subagents at this offset."
                                : "No reusable subagent fits in one result page.";
                    const text = remaining > 0 && page.length > 0
                        ? `${pageText}\nMore subagents available: repeat list with offset ${nextOffset}.`
                        : pageText;
                    return {
                        content: [{ type: "text", text }],
                        details: { ok: true, tool: "subagent", action: "list", kind: "subagents", subagents: page, omitted: remaining },
                    };
                }
                case "prompt": {
                    const id = requireText(params.id, "id");
                    const prompt = requireText(params.prompt, "prompt");
                    const summary = registry.summaryFor(id);
                    assertNoBackgroundResult(summary.id);
                    recoveryId = summary.id;
                    if (params.wait_for_result === false) {
                        recoveryAttempt = { dispatched: false };
                        const started = await startBackgroundPrompt(
                            ctx,
                            summary.id,
                            formatSubagentRequest(prompt, context),
                            "prompt",
                            recoveryAttempt,
                            signal,
                            context !== undefined,
                        );
                        return {
                            content: [{ type: "text", text: `Started a prompt for ${started.name}; retrieve its result with action "result".` }],
                            details: { ok: true, tool: "subagent", action: "prompt", subagent: started, runtime: runtimeDetailsFor(started) },
                        };
                    }
                    let lastProgress = "";
                    let promptReturned = false;
                    try {
                        recoveryAttempt = { dispatched: false };
                        const result = await registry.prompt(
                            ctx,
                            id,
                            formatSubagentRequest(prompt, context),
                            {
                                signal,
                                recovery: recoveryAttempt,
                                parentContextProvided: context !== undefined,
                                onStateChange: (current) => {
                                    const progress = `${current.name} · ${current.status}`;
                                    if (progress === lastProgress) return;
                                    lastProgress = progress;
                                    onUpdate?.({
                                        content: [{ type: "text", text: progress }],
                                        details: { ok: true, tool: "subagent", action: "prompt", subagent: current, runtime: { kind: current.runtime } },
                                    });
                                },
                            },
                        );
                        promptReturned = true;
                        return await finalizeModelPrompt(result, "prompt");
                    } catch (error) {
                        // A returned Cursor result can still be pending acknowledgement.
                        // Do not archive it when output preparation fails, but retry Pi
                        // one-shot cleanup when finalization or stop itself rejects.
                        if ((!promptReturned || summary.runtime === "pi") && !(error instanceof SubagentCursorPromptFailure)) {
                            try { await stopFailedOneShot(summary, signal); }
                            catch { /* Preserve the prompt failure. */ }
                        }
                        throw error;
                    }
                }
                case "result": {
                    const requestedId = requireText(params.id, "id");
                    const id = registry.list().find((candidate) => candidate.id === requestedId || candidate.name === requestedId)?.id ?? requestedId;
                    const pending = backgroundPrompts.get(id);
                    if (!pending) throw new Error(`No pending asynchronous result for ${id}; action "result" does not rerun prompts`);
                    if (pending.delivering) throw new Error(`Result for ${id} is already being delivered`);
                    pending.delivering = true;
                    recoveryId = id;
                    recoveryAttempt = pending.recovery;
                    let promptReturned = false;
                    try {
                        let outcome: BackgroundPromptOutcome;
                        try {
                            outcome = await waitForCompletion(pending.completion, signal);
                        } catch (error) {
                            resultWaitInterrupted = signal?.aborted === true;
                            throw error;
                        }
                        if ("error" in outcome) {
                            backgroundPrompts.delete(id);
                            throw outcome.error;
                        }
                        promptReturned = true;
                        const finalized = await finalizeModelPrompt(outcome.result, "result", "", pending.action === "create");
                        backgroundPrompts.delete(id);
                        return finalized;
                    } catch (error) {
                        if (!resultWaitInterrupted
                            && (!promptReturned || registry.summaryFor(id).runtime === "pi")
                            && !(error instanceof SubagentCursorPromptFailure)) {
                            try { await stopFailedOneShot(registry.summaryFor(id), signal); }
                            catch { /* Preserve the result-delivery failure. */ }
                        }
                        throw error;
                    } finally {
                        if (backgroundPrompts.get(id) === pending) pending.delivering = false;
                    }
                }
                case "status": {
                    const summary = await registry.status(requireText(params.id, "id"));
                    const runtime = runtimeDetailsFor(summary);
                    return {
                        content: [{ type: "text", text: [formatSubagentForModel(summary), runtime.report].filter(Boolean).join("\n\n") }],
                        details: {
                            ok: true,
                            tool: "subagent",
                            action: "status",
                            subagent: summary,
                            runtime,
                        },
                    };
                }
                case "stop": {
                    const summary = await registry.stop(requireText(params.id, "id"));
                    return {
                        content: [{ type: "text", text: formatSubagentStopResult(summary) }],
                        details: {
                            ok: summary.status === "stopped",
                            tool: "subagent",
                            action: "stop",
                            subagent: summary,
                            runtime: { kind: summary.runtime },
                        },
                    };
                }
            }
            } catch (error) {
                const failure = subagentFailure(error, signal);
                const cursorFailure = receiptForCursorFailure(error);
                let recovery: { summary: PersistentSubagentSummary; metadata: ReturnType<typeof runtimeDetailsFor> } | undefined;
                let cancelledBeforeDispatch = false;
                let cancellationWithoutRequestRun = false;
                if (recoveryId) {
                    try {
                        let summary = registry.summaryFor(recoveryId);
                        if (!resultWaitInterrupted && signal?.aborted && summary.runtime === "pi" && summary.lifetime === "one-shot") {
                            summary = await registry.setLifetime(recoveryId, "task");
                        }
                        cancellationWithoutRequestRun = Boolean(
                            !resultWaitInterrupted && signal?.aborted && summary.runtime === "pi" && !recoveryAttempt?.runId,
                        );
                        cancelledBeforeDispatch = Boolean(cancellationWithoutRequestRun && !recoveryAttempt?.dispatched);
                        const metadata = resultWaitInterrupted && summary.runtime === "pi"
                            ? requestRuntimeDetails(summary, recoveryAttempt ?? { dispatched: false })
                            : cancelledBeforeDispatch
                                ? { kind: "pi" as const }
                                : signal?.aborted && summary.runtime === "pi" && recoveryAttempt?.dispatched
                                    ? requestRuntimeDetails(summary, recoveryAttempt)
                                    : runtimeDetailsFor(summary);
                        recovery = {
                            summary: cancellationWithoutRequestRun ? withoutRuntimeCaptures(summary) : summary,
                            metadata,
                        };
                    } catch { /* Preserve the original failure when no retained record is available. */ }
                }
                const recoveryText = recovery && signal?.aborted
                    ? resultWaitInterrupted
                        ? resultWaitCancellationNotice(recovery.summary, recoveryAttempt ?? { dispatched: false })
                        : recovery.summary.runtime === "pi"
                            ? cancelledBeforeDispatch
                                ? cancellationBeforeDispatchNotice(recovery.summary)
                                : recoveryAttempt?.dispatched
                                    ? recoveryNotice(recovery.summary, recoveryAttempt)
                                    : ""
                            : ""
                    : "";
                return {
                    ...failure,
                    content: [{
                        type: "text" as const,
                        text: [fallbackText, failure.content[0].text, recoveryText].filter(Boolean).join("\n\n"),
                    }],
                    details: {
                        ...failure.details,
                        ...(recovery ? { subagent: recovery.summary, runtime: recovery.metadata } : {}),
                        ...(cursorFailure ? {
                            subagent: cursorFailure.failure.summary,
                            runtime: cursorFailure.failure.metadata,
                            ...(cursorFailure.receipt ? { [SUBAGENT_CURSOR_DELIVERY_RECEIPT_KEY]: cursorFailure.receipt } : {}),
                        } : {}),
                        ...fallbackDetails,
                        ...deferredRegistryDetails(deferredMutation),
                    },
                };
            }
        },
    });

    pi.on("before_agent_start", (event) => {
        parentDiscoveredSkills = (event.systemPromptOptions.skills ?? [])
            .filter((skill) => !skill.disableModelInvocation)
            .map(({ name, filePath }) => ({ name, filePath }));
    });

    pi.on("turn_end", async (event) => {
        for (const toolResult of event.toolResults) {
            if (toolResult.toolName !== "subagent") continue;
            const details = toolResult.details;
            if (!details || typeof details !== "object" || Array.isArray(details)) continue;
            await registry.processCursorDeliveryReceipt((details as Record<string, unknown>)[SUBAGENT_CURSOR_DELIVERY_RECEIPT_KEY]);
        }
    });

    pi.on("session_start", (_event, ctx) => {
        registry.restore(ctx);
    });

    pi.on("session_tree", async (_event, ctx) => {
        backgroundPrompts.clear();
        await registry.shutdown();
        registry.restore(ctx);
    });

    pi.on("session_shutdown", async () => {
        backgroundPrompts.clear();
        await registry.shutdown();
    });
}
