import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const POLL_INTERVAL_MS = 20;
const directory = process.env.PI_SUBAGENT_TEST_DIRECTORY;
if (!directory) throw new Error("PI_SUBAGENT_TEST_DIRECTORY is required");
mkdirSync(directory, { recursive: true });
writeFileSync(join(directory, "child.pid"), String(process.pid));

let stateRequests = 0;
let promptRequests = 0;
let runStarted = false;
let runSettled = false;
let runCancelled = false;
let steering = [];

function mark(name, value = "") {
  writeFileSync(join(directory, `${name}.marker`), value);
}

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function respond(request, data = {}) {
  emit({ type: "response", id: request.id, command: request.type, success: true, data });
}

function waitForFile(name) {
  const path = join(directory, name);
  if (existsSync(path)) return Promise.resolve();
  return new Promise((resolve) => {
    let pollTimer;
    const check = () => {
      if (existsSync(path)) {
        clearTimeout(pollTimer);
        resolve();
        return;
      }
      pollTimer = setTimeout(check, POLL_INTERVAL_MS);
    };
    check();
  });
}

async function handle(request) {
  switch (request.type) {
    case "get_state": {
      stateRequests++;
      if (stateRequests === 1 && process.env.PI_SUBAGENT_TEST_DELAY_STARTUP === "1") {
        mark("startup-waiting");
        await waitForFile("release-startup");
      }
      respond(request, {
        isStreaming: runStarted && !runSettled,
        isCompacting: false,
        thinkingLevel: "off",
      });
      return;
    }
    case "prompt": {
      promptRequests++;
      mark("prompt-received", `${promptRequests}\n${typeof request.message === "string" ? request.message : ""}`);
      if (process.env.PI_SUBAGENT_TEST_DELAY_RUN_START === "1") {
        await waitForFile("release-run-start");
      }
      runStarted = true;
      emit({ type: "agent_start" });
      emit({ type: "message_start", message: { role: "user", content: request.message } });
      mark("agent-started");
      if (process.env.PI_SUBAGENT_TEST_DELAY_ACCEPTANCE === "1") {
        await waitForFile("release-acceptance");
      }
      mark("prompt-accepted");
      respond(request);
      await waitForFile("release-completion");
      if (!runCancelled) {
        runSettled = true;
        emit({
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "RPC child completed the assigned task." }],
            stopReason: "stop",
          },
        });
        const report = {
          outcome: "completed",
          summary: "RPC child completed the assigned task.",
          result: "RPC child completed the assigned task.",
          changed_files: [], validation: ["RPC lifecycle fixture"], risks: [], artifacts: [],
        };
        const toolCallId = `report-${promptRequests}`;
        emit({ type: "tool_execution_start", toolName: "subagent_report", toolCallId, args: report });
        emit({ type: "tool_execution_end", toolName: "subagent_report", toolCallId, isError: false,
          result: { content: [{ type: "text", text: "Final report recorded." }], details: report, terminate: true } });
        emit({ type: "agent_end", willRetry: false });
        emit({ type: "agent_settled", aborted: false });
        mark("completion-emitted");
      }
      return;
    }
    case "steer":
      steering.push(request.message);
      emit({ type: "queue_update", steering, followUp: [] });
      mark("steer-received");
      respond(request, { disposition: "queued" });
      await waitForFile("release-steering");
      if (!runCancelled && !runSettled && steering.includes(request.message)) {
        steering = steering.filter((message) => message !== request.message);
        emit({ type: "message_start", message: { role: "user", content: request.message } });
        emit({ type: "queue_update", steering, followUp: [] });
        mark("steer-delivered");
      }
      return;
    case "clear_queue": {
      mark("clear-queue");
      const cleared = steering;
      steering = [];
      respond(request, { steering: cleared, followUp: [] });
      return;
    }
    case "abort":
      runCancelled = true;
      mark("abort");
      respond(request);
      return;
    case "get_messages":
      respond(request, { messages: [] });
      return;
    case "get_session_stats":
      respond(request, {});
      return;
    case "get_available_models":
      respond(request, { models: [] });
      return;
    default:
      respond(request);
  }
}

process.on("SIGTERM", () => {
  mark("child-stopped");
  process.exit(0);
});

const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return;
  }
  void handle(request).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
    process.exitCode = 1;
  });
});
