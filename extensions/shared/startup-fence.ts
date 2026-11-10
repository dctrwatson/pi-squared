import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export type NativeStartupState = "pending" | "ready" | "failed";

/** Keep this extension loaded on failure; Pi can discard an initializer that rejects. */
export function createNativeStartupFence(pi: ExtensionAPI, diagnostic: () => string) {
  let state: NativeStartupState = "pending";
  let bound = false;
  const message = () => {
    try {
      const text = diagnostic();
      if (typeof text === "string" && text.isWellFormed() && Buffer.byteLength(text) <= 512) return text;
    } catch {
      // A diagnostic failure must not reopen native input.
    }
    return "Managed startup is unavailable.";
  };
  const clearTools = () => {
    try {
      pi.setActiveTools([]);
    } catch {
      // The input and tool-call fences remain closed if the runtime is unavailable.
    }
  };
  pi.on("input", (_event, ctx) => {
    if (state === "ready") return undefined;
    try {
      ctx.ui.notify(message(), "error");
    } catch {
      /* UI failure is not admission. */
    }
    try {
      ctx.shutdown();
    } catch {
      /* Closure is separate from refusing this input. */
    }
    return { action: "handled" as const };
  });
  pi.on("tool_call", () => (state !== "ready" ? { block: true, reason: message() } : undefined));
  pi.on("session_start", (_event, ctx) => {
    bound = true;
    if (state === "failed") {
      clearTools();
      try {
        ctx.ui.notify(message(), "error");
      } catch {
        /* Keep the fence closed. */
      }
      try {
        ctx.shutdown();
      } catch {
        /* A shutdown request is not closure proof. */
      }
    }
  });
  pi.on("agent_start", (_event, ctx) => {
    if (state !== "ready") {
      try {
        ctx.abort();
      } catch {
        /* Input and tool calls remain fenced. */
      }
      try {
        ctx.shutdown();
      } catch {
        /* A shutdown request is not closure proof. */
      }
    }
  });
  pi.on("cache_warming_decision", () => (state !== "ready" ? { action: "stop" as const } : undefined));
  return {
    pending() {
      state = "pending";
    },
    admit() {
      state = "ready";
    },
    fail() {
      state = "failed";
      if (bound) clearTools();
    },
    state: () => state,
  };
}
