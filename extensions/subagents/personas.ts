import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import type { SubagentThinkingLevel } from "./backend.ts";
import { SUBAGENT_COMPLETION_GUIDANCE } from "./completion.ts";

export type { SubagentThinkingLevel } from "./backend.ts";
export type SubagentContextMode = "fresh" | "fork";
export const SUBAGENT_LIFETIMES = ["one-shot", "task", "persistent"] as const;
export type SubagentLifetime = (typeof SUBAGENT_LIFETIMES)[number];
export const SUBAGENT_COMMAND_HELP_TEXT = `Usage: /subagent [--fork] [prompt]
       /subagent:<persona> [--fork] [prompt]

--fork: Start with parent-session context.
prompt: Free-text initial request.
--help, -h: Show this help.`;
const SUBAGENT_COMMAND_COMPLETIONS: readonly AutocompleteItem[] = [
  {
    value: "--fork",
    label: "--fork",
    description: "Start with parent-session context",
  },
];

export interface SubagentScopedModel {
  provider: string;
  id: string;
  thinkingLevel?: SubagentThinkingLevel;
}

export interface SubagentPersona {
  name: string;
  description: string;
  systemPrompt: string;
  contextRequirements?: string;
  model?: string;
  thinking?: SubagentThinkingLevel;
  extensions: string[];
  skills: string[];
  filePath: string;
}

export interface SubagentPersonaDiscovery {
  personas: SubagentPersona[];
  diagnostics: string[];
}

export interface ParsedSubagentCommand {
  mode: SubagentContextMode;
  prompt: string;
  error?: string;
}

export interface SubagentProcessOptions {
  mode: SubagentContextMode;
  parentSessionFile?: string;
  sessionFile?: string;
  sessionDir?: string;
  sessionName?: string;
  purpose?: string;
  lifetime?: SubagentLifetime;
  persona?: SubagentPersona;
  model?: string;
  thinking?: SubagentThinkingLevel;
  scopedModels?: readonly SubagentScopedModel[];
  skills?: readonly string[];
  defaultExtensionPaths?: readonly string[];
}

const PERSONA_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const MAX_PERSONA_NAME_CHARS = 64;
// This exact list matches Pi 1.0's built-in extension names.
const PI_BUILTIN_EXTENSION_REFERENCES = new Set([
  "builtin:codemode",
  "builtin:tool-search",
  "builtin:mcp",
  "builtin:llama.cpp",
]);
const PI_BUILTIN_EXTENSION_REFERENCE_HELP = "builtin:codemode, builtin:tool-search, builtin:mcp, or builtin:llama.cpp";
const SUBAGENT_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
export const BUNDLED_PERSONA_DIRECTORY = path.resolve(SUBAGENT_DIRECTORY, "personas");
export const SUBAGENT_EXTENSION_PATHS = [
  path.resolve(SUBAGENT_DIRECTORY, "../agent-tools/index.ts"),
  path.resolve(SUBAGENT_DIRECTORY, "../prevent-idle.ts"),
  path.resolve(SUBAGENT_DIRECTORY, "child-support.ts"),
] as const;
export const SUBAGENT_PROCESS_ARGS_CAPABILITIES = { defaultExtensionPaths: true } as const;
const MAX_CONTEXT_REQUIREMENTS_CHARS = 240;
const MAX_PERSONA_DESCRIPTION_CHARS = 240;
const MAX_PERSONA_MODEL_CHARS = 256;
const CONTROL_CHARACTER_PATTERN = /[\p{Cc}]/u;
const SUBAGENT_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly SubagentThinkingLevel[];

