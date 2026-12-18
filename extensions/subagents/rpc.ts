import { type ChildProcessWithoutNullStreams as SubagentProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { RpcExtensionUIResponse, RpcSessionState, SessionStats } from "@earendil-works/pi-coding-agent";
import type {
  SubagentProcessEnvironment,
  SubagentProcessInvocation,
  SubagentProcessObserver,
  SubagentThinkingLevel,
} from "./backend.ts";

const REQUEST_TIMEOUT_MS = 30_000;
// RPC shutdown waits for runtime disposal, which can include pending credential writes.
const STOP_TERM_GRACE_MS = 30_000;
const STOP_KILL_CLOSE_MS = 5_000;
/** Do not delay a user interrupt on an unavailable clear_queue response. */
export const CLEAR_QUEUE_TIMEOUT_MS = 1_000;
const MAX_STDERR_CHARS = 64 * 1024;

export interface SubagentModelInfo {
  provider: string;
  id: string;
  name?: string;
  contextWindow?: number;
  reasoning?: boolean;
}

export type SubagentRpcOutput = Record<string, unknown>;

type PendingRequest = {
  resolve: (value: SubagentRpcOutput) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  abort?: () => void;
};

type ExitDetails = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
  intentional: boolean;
};

export interface SubagentRpcClientOptions {
  cwd: string;
  args: string[];
  env?: SubagentProcessEnvironment;
  invocation?: SubagentProcessInvocation;
  /** Host-only native process binding, completed before the first RPC command. */
  onProcess?: SubagentProcessObserver;
  onOutput: (output: SubagentRpcOutput) => void;
  onExit: (details: ExitDetails) => void;
}

export function getPiInvocation(args: string[]): { command: string; args: string[] } {
  const currentScript = process.argv[1];
  const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
  if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
    return { command: process.execPath, args: [currentScript, ...args] };
  }

  const execName = path.basename(process.execPath).toLowerCase();
  if (!/^(node|bun)(\.exe)?$/.test(execName)) {
    return { command: process.execPath, args };
  }
  return { command: "pi", args };
}

export function getSubagentRpcInvocation(
  options: Pick<SubagentRpcClientOptions, "args" | "env" | "invocation">,
): SubagentProcessInvocation {
  return options.invocation ?? getPiInvocation(options.args);
}

function isRecord(value: unknown): value is SubagentRpcOutput {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("Subagent RPC request aborted");
}

export class SubagentRpcClient {
  private process: SubagentProcess | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private requestId = 0;
  private stderr = "";
  // Keep incomplete lines in parts so each chunk needs only one scan.
  private readonly stdoutLineParts: string[] = [];
  private readonly decoder = new StringDecoder("utf8");
  private stopping = false;
  private processObserved = false;
  private closed: Promise<void> | undefined;
  private stopPromise: Promise<void> | undefined;
  private exitError: Error | undefined;
  private readonly options: SubagentRpcClientOptions;

  constructor(options: SubagentRpcClientOptions) {
    this.options = options;
  }

