import { stripVTControlCharacters } from "node:util";
import type { SubagentBackendEvent } from "./backend.ts";

export const MAX_SUBAGENT_ACTIVITY_BYTES = 6 * 1_024;
const MAX_EVENTS = 64;
const MAX_TOOLS = 32;

export interface SubagentActivityQuery {
  after?: string;
  limit?: number;
  toolCallId?: string;
  maxBytes?: number;
}

interface ActivityEvent {
  seq: number;
  at: number;
  type: string;
  text: string;
  toolCallId?: string;
  truncated?: true;
}

interface ToolActivity {
  id: string;
  name: string;
  args: string;
  output: string;
  status: "running" | "done" | "error" | "interrupted";
  startedAt: number;
  updatedAt: number;
  lastOutputAt?: number;
  endedAt?: number;
  truncated?: true;
}

interface ActiveToolSummary {
  id: string;
  name: string;
  argsPreview: string;
  startedAt: number;
  elapsedMs: number;
  lastOutputAt?: number;
  truncated?: true;
}

export interface SubagentActivitySnapshot {
  phase: string;
  observedAt: number;
  startedAt: number;
  elapsedMs: number;
  lastActivityAt: number;
  activeTools: ActiveToolSummary[];
  omittedActiveTools: number;
  events: ActivityEvent[];
  latestMessage?: { at: number; text: string; truncated?: true };
  omittedLatestMessage?: true;
  tool?: ToolActivity;
  nextCursor: string;
  gap: boolean;
  hasMore: boolean;
  omittedEvents: number;
}

function boundedText(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const clean = stripVTControlCharacters(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, " ");
  const bytes = Buffer.from(clean, "utf8");
  let end = Math.min(bytes.length, maxBytes);
  while (end > 0) {
    const byte = bytes[end];
    if (byte === undefined || (byte & 0xc0) !== 0x80) break;
    end--;
  }
  return { text: bytes.subarray(0, end).toString("utf8"), truncated: end < bytes.length };
}

/** Keep live evidence separate from the panel transcript and saved reports. */
export class SubagentActivity {
  private readonly runId: string;
  private readonly startedAt: number;
  private lastActivityAt: number;
  private finishedAt: number | undefined;
  private phase = "starting";
  private sequence = 0;
  private readonly events: ActivityEvent[] = [];
  private readonly tools = new Map<string, ToolActivity>();
  private untrackedActiveTools = 0;
  private latestMessage: SubagentActivitySnapshot["latestMessage"];