interface PersonaFrontmatter extends Record<string, unknown> {
  name?: unknown;
  description?: unknown;
  "context-requirements"?: unknown;
  model?: unknown;
  thinking?: unknown;
  extension?: unknown;
  extensions?: unknown;
  skill?: unknown;
  skills?: unknown;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function stringList(value: unknown): string[] {
  const values = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  return values
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function requiredFrontmatterString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value.trim();
}

function parsePersonaModel(value: unknown): string {
  if (typeof value === "string" && CONTROL_CHARACTER_PATTERN.test(value)) {
    throw new Error(`model must contain at most ${MAX_PERSONA_MODEL_CHARS} characters and no control characters`);
  }
  const model = requiredFrontmatterString(value, "model");
  if (model.length > MAX_PERSONA_MODEL_CHARS) {
    throw new Error(`model must contain at most ${MAX_PERSONA_MODEL_CHARS} characters and no control characters`);
  }
  return model;
}

function parsePersonaThinking(value: unknown): SubagentThinkingLevel {
  const thinking = requiredFrontmatterString(value, "thinking");
  if (!SUBAGENT_THINKING_LEVELS.includes(thinking as SubagentThinkingLevel)) {
    throw new Error(`invalid thinking "${thinking}"; use off, minimal, low, medium, high, xhigh, or max`);
  }
  return thinking as SubagentThinkingLevel;
}

function hasFrontmatterField(frontmatter: PersonaFrontmatter, field: string): boolean {
  return Object.hasOwn(frontmatter, field);
}

export function normalizePersonaDescription(value: string): string {
  const description = value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!description) throw new Error("description is empty");
  if (description.length <= MAX_PERSONA_DESCRIPTION_CHARS) return description;
  let prefix = description.slice(0, MAX_PERSONA_DESCRIPTION_CHARS - 1);
  const finalCodeUnit = prefix.charCodeAt(prefix.length - 1);
  if (finalCodeUnit >= 0xd800 && finalCodeUnit <= 0xdbff) prefix = prefix.slice(0, -1);
  return `${prefix.trimEnd()}…`;
}

export function normalizePersonaContextRequirements(value: string): string {
  const requirements = value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!requirements) throw new Error("context-requirements is empty");
  if (requirements.length > MAX_CONTEXT_REQUIREMENTS_CHARS) {
    throw new Error(`context-requirements exceeds ${MAX_CONTEXT_REQUIREMENTS_CHARS} characters`);
  }
  return requirements;
}

function resolvePersonaPath(value: string, personaFile: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith(`~${path.sep}`) || value.startsWith("~/")) {
    return path.join(os.homedir(), value.slice(2));
  }
  return path.isAbsolute(value) ? path.normalize(value) : path.resolve(path.dirname(personaFile), value);
}

function loadPersona(filePath: string): SubagentPersona {
  const content = fs.readFileSync(filePath, "utf8");
  const { frontmatter, body } = parseFrontmatter<PersonaFrontmatter>(content);
  const fallbackName = path.basename(filePath, path.extname(filePath));
  const name = stringValue(frontmatter.name) ?? fallbackName;
  if (name.length > MAX_PERSONA_NAME_CHARS || !PERSONA_NAME_PATTERN.test(name)) {
    throw new Error(
      `invalid name "${name}"; use at most ${MAX_PERSONA_NAME_CHARS} lowercase letters, digits, and internal hyphens`,
    );
  }
  if (!body.trim()) throw new Error("system prompt body is empty");

  for (const field of ["runtime", "cursor-mcps", "cursor-repos"]) {
    if (hasFrontmatterField(frontmatter, field)) throw new Error(`${field} is not valid in a Pi persona`);
  }
  if (hasFrontmatterField(frontmatter, "preferred-profile")) {
    throw new Error("preferred-profile is not valid in a persona; replace it with model and thinking defaults");
  }
  if (hasFrontmatterField(frontmatter, "preferred-lifetime")) {
    throw new Error("preferred-lifetime is not valid in a persona; select lifetime when you create the subagent");
  }

  const contextRequirementsValue = stringValue(frontmatter["context-requirements"]);
  const contextRequirements = contextRequirementsValue
    ? normalizePersonaContextRequirements(contextRequirementsValue)
    : undefined;
  const model = hasFrontmatterField(frontmatter, "model") ? parsePersonaModel(frontmatter.model) : undefined;
  const thinking = hasFrontmatterField(frontmatter, "thinking")
    ? parsePersonaThinking(frontmatter.thinking)
    : undefined;

  const extensionValues = unique([...stringList(frontmatter.extension), ...stringList(frontmatter.extensions)]);
  const skillValues = unique([...stringList(frontmatter.skill), ...stringList(frontmatter.skills)]);
  const extensions = extensionValues.map((value) => {
    if (value.startsWith("builtin:")) {
      if (!PI_BUILTIN_EXTENSION_REFERENCES.has(value)) {
        throw new Error(`unsupported built-in extension "${value}"; use ${PI_BUILTIN_EXTENSION_REFERENCE_HELP}`);
      }
      return value;
    }
    return resolvePersonaPath(value, filePath);
  });
  const missingExtension = extensions.find(
    (extension) => !PI_BUILTIN_EXTENSION_REFERENCES.has(extension) && !fs.existsSync(extension),
  );
  if (missingExtension) throw new Error(`extension path does not exist: ${missingExtension}`);
  const skills = skillValues.map((value) => resolvePersonaPath(value, filePath));
  const missingSkill = skills.find((skill) => !fs.existsSync(skill));
  if (missingSkill) throw new Error(`skill path does not exist: ${missingSkill}`);

  return {
    name,
    description: normalizePersonaDescription(
      stringValue(frontmatter.description) ?? `Run the ${name} subagent persona`,
    ),
    systemPrompt: body.trim(),
    ...(contextRequirements ? { contextRequirements } : {}),
    ...(model ? { model } : {}),
    ...(thinking ? { thinking } : {}),
    extensions,
    skills,
    filePath,
  };
}