  async start(): Promise<void> {
    if (this.process) throw new Error("Subagent RPC process already started");
    this.stopping = false;
    const invocation = getSubagentRpcInvocation(this.options);
    const subagent = spawn(invocation.command, [...invocation.args], {
      cwd: this.options.cwd,
      env: this.options.env ? { ...this.options.env } : process.env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.process = subagent;

    subagent.stdout.on("data", (chunk: Buffer | string) => this.consumeStdout(chunk));
    subagent.stdout.on("end", () => this.finishStdout());
    subagent.stderr.on("data", (chunk: Buffer | string) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-MAX_STDERR_CHARS);
    });
    subagent.stdin.on("error", (error) => {
      if (this.stopping) return;
      this.failPending(new Error(`Subagent RPC stdin failed: ${error.message}`));
    });
    subagent.once("error", (error) => {
      if (this.process !== subagent) return;
      this.exitError = new Error(`Could not start subagent Pi: ${error.message}`);
      this.failPending(this.exitError);
    });
    this.closed = new Promise<void>((resolve) => {
      subagent.once("close", (code, signal) => {
        resolve();
        if (this.process !== subagent) return;
        this.process = null;
        this.processObserved = false;
        const error =
          this.exitError ??
          new Error(
            `Subagent Pi exited (code=${code ?? "none"}, signal=${signal ?? "none"})${this.stderr.trim() ? `: ${this.stderr.trim()}` : ""}`,
          );
        this.failPending(error);
        this.options.onExit({ code, signal, stderr: this.stderr, intentional: this.stopping });
      });
    });

    let observerTimer: ReturnType<typeof setTimeout> | undefined;
    const deadline = Date.now() + REQUEST_TIMEOUT_MS;
    try {
      // Native handlers must exist before a host can register ownership or reject the child.
      await Promise.race([
        Promise.resolve(this.options.onProcess?.(subagent)),
        new Promise<never>((_, reject) => {
          observerTimer = setTimeout(() => reject(new Error("Timed out binding subagent process")), REQUEST_TIMEOUT_MS);
        }),
        this.closed.then(() => {
          throw this.exitError ?? new Error("Subagent process closed before startup");
        }),
      ]);
      clearTimeout(observerTimer);
      if (this.process !== subagent || this.stopping) throw new Error("Subagent process stopped before startup");
      this.processObserved = true;
      // A real command/response round-trip is the readiness check, within the same startup deadline.
      this.data(await this.send({ type: "get_state" }, Math.max(1, deadline - Date.now())));
    } catch (error) {
      try {
        // A delayed observer from a closed process cannot stop a later launch.
        if (this.process === subagent) await this.stop();
      } catch (cleanupError) {
        const reason = error instanceof Error ? error.message : String(error);
        const cleanup = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
        throw new Error(`${reason}; cleanup failed: ${cleanup}`, { cause: error });
      }
      throw error;
    } finally {
      clearTimeout(observerTimer);
    }
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return await this.stopPromise;
    const subagent = this.process;
    if (!subagent) return;
    const closed = this.closed;
    if (!closed) throw new Error("Subagent process closure is unknown");
    this.stopping = true;
    this.processObserved = false;
    this.failPending(new Error("Subagent RPC process stopped"));
    const signal = (name: NodeJS.Signals) => {
      try {
        subagent.kill(name);
      } catch {
        /* A failed signal is not closure. Keep the bounded native-close wait. */
      }
    };
    const stopping = new Promise<void>((resolve, reject) => {
      const killTimer = setTimeout(() => signal("SIGKILL"), STOP_TERM_GRACE_MS);
      const closeTimer = setTimeout(() => {
        clearTimeout(killTimer);
        reject(new Error("Subagent process closure is unknown after SIGKILL; native close was not observed"));
      }, STOP_TERM_GRACE_MS + STOP_KILL_CLOSE_MS);
      void closed.then(() => {
        clearTimeout(killTimer);
        clearTimeout(closeTimer);
        resolve();
      });
      subagent.stdin.end();
      // EOF and one SIGTERM are orderly. Do not send a second signal before the deadline.
      signal("SIGTERM");
    });
    this.stopPromise = stopping;
    try {
      await stopping;
    } finally {
      if (this.stopPromise === stopping) this.stopPromise = undefined;
    }
  }

  getStderr(): string {
    return this.stderr;
  }

  async prompt(message: string, signal?: AbortSignal): Promise<void> {
    // Prompt preflight can include an extension dialog, so process exit—not a
    // fixed request timer—is the authoritative cancellation boundary.
    this.data<void>(await this.send({ type: "prompt", message }, 0, signal));
  }

  async steer(message: string): Promise<void> {
    this.data<void>(await this.send({ type: "steer", message }));
  }

  async followUp(message: string, signal?: AbortSignal): Promise<void> {
    // A queued follow-up can wait for the current turn to settle. Use process
    // exit, not a fixed timer, as its cancellation boundary.
    this.data<void>(await this.send({ type: "follow_up", message }, 0, signal));
  }

  async abort(): Promise<void> {
    this.data<void>(await this.send({ type: "abort" }));
  }

  async clearQueue(): Promise<unknown> {
    return this.data<unknown>(await this.send({ type: "clear_queue" }, CLEAR_QUEUE_TIMEOUT_MS));
  }

  async getState(): Promise<RpcSessionState> {
    return this.data<RpcSessionState>(await this.send({ type: "get_state" }));
  }

  async getMessages(): Promise<unknown[]> {
    const data = this.data<{ messages: unknown[] }>(await this.send({ type: "get_messages" }));
    return data.messages;
  }

  async getSessionStats(): Promise<SessionStats> {
    return this.data<SessionStats>(await this.send({ type: "get_session_stats" }));
  }

  async getAvailableModels(): Promise<SubagentModelInfo[]> {
    const data = this.data<{ models: SubagentModelInfo[] }>(await this.send({ type: "get_available_models" }));
    return data.models;
  }

