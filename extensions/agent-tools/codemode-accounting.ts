import type { ExtensionAPI, ToolCallEvent } from "@earendil-works/pi-coding-agent";

interface CallRecord {
  tool_call_id: string;
  tool: string;
  executed: boolean | null;
  is_error: boolean | null;
  state: "unfinished" | "finished";
}

interface CallBuffer {
  calls: Map<string, CallRecord>;
  started: number;
  ended: number;
  executed: number;
  rejected: number;
  budgetAdmissions: number;
}

const MAX_PARENTS = 8;
const MAX_CALLS = 128;
const MAX_TRACKED_ROOTS = 256;
const SCOPE = { scope: "native_tool_execution", backend_dispatch: "not_tracked" } as const;

export const CODEMODE_ACCOUNTING_CAPABILITIES = { budgetAdmissions: true } as const;

export interface CodemodeAccountingOptions {
  /** The host calls recordBudgetAdmission once for each charge, even if it later blocks execution. */
  trackBudgetAdmissions?: boolean;
}

/** Register after host result/grant hooks. This index contains no arguments or results. */
export function registerCodemodeAccounting(pi: Pick<ExtensionAPI, "on">, options: CodemodeAccountingOptions = {}) {
  const parents = new Map<string, CallBuffer>();
  const roots = new Map<string, "queued" | "active" | "overflow">();
  const finishedRoots = new Set<string>();
  const reset = () => {
    parents.clear();
    roots.clear();
    finishedRoots.clear();
  };
  const finishRoot = (id: string) => {
    parents.delete(id);
    roots.delete(id);
    if (id.length > 512) return;
    finishedRoots.delete(id);
    finishedRoots.add(id);
    while (finishedRoots.size > MAX_TRACKED_ROOTS) {
      const oldest = finishedRoots.values().next().value;
      if (oldest === undefined) break;
      finishedRoots.delete(oldest);
    }
  };
  const observeExecution = (parentId: string | undefined, callId: string): CallRecord | undefined => {
    const parent = parentId === undefined ? undefined : parents.get(parentId);
    const call = parent?.calls.get(callId);
    // A host can charge at preflight. Only an update, result, or duration proves execution.
    if (parent && call && call.executed === null) {
      call.executed = true;
      parent.executed += 1;
    }
    return call;
  };
  pi.on("tool_execution_start", (event) => {
    if (event.parentToolCallId) {
      if (roots.get(event.parentToolCallId) === "queued") {
        if (parents.size >= MAX_PARENTS) roots.set(event.parentToolCallId, "overflow");
        else {
          roots.set(event.parentToolCallId, "active");
          parents.set(event.parentToolCallId, {
            calls: new Map(),
            started: 0,
            ended: 0,
            executed: 0,
            rejected: 0,
            budgetAdmissions: 0,
          });
        }
      }
      const parent = parents.get(event.parentToolCallId);
      if (parent) {
        parent.started += 1;
        if (parent.calls.size < MAX_CALLS && event.toolCallId.length <= 512 && event.toolName.length <= 128) {
          parent.calls.set(event.toolCallId, {
            tool_call_id: event.toolCallId,
            tool: event.toolName,
            executed: null,
            is_error: null,
            state: "unfinished",
          });
        }
      }
    }
    if (event.toolName !== "codemode") return;
    finishedRoots.delete(event.toolCallId);
    if (roots.size < MAX_TRACKED_ROOTS && event.toolCallId.length <= 512) roots.set(event.toolCallId, "queued");
  });
  pi.on("tool_execution_update", (event) => {
    observeExecution(event.parentToolCallId, event.toolCallId);
  });
  pi.on("tool_execution_end", (event) => {
    const parent = event.parentToolCallId === undefined ? undefined : parents.get(event.parentToolCallId);
    if (parent) {
      parent.ended += 1;
      const call = parent.calls.get(event.toolCallId);
      // Pi omits durationMs when execute() did not run. A zero duration still proves execution.
      const executed = call?.executed === true || event.durationMs !== undefined;
      if (call?.executed !== true) {
        if (executed) parent.executed += 1;
        else parent.rejected += 1;
      }
      if (call) {
        call.executed = executed;
        call.is_error = event.isError;
        call.state = "finished";
      }
    }
    // A root refused before execution emits no tool_result. Release its buffer here too.
    if (event.toolName === "codemode") finishRoot(event.toolCallId);
  });
  pi.on("tool_result", (event) => {
    const nested = observeExecution(event.parentToolCallId, event.toolCallId);
    if (nested) nested.is_error = event.isError;
    if (event.toolName !== "codemode") return;
    const parent = parents.get(event.toolCallId);
    const rootState = roots.get(event.toolCallId);
    if (finishedRoots.has(event.toolCallId)) return;
    finishRoot(event.toolCallId);
    if (rootState === "queued") return;
    const unfinished = parent ? Math.max(0, parent.started - parent.ended) : null;
    const omitted = parent ? Math.max(0, parent.started - parent.calls.size) : null;
    const accounting = parent
      ? {
          ...SCOPE,
          calls: [...parent.calls.values()].map((call) => ({ ...call })),
          usage: {
            tool_executions: parent.executed,
            rejected_before_execution: parent.rejected,
            ...(parent.started > parent.executed + parent.rejected
              ? { execution_unknown: parent.started - parent.executed - parent.rejected }
              : {}),
            ...(options.trackBudgetAdmissions ? { budget_admissions: parent.budgetAdmissions } : {}),
          },
          omitted_calls: omitted,
          unfinished_calls: unfinished,
          complete: omitted === 0 && unfinished === 0,
        }
      : {
          ...SCOPE,
          calls: [],
          usage: {
            tool_executions: null,
            rejected_before_execution: null,
            execution_unknown: null,
            ...(options.trackBudgetAdmissions ? { budget_admissions: null } : {}),
          },
          omitted_calls: null,
          unfinished_calls: null,
          complete: false,
          reason: rootState === "overflow" ? "parent-capacity" : "parent-tracking-capacity",
        };
    const details =
      event.details !== null && typeof event.details === "object" && !Array.isArray(event.details) ? event.details : {};
    const annotation = `Nested calls (JSON):\n${JSON.stringify(accounting)}`;
    const outputIndex = event.content.findIndex((part) => part.type === "text" && part.text.includes("Output:\n"));
    const content =
      outputIndex >= 0
        ? event.content.map((part, index) =>
            index === outputIndex && part.type === "text"
              ? { type: "text" as const, text: part.text.replace("Output:\n", `${annotation}\n\nOutput:\n`) }
              : part,
          )
        : [{ type: "text" as const, text: annotation }, ...event.content];
    return {
      content,
      details: { ...details, call_accounting: accounting },
      ...(event.structuredContent === undefined ? {} : { structuredContent: event.structuredContent }),
    };
  });
  pi.on("session_start", reset);
  pi.on("session_shutdown", reset);
  return {
    recordBudgetAdmission(event: Pick<ToolCallEvent, "parentToolCallId">): void {
      if (!options.trackBudgetAdmissions || !event.parentToolCallId) return;
      const parent = parents.get(event.parentToolCallId);
      if (parent) parent.budgetAdmissions++;
    },
  };
}