export function loadSubagentPersonas(directory: string): SubagentPersonaDiscovery {
  const personas: SubagentPersona[] = [];
  const diagnostics: string[] = [];
  if (!fs.existsSync(directory)) return { personas, diagnostics };

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    return {
      personas,
      diagnostics: [
        `Could not read subagent persona directory ${directory}: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }

  const seen = new Map<string, string>();
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.name.toLowerCase().endsWith(".md")) continue;
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    const filePath = path.join(directory, entry.name);
    try {
      const persona = loadPersona(filePath);
      const previous = seen.get(persona.name);
      if (previous) {
        diagnostics.push(
          `Ignored duplicate subagent persona "${persona.name}" in ${filePath}; already defined by ${previous}`,
        );
        continue;
      }
      seen.set(persona.name, filePath);
      personas.push(persona);
    } catch (error) {
      diagnostics.push(
        `Ignored subagent persona ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return { personas, diagnostics };
}

export function loadSubagentPersonasFromDirectories(directories: readonly string[]): SubagentPersonaDiscovery {
  const personas = new Map<string, SubagentPersona>();
  const diagnostics: string[] = [];
  for (const directory of [...new Set(directories)]) {
    const discovery = loadSubagentPersonas(directory);
    diagnostics.push(...discovery.diagnostics);
    for (const persona of discovery.personas) personas.set(persona.name, persona);
  }
  return {
    personas: [...personas.values()].sort((left, right) => left.name.localeCompare(right.name)),
    diagnostics,
  };
}

export function parseSubagentCommandArgs(args: string): ParsedSubagentCommand {
  const trimmed = args.trim();
  if (!trimmed) return { mode: "fresh", prompt: "" };
  if (trimmed === "--fork") return { mode: "fork", prompt: "" };
  if (trimmed.startsWith("--fork ") || trimmed.startsWith("--fork\t") || trimmed.startsWith("--fork\n")) {
    return { mode: "fork", prompt: trimmed.slice("--fork".length).trim() };
  }
  if (trimmed.startsWith("--")) {
    const flag = trimmed.split(/\s+/, 1)[0] ?? trimmed;
    return { mode: "fresh", prompt: "", error: `Unknown subagent option: ${flag}` };
  }
  return { mode: "fresh", prompt: trimmed };
}

export function getSubagentCommandArgumentCompletions(argumentPrefix: string): AutocompleteItem[] | null {
  if (/\s/.test(argumentPrefix)) return null;

  const completions = SUBAGENT_COMMAND_COMPLETIONS.filter((item) => item.value.startsWith(argumentPrefix));
  return completions.length > 0 ? completions : null;
}

export function formatSubagentModelScope(scopedModels: readonly SubagentScopedModel[]): string {
  return scopedModels
    .map(({ provider, id, thinkingLevel }) => `${provider}/${id}${thinkingLevel ? `:${thinkingLevel}` : ""}`)
    .join(",");
}

export function formatSubagentContinuityPrompt(
  name: string | undefined,
  purpose: string,
  lifetime: SubagentLifetime = "persistent",
  mode: SubagentContextMode = "fresh",
): string {
  const safeName =
    name
      ?.replace(/[\u0000-\u001f\u007f]/g, " ")
      .replace(/\s+/g, " ")
      .trim() || "subagent";
  const safePurpose = purpose
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const continuity =
    lifetime === "one-shot"
      ? "Return a self-contained result. Use DETAILS_AVAILABLE only when follow-up sections are needed."
      : lifetime === "task"
        ? "Retain context for follow-up, integration, and validation of this objective."
        : "Retain context for related work within this objective.";
  return [
    `You are subagent "${safeName}" (lifetime: ${lifetime}).`,
    `Objective: ${safePurpose}`,
    ...(mode === "fork"
      ? [
          "Inherited parent history is background. Follow this objective and the current request; do not resume unrelated parent work.",
        ]
      : []),
    continuity,
    SUBAGENT_COMPLETION_GUIDANCE,
  ].join("\n");
}

export function buildSubagentProcessArgs(options: SubagentProcessOptions): string[] {
  if (options.mode === "fork" && !options.parentSessionFile) {
    throw new Error("Fork mode requires a persisted parent session file");
  }

  if (options.mode === "fork" && options.sessionFile) {
    throw new Error("Fork mode cannot restore an existing subagent session file");
  }

  const persona = options.persona;
  const defaultExtensionPaths = options.defaultExtensionPaths ?? SUBAGENT_EXTENSION_PATHS;
  const args = ["--mode", "rpc", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes"];

  for (const extension of defaultExtensionPaths) args.push("--extension", extension);

  const modelScope = options.scopedModels?.length ? formatSubagentModelScope(options.scopedModels) : undefined;
  if (modelScope) args.push("--models", modelScope);
  if (options.sessionDir) args.push("--session-dir", options.sessionDir);
  if (options.sessionName) args.push("--name", options.sessionName);

  // A restored session owns its model and thinking history. Explicit settings
  // and persona defaults apply only when a fresh or forked subagent starts.
  if (!options.sessionFile) {
    const model = options.model ?? persona?.model;
    const thinking = options.thinking ?? persona?.thinking;
    if (model) args.push("--model", model);
    if (thinking) args.push("--thinking", thinking);
  }

  if (persona) {
    // A trailing newline prevents a one-line persona body from being mistaken
    // for a file path by Pi's system-prompt resolver.
    args.push("--system-prompt", `${persona.systemPrompt}\n`);
    for (const extension of persona.extensions) {
      if (!defaultExtensionPaths.includes(extension)) {
        args.push("--extension", extension);
      }
    }
  }
  const skillPaths = new Set<string>();
  // Persona skills take priority for restored records created before same-name
  // conflicts were rejected at creation.
  for (const skill of persona?.skills ?? []) skillPaths.add(skill);
  for (const skill of options.skills ?? []) skillPaths.add(skill);
  for (const skill of skillPaths) args.push("--skill", skill);
  // Leave --tools unset so the subagent uses Pi's normal configured tool set.
  // Ambient resources stay disabled to prevent recursive subagent loading.
  if (options.purpose?.trim()) {
    args.push(
      "--append-system-prompt",
      formatSubagentContinuityPrompt(options.sessionName, options.purpose, options.lifetime, options.mode),
    );
  } else {
    args.push("--append-system-prompt", SUBAGENT_COMPLETION_GUIDANCE);
  }

  if (options.mode === "fork") args.push("--fork", options.parentSessionFile!);
  else if (options.sessionFile) args.push("--session", options.sessionFile);

  return args;
}