  async setModel(provider: string, modelId: string): Promise<SubagentModelInfo> {
    return this.data<SubagentModelInfo>(await this.send({ type: "set_model", provider, modelId }));
  }

  async cycleModel(): Promise<{ model: SubagentModelInfo; thinkingLevel: SubagentThinkingLevel } | null> {
    return this.data<{ model: SubagentModelInfo; thinkingLevel: SubagentThinkingLevel } | null>(
      await this.send({ type: "cycle_model" }),
    );
  }

  async setThinkingLevel(level: SubagentThinkingLevel): Promise<void> {
    this.data<void>(await this.send({ type: "set_thinking_level", level }));
  }

  async cycleThinkingLevel(): Promise<{ level: SubagentThinkingLevel } | null> {
    return this.data<{ level: SubagentThinkingLevel } | null>(await this.send({ type: "cycle_thinking_level" }));
  }

  respondToExtensionUI(response: RpcExtensionUIResponse): void {
    this.write(response);
  }

  private consumeStdout(chunk: Buffer | string): void {
    const text = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    let start = 0;
    for (let newline = text.indexOf("\n"); newline !== -1; newline = text.indexOf("\n", start)) {
      this.handleLine(text.slice(start, newline));
      start = newline + 1;
    }
    if (start < text.length) this.stdoutLineParts.push(text.slice(start));
  }

  private finishStdout(): void {
    this.handleLine(this.decoder.end());
  }

  private handleLine(line: string): void {
    if (this.stdoutLineParts.length > 0) {
      this.stdoutLineParts.push(line);
      line = this.stdoutLineParts.join("");
      this.stdoutLineParts.length = 0;
    }
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (!line.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;

    if (parsed.type === "response" && typeof parsed.id === "string") {
      const request = this.pending.get(parsed.id);
      if (request) {
        this.removePending(parsed.id, request);
        request.resolve(parsed);
        return;
      }
    }
    this.options.onOutput(parsed);
  }

  private async send(
    command: SubagentRpcOutput,
    timeoutMs = REQUEST_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<SubagentRpcOutput> {
    if (signal?.aborted) throw abortError(signal);
    if (this.exitError) throw this.exitError;
    if (!this.processObserved) throw new Error("Subagent process binding is not complete");
    const subagent = this.process;
    if (!subagent || subagent.exitCode !== null || !subagent.stdin.writable || subagent.stdin.destroyed) {
      throw new Error(`Subagent RPC process is not available${this.stderr.trim() ? `: ${this.stderr.trim()}` : ""}`);
    }

    const id = `subagent_${++this.requestId}`;
    return new Promise<SubagentRpcOutput>((resolve, reject) => {
      let request!: PendingRequest;
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              if (!this.removePending(id, request)) return;
              reject(new Error(`Timed out waiting for subagent RPC response to ${String(command.type)}`));
            }, timeoutMs)
          : undefined;
      const abort = signal
        ? () => {
            if (!this.removePending(id, request)) return;
            reject(abortError(signal));
          }
        : undefined;
      request = { resolve, reject, timer, ...(signal ? { signal } : {}), ...(abort ? { abort } : {}) };
      this.pending.set(id, request);
      if (signal) {
        if (signal.aborted) {
          abort?.();
          return;
        }
        signal.addEventListener("abort", abort!, { once: true });
      }
      try {
        this.write({ ...command, id });
      } catch (error) {
        this.removePending(id, request);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private write(value: SubagentRpcOutput | RpcExtensionUIResponse): void {
    if (!this.processObserved) throw new Error("Subagent process binding is not complete");
    const stdin = this.process?.stdin;
    if (!stdin || !stdin.writable || stdin.destroyed) throw new Error("Subagent RPC stdin is not writable");
    stdin.write(`${JSON.stringify(value)}\n`);
  }

  private data<T>(response: SubagentRpcOutput): T {
    if (response.success !== true) {
      throw new Error(typeof response.error === "string" ? response.error : "Subagent RPC command failed");
    }
    return response.data as T;
  }

  private removePending(id: string, request: PendingRequest): boolean {
    if (this.pending.get(id) !== request) return false;
    this.pending.delete(id);
    if (request.timer) clearTimeout(request.timer);
    if (request.signal && request.abort) request.signal.removeEventListener("abort", request.abort);
    return true;
  }

  private failPending(error: Error): void {
    for (const [id, request] of this.pending) {
      this.removePending(id, request);
      request.reject(error);
    }
  }
}