  constructor(runId: string, startedAt: number) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(runId)) throw new Error("Invalid activity run ID");
    this.runId = runId;
    this.startedAt = startedAt;
    this.lastActivityAt = startedAt;
  }

  observe(event: SubagentBackendEvent, now = Date.now()): void {
    if (this.finishedAt !== undefined) return;
    switch (event.type) {
      case "message_started":
        if (event.message.role === "assistant") {
          this.phase = "streaming";
          this.lastActivityAt = now;
        }
        return;
      case "message_delta":
        this.lastActivityAt = now;
        this.phase = event.toolCallStarted ? "preparing_tool" : event.thinkingDelta ? "thinking" : "streaming";
        return;
      case "message_completed": {
        this.lastActivityAt = now;
        if (event.message.text.trim()) {
          const message = boundedText(event.message.text, 512);
          this.latestMessage = {
            at: now,
            text: message.text,
            ...(message.truncated || event.message.truncated ? { truncated: true } : {}),
          };
          this.addEvent(event.type, message.text, now, undefined, this.latestMessage.truncated);
        }
        if (event.message.errorMessage) this.addEvent("error", event.message.errorMessage, now);
        return;
      }
      case "tool_started": {
        this.phase = "running_tools";
        const validId =
          event.toolCallId.length > 0 && event.toolCallId.length <= 256 && !/\p{Cc}/u.test(event.toolCallId);
        if (!this.tools.has(event.toolCallId) && this.tools.size >= MAX_TOOLS) {
          const settled = [...this.tools.values()].find((tool) => tool.status !== "running");
          if (settled) this.tools.delete(settled.id);
        }
        const args = boundedText(event.args, 1_024);
        const name = boundedText(event.name, 128);
        if (validId && (this.tools.has(event.toolCallId) || this.tools.size < MAX_TOOLS)) {
          this.tools.set(event.toolCallId, {
            id: event.toolCallId,
            name: name.text,
            args: args.text,
            output: "",
            status: "running",
            startedAt: now,
            updatedAt: now,
            ...(args.truncated || name.truncated || event.truncated ? { truncated: true } : {}),
          });
        } else this.untrackedActiveTools++;
        this.addEvent(
          event.type,
          `${name.text} ${args.text}`,
          now,
          validId ? event.toolCallId : undefined,
          Boolean(args.truncated || name.truncated || event.truncated || !validId),
        );
        return;
      }
      case "tool_updated":
      case "tool_completed": {
        this.lastActivityAt = now;
        const tool = this.tools.get(event.toolCallId);
        if (tool) {
          tool.updatedAt = now;
          if (event.output) {
            const output = boundedText(event.output, 2_048);
            tool.output = output.text;
            tool.lastOutputAt = now;
            if (output.truncated) tool.truncated = true;
          }
          if (event.truncated) tool.truncated = true;
          if (event.type === "tool_completed") {
            tool.status = event.isError ? "error" : "done";
            tool.endedAt = now;
          }
        }
        if (event.type === "tool_completed") {
          if (!tool) this.untrackedActiveTools = Math.max(0, this.untrackedActiveTools - 1);
          this.addEvent(
            event.type,
            `${tool?.name ?? "Tool"}: ${event.isError ? "tool error" : "completed without a tool error"}`,
            now,
            tool?.id,
            event.truncated,
          );
          this.phase = this.hasActiveTools() ? "running_tools" : "working";
        }
        return;
      }
      case "run_started":
        this.phase = "working";
        this.addEvent(event.type, "Run started", now);
        return;
      case "run_ended":
        this.phase = event.willRetry ? "retrying" : "finalizing";
        this.addEvent(event.type, event.willRetry ? "Run ended; retry pending" : "Run ended; settlement pending", now);
        return;
      case "run_settled":
        this.phase = "finalizing";
        this.addEvent(event.type, "Backend settled; report persistence pending", now);
        return;
      case "retry_started":
        this.phase = "retrying";
        this.addEvent(
          event.type,
          `Retry ${event.attempt}/${event.maxAttempts}: ${event.errorMessage}`,
          now,
          undefined,
          event.truncated,
        );
        return;
      case "retry_completed":
        this.phase = "working";
        this.addEvent(
          event.type,
          event.success ? "Retry completed" : `Retry failed: ${event.finalError ?? "No details"}`,
          now,
          undefined,
          event.truncated,
        );
        return;
      case "compaction_started":
        this.phase = "compacting";
        this.addEvent(event.type, `Compaction: ${event.reason}`, now, undefined, event.truncated);
        return;
      case "compaction_completed":
        this.phase = event.willRetry ? "retrying" : "working";
        this.addEvent(
          event.type,
          event.errorMessage ?? (event.aborted ? "Compaction aborted" : "Compaction completed"),
          now,
          undefined,
          event.truncated,
        );
        return;
      case "ui_prompt_start":
        this.phase = "waiting_for_user";
        this.addEvent(
          event.type,
          `Waiting for ${event.kind}${event.title ? `: ${event.title}` : ""}`,
          now,
          undefined,
          event.truncated,
        );
        return;
      case "ui_prompt_end":
        this.phase = this.hasActiveTools() ? "running_tools" : "working";
        this.addEvent(event.type, "User dialog ended", now, undefined, event.truncated);
        return;
      case "status_update":
        this.addEvent(event.type, event.status, now, undefined, event.truncated);
        return;
      case "extension_error":
        this.addEvent(event.type, event.error, now, undefined, event.truncated);
        return;
      case "runtime_warning":
      case "policy_warning":
        this.addEvent(event.type, event.warning, now, undefined, event.truncated);
        return;
      case "summary_retry_scheduled":
        this.phase = "retrying";
        this.addEvent(event.type, event.errorMessage ?? "Summary retry scheduled", now, undefined, event.truncated);
        return;
      case "summary_retry_started":
      case "summary_retry_completed":
        this.phase = event.type === "summary_retry_started" ? "retrying" : "working";
        this.addEvent(
          event.type,
          event.type === "summary_retry_started" ? "Summary retry started" : "Summary retry completed",
          now,
        );
        return;
      default:
        return;
    }
  }

  finish(state: string, now = Date.now()): void {
    if (this.finishedAt !== undefined) return;
    this.finishedAt = now;
    this.phase = boundedText(state, 32).text;
    for (const tool of this.tools.values()) {
      if (tool.status !== "running") continue;
      tool.status = "interrupted";
      tool.endedAt = now;
      tool.updatedAt = now;
    }
    this.untrackedActiveTools = 0;
    this.addEvent("finished", `Run ${this.phase}`, now);
  }

  inspect(query: SubagentActivityQuery = {}, now = Date.now()): SubagentActivitySnapshot {
    const maxBytes = Math.min(query.maxBytes ?? MAX_SUBAGENT_ACTIVITY_BYTES, MAX_SUBAGENT_ACTIVITY_BYTES);
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
      throw new Error("Inspection byte limit must be a positive integer");
    const limit = query.limit ?? 5;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50)
      throw new Error("Inspection limit must be 1 through 50");
    if (query.after !== undefined && query.toolCallId !== undefined)
      throw new Error("after and toolCallId cannot be used together");
    let after: number | undefined;
    if (query.after !== undefined) {
      const prefix = `${this.runId}:`;
      const sequence = query.after.startsWith(prefix) ? query.after.slice(prefix.length) : "";
      if (!/^(0|[1-9][0-9]*)$/.test(sequence)) throw new Error("Inspection cursor is not valid for this run");
      after = Number(sequence);
      if (!Number.isSafeInteger(after) || after > this.sequence)
        throw new Error("Inspection cursor exceeds observed activity");
    }
    const candidates =
      after === undefined
        ? this.events.slice(-limit)
        : this.events.filter((event) => event.seq > after).slice(0, limit);
    const firstRetained = this.events[0]?.seq ?? this.sequence + 1;
    const cursorBase =
      after === undefined ? (candidates[0]?.seq ?? this.sequence + 1) - 1 : Math.max(after, firstRetained - 1);
    const observedAt = now;
    const end = this.finishedAt ?? now;
    const tool = query.toolCallId === undefined ? undefined : this.tools.get(query.toolCallId);
    if (query.toolCallId !== undefined && !tool)
      throw new Error("Tool details are not retained; inspection does not rerun tools");
    const snapshot: SubagentActivitySnapshot = {
      phase: this.phase,
      observedAt,
      startedAt: this.startedAt,
      elapsedMs: Math.max(0, end - this.startedAt),
      lastActivityAt: this.lastActivityAt,
      activeTools: [...this.tools.values()]
        .filter((item) => item.status === "running")
        .map((item): ActiveToolSummary => {
          const args = boundedText(item.args, 192);
          return {
            id: item.id,
            name: item.name,
            argsPreview: args.text,
            startedAt: item.startedAt,
            elapsedMs: Math.max(0, end - item.startedAt),
            ...(item.lastOutputAt === undefined ? {} : { lastOutputAt: item.lastOutputAt }),
            ...(args.truncated || item.truncated ? { truncated: true } : {}),
          };
        }),
      omittedActiveTools: this.untrackedActiveTools,
      events: candidates.map((event) => ({ ...event })),
      ...(this.latestMessage ? { latestMessage: { ...this.latestMessage } } : {}),
      ...(tool ? { tool: { ...tool } } : {}),
      nextCursor: "",
      gap: after !== undefined && after < firstRetained - 1,
      hasMore: false,
      omittedEvents: 0,
    };
    for (;;) {
      const last = snapshot.events.at(-1)?.seq ?? cursorBase;
      snapshot.nextCursor = `${this.runId}:${last}`;
      snapshot.hasMore = last < this.sequence;
      snapshot.omittedEvents = this.sequence - snapshot.events.length;
      if (Buffer.byteLength(JSON.stringify(snapshot), "utf8") <= maxBytes) return snapshot;
      if (snapshot.events.length > 1) snapshot.events.pop();
      else if (snapshot.activeTools.length) {
        snapshot.activeTools.pop();
        snapshot.omittedActiveTools++;
      } else if (snapshot.tool && (snapshot.tool.args || snapshot.tool.output)) {
        snapshot.tool.args = boundedText(
          snapshot.tool.args,
          Math.floor(Buffer.byteLength(snapshot.tool.args) / 2),
        ).text;
        snapshot.tool.output = boundedText(
          snapshot.tool.output,
          Math.floor(Buffer.byteLength(snapshot.tool.output) / 2),
        ).text;
        snapshot.tool.truncated = true;
      } else if (snapshot.latestMessage) {
        delete snapshot.latestMessage;
        snapshot.omittedLatestMessage = true;
      } else if (snapshot.events.length) snapshot.events.pop();
      else throw new Error("Inspection metadata exceeds the activity response limit");
    }
  }

  private hasActiveTools(): boolean {
    return this.untrackedActiveTools > 0 || [...this.tools.values()].some((tool) => tool.status === "running");
  }

  private addEvent(type: string, text: string, at: number, toolCallId?: string, truncated = false): void {
    this.lastActivityAt = at;
    const preview = boundedText(text, 256);
    this.events.push({
      seq: ++this.sequence,
      at,
      type,
      text: preview.text,
      ...(toolCallId ? { toolCallId } : {}),
      ...(truncated || preview.truncated ? { truncated: true } : {}),
    });
    if (this.events.length > MAX_EVENTS) this.events.shift();
  }
}
