import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { PRODUCTION_AUDIT_POLICY } from "./audit-prod-policy.mjs";

const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value, keys) {
  return isRecord(value)
    && Object.keys(value).length === keys.length
    && keys.every((key) => Object.hasOwn(value, key));
}

function addFailure(failures, message) {
  if (!failures.includes(message)) {
    failures.push(message);
  }
}

function validateMetadata(failures, metadata, findings) {
  if (!hasExactKeys(metadata, ["vulnerabilities", "dependencies"])) {
    addFailure(failures, "npm audit metadata is malformed");
    return;
  }
  const vulnerabilityKeys = ["info", "low", "moderate", "high", "critical", "total"];
  if (!hasExactKeys(metadata.vulnerabilities, vulnerabilityKeys)
    || !vulnerabilityKeys.every((key) => Number.isSafeInteger(metadata.vulnerabilities[key]) && metadata.vulnerabilities[key] >= 0)) {
    addFailure(failures, "npm audit vulnerability metadata is malformed");
  } else {
    const counts = { info: 0, low: 0, moderate: 0, high: 0, critical: 0 };
    for (const finding of Object.values(findings)) {
      if (isRecord(finding) && Object.hasOwn(counts, finding.severity)) {
        counts[finding.severity] += 1;
      }
    }
    for (const severity of Object.keys(counts)) {
      if (metadata.vulnerabilities[severity] !== counts[severity]) {
        addFailure(failures, `npm audit vulnerability metadata ${severity} does not match findings`);
      }
    }
    if (metadata.vulnerabilities.total !== Object.keys(findings).length) {
      addFailure(failures, "npm audit vulnerability metadata total does not match findings");
    }
  }

  const dependencyKeys = ["prod", "dev", "optional", "peer", "peerOptional", "total"];
  if (!hasExactKeys(metadata.dependencies, dependencyKeys)
    || !dependencyKeys.every((key) => Number.isSafeInteger(metadata.dependencies[key]) && metadata.dependencies[key] >= 0)) {
    addFailure(failures, "npm audit dependency metadata is malformed");
  }
}

export function evaluateAudit(audit) {
  const failures = [];
  if (!hasExactKeys(audit, ["auditReportVersion", "vulnerabilities", "metadata"])
    || audit.auditReportVersion !== PRODUCTION_AUDIT_POLICY.auditReportVersion
    || !isRecord(audit.vulnerabilities)) {
    addFailure(failures, "npm audit output is malformed");
    return { ok: false, failures };
  }

  const findings = audit.vulnerabilities;
  validateMetadata(failures, audit.metadata, findings);
  if (Object.keys(findings).length > 0) {
    addFailure(failures, "production vulnerability findings are present");
  }
  return { ok: failures.length === 0, failures };
}

export function formatAuditSummary(result) {
  if (result.ok) {
    return "audit:prod passed: zero production vulnerabilities";
  }
  const visibleFailures = result.failures.slice(0, 4);
  const remaining = result.failures.length - visibleFailures.length;
  const suffix = remaining > 0 ? `; ${remaining} more` : "";
  return `audit:prod failed: ${visibleFailures.join("; ")}${suffix}`;
}

export function runNpmAudit({
  cwd = REPOSITORY_ROOT,
  spawnProcess = spawn,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  policy = PRODUCTION_AUDIT_POLICY.command,
} = {}) {
  return new Promise((resolveRun, rejectRun) => {
    let child;
    try {
      child = spawnProcess("npm", ["audit", "--omit=dev", "--json"], {
        cwd,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      rejectRun(new Error(`cannot start npm audit: ${error instanceof Error ? error.message : String(error)}`));
      return;
    }
    if (!child || typeof child.once !== "function" || !child.stdout || !child.stderr || typeof child.kill !== "function") {
      rejectRun(new Error("cannot start npm audit: invalid child process"));
      return;
    }

    const stdout = [];
    const stderr = [];
    let outputBytes = 0;
    let terminationReason;
    let timeoutTimer;
    let forceKillTimer;
    let settled = false;

    const clearTimers = () => {
      if (timeoutTimer !== undefined) clearTimer(timeoutTimer);
      if (forceKillTimer !== undefined) clearTimer(forceKillTimer);
      timeoutTimer = undefined;
      forceKillTimer = undefined;
    };
    const cleanup = () => {
      clearTimers();
      child.stdout.removeListener("data", onStdout);
      child.stderr.removeListener("data", onStderr);
      child.removeListener("error", onError);
      child.removeListener("close", onClose);
    };
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      callback(value);
    };
    const sendKill = (signal) => {
      try {
        child.kill(signal);
      } catch {
        return false;
      }
      return true;
    };
    const beginTermination = (reason) => {
      if (terminationReason) return;
      terminationReason = reason;
      sendKill("SIGTERM");
      if (settled) return;
      const timer = setTimer(() => {
        sendKill("SIGKILL");
      }, policy.killGraceMs);
      if (settled) {
        clearTimer(timer);
      } else {
        forceKillTimer = timer;
      }
    };
    const capture = (target) => (chunk) => {
      if (terminationReason) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      outputBytes += buffer.length;
      if (outputBytes > policy.maxOutputBytes) {
        beginTermination("output-overflow");
        return;
      }
      target.push(buffer);
    };
    const onStdout = capture(stdout);
    const onStderr = capture(stderr);
    const onError = (error) => {
      finish(rejectRun, new Error(`cannot start npm audit: ${error.message}`));
    };
    const onClose = (code, signal) => {
      finish(resolveRun, {
        code,
        signal,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        terminationReason,
      });
    };

    child.stdout.on("data", onStdout);
    child.stderr.on("data", onStderr);
    child.once("error", onError);
    child.once("close", onClose);
    const timer = setTimer(() => {
      beginTermination("timeout");
    }, policy.timeoutMs);
    if (settled) {
      clearTimer(timer);
    } else {
      timeoutTimer = timer;
    }
  });
}

function commandFailure(result) {
  if (!isRecord(result)) return "npm audit returned an invalid process result";
  if (result.terminationReason === "timeout") return "npm audit timed out";
  if (result.terminationReason === "output-overflow") return "npm audit output exceeds the configured limit";
  if (result.terminationReason) return "npm audit was terminated";
  if (result.signal) return `npm audit ended with signal ${result.signal}`;
  if (result.code !== 0) {
    const detail = String(result.stderr ?? "").replaceAll(/\s+/g, " ").trim().slice(0, 240);
    return detail ? `npm audit exited ${result.code}: ${detail}` : `npm audit exited ${result.code}`;
  }
  return null;
}

export async function main({
  runAudit = runNpmAudit,
  logger = console,
} = {}) {
  let commandResult;
  try {
    commandResult = await runAudit();
  } catch (error) {
    logger.error(`audit:prod failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  const failedCommand = commandFailure(commandResult);
  if (failedCommand) {
    logger.error(`audit:prod failed: ${failedCommand}`);
    return 1;
  }

  let audit;
  try {
    audit = JSON.parse(commandResult.stdout);
  } catch {
    logger.error("audit:prod failed: npm audit output is malformed");
    return 1;
  }

  const result = evaluateAudit(audit);
  const output = formatAuditSummary(result);
  if (result.ok) {
    logger.log(output);
    return 0;
  }
  logger.error(output);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main();
}
