import type { Usage } from "@earendil-works/pi-ai";
import type { SubagentModelUsageRecord } from "./backend.ts";
import type { SubagentRpcOutput } from "./rpc.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUsageNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function usageFrom(value: unknown): Usage | undefined {
  if (!isRecord(value) || !isRecord(value.cost)) return undefined;
  const { input, output, cacheRead, cacheWrite, totalTokens, reasoning, imageOutput, cacheWrite1h } = value;
  const cost = value.cost;
  if (
    !isUsageNumber(input) ||
    !isUsageNumber(output) ||
    !isUsageNumber(cacheRead) ||
    !isUsageNumber(cacheWrite) ||
    !isUsageNumber(totalTokens) ||
    !isUsageNumber(cost.input) ||
    !isUsageNumber(cost.output) ||
    !isUsageNumber(cost.cacheRead) ||
    !isUsageNumber(cost.cacheWrite) ||
    !isUsageNumber(cost.total)
  )
    return undefined;
  if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0 && totalTokens === 0 && cost.total === 0) {
    return undefined;
  }
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens,
    ...(isUsageNumber(reasoning) ? { reasoning } : {}),
    ...(isUsageNumber(imageOutput) ? { imageOutput } : {}),
    ...(isUsageNumber(cacheWrite1h) ? { cacheWrite1h } : {}),
    cost: {
      input: cost.input,
      output: cost.output,
      cacheRead: cost.cacheRead,
      cacheWrite: cost.cacheWrite,
      total: cost.total,
      ...(typeof cost.totalFromProvider === "boolean" ? { totalFromProvider: cost.totalFromProvider } : {}),
    },
  };
}

function isIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 512 &&
    value.trim().length > 0 &&
    !/[\u0000-\u001f\u007f-\u009f]/.test(value)
  );
}

function usageRecord(
  kind: string,
  value: Record<string, unknown>,
  model: unknown,
): SubagentModelUsageRecord | undefined {
  if (!isIdentifier(value.provider) || !isIdentifier(model)) return undefined;
  const usage = usageFrom(value.usage);
  return usage ? { kind, provider: value.provider, model, usage } : undefined;
}

/** Read live usage from one Pi RPC connection. Do not read history or totals. */
export class PiLiveUsage {
  private turnOpen = false;
  private messageTimestamp: number | undefined;
  // Keep only usage entry IDs, not entry bodies. Do not evict IDs on a live connection.
  private readonly entries = new Set<string>();

  observe(output: SubagentRpcOutput): SubagentModelUsageRecord | undefined {
    switch (output.type) {
      case "turn_start":
        this.turnOpen = true;
        this.messageTimestamp = undefined;
        break;
      case "turn_end":
      case "agent_end":
      case "agent_settled":
        this.turnOpen = false;
        this.messageTimestamp = undefined;
        break;
      case "message_start": {
        const message = output.message;
        if (this.turnOpen && isRecord(message) && message.role === "assistant" && isUsageNumber(message.timestamp)) {
          this.messageTimestamp ??= message.timestamp;
        }
        break;
      }
      case "message_end": {
        const message = output.message;
        if (
          this.messageTimestamp !== undefined &&
          isRecord(message) &&
          message.role === "assistant" &&
          message.timestamp === this.messageTimestamp
        ) {
          // Pi has one assistant response per turn. Later events repeat it or carry totals.
          this.turnOpen = false;
          this.messageTimestamp = undefined;
          return usageRecord("assistant", message, message.responseModel ?? message.model);
        }
        break;
      }
      case "entry_appended": {
        const entry = output.entry;
        // Cache warming and extensions can append separate, model-attributed usage entries.
        if (!isRecord(entry) || entry.type !== "usage" || !isIdentifier(entry.id) || !isIdentifier(entry.kind)) break;
        if (this.entries.has(entry.id)) break;
        const record = usageRecord(entry.kind, entry, entry.model);
        if (record) this.entries.add(entry.id);
        return record;
      }
      // Compaction and tool summaries can have usage without a provider and model. Do not infer either.
    }
    return undefined;
  }
}
