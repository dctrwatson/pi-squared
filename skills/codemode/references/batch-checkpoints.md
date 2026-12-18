# Isolate process branches

Use this recipe only when independent process calls need a shared checkpoint. Look up unfamiliar tool declarations as described in the [codemode skill](../SKILL.md). The script still checks the exact names before dispatch. Tool results with `outputSchema` can resolve to structured error envelopes; inspect `is_error`, `details.ok`, and process status instead of relying on `catch`.

Store a small pending list as `[{ key, tool, args, request }, ...]` in `saved-query-pending-branches`. Keep arguments bounded and free of credentials, authorization text, and raw arrays. `request` is only caller-approved scalar labels and limits. Select keys explicitly for every dispatch; a stored pending list does not authorize a retry.

```js
const candidates = load("saved-query-pending-branches") ?? [];
const selectedKeys = ["branch-a"]; // consciously select keys for this dispatch
const previous = load("saved-query-batch");
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const clean = (value, max = 64) => typeof value === "string"
  ? value.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, max) : undefined;
const integer = (value) => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const pick = (source, keys) => Object.fromEntries(keys.flatMap((key) => {
  const value = source?.[key];
  if (typeof value === "string") return clean(value, key === "mode" ? 32 : 64) ? [[key, clean(value, key === "mode" ? 32 : 64)]] : [];
  return integer(value) !== undefined ? [[key, value]] : [];
}));
function compactOutcome(value, branch = {}) {
  if (value?.version === 1) return value;
  const envelope = isRecord(value) ? value : {};
  const details = isRecord(envelope.details) ? envelope.details : {};
  const process = isRecord(details.process) ? details.process : details;
  const stdout = isRecord(process.stdout) ? process.stdout : isRecord(details.stdout) ? details.stdout : {};
  const stderr = isRecord(process.stderr) ? process.stderr : isRecord(details.stderr) ? details.stderr : {};
  const failed = envelope.is_error === true || envelope.ok === false || details.ok === false
    || (typeof process.exit_code === "number" && process.exit_code !== 0)
    || process.signal != null || process.timed_out === true || process.stop_reason != null;
  const succeeded = details.ok === true && envelope.is_error !== true && process.exit_code === 0
    && process.signal === null && process.timed_out === false && process.stop_reason === null && process.cleanup === "complete";
  const requestSource = isRecord(branch.request) ? branch.request : isRecord(details.request) ? details.request : {};
  const request = { ...(clean(branch.tool ?? details.tool) ? { tool: clean(branch.tool ?? details.tool) } : {}), ...pick(requestSource, ["request_id", "started_at", "mode", "limit"]) };
  const limits = {
    ...pick(requestSource, ["max_output_bytes", "timeout_seconds"]),
    ...pick(details.request?.capture_limits, ["stdout_bytes", "stderr_bytes"]),
  };
  const processStatus = {};
  for (const key of ["exit_code", "signal", "timed_out", "stop_reason", "cleanup"]) {
    const value = process[key];
    if (key === "exit_code" && (Number.isSafeInteger(value) || value === null)
      || key === "timed_out" && typeof value === "boolean"
      || value === null) processStatus[key] = value;
    else if (typeof value === "string" && clean(value)) processStatus[key] = clean(value);
  }
  const artifact = isRecord(details.artifact) ? details.artifact : isRecord(process.artifact) ? process.artifact : {};
  const error = isRecord(details.error) ? details.error : {};
  const captured = {};
  if (integer(stdout.captured_raw_bytes) !== undefined) captured.stdout_bytes = stdout.captured_raw_bytes;
  if (integer(stderr.captured_raw_bytes) !== undefined) captured.stderr_bytes = stderr.captured_raw_bytes;
  return {
    version: 1, request,
    execution: failed ? "failed" : succeeded ? "ok" : "unknown",
    capture: clean(stdout.capture ?? details.capture) ?? "unknown",
    decode: "not_attempted", process: processStatus, limits, captured,
    ...(typeof artifact.id === "string" ? { capture_ref: { artifact_id: clean(artifact.id, 128) } } : {}),
    ...(clean(error.code) ? { error_code: clean(error.code) } : {}),
  };
}
const oldCompleted = isRecord(previous?.completed) ? previous.completed : {};
const candidatesByKey = new Map(candidates.map((branch) => [branch.key, branch]));
const completed = Object.fromEntries(Object.entries(oldCompleted).map(([key, value]) =>
  [key, compactOutcome(value, candidatesByKey.get(key))]));
const status = {};
if (isRecord(previous?.status)) {
  for (const [key, value] of Object.entries(previous.status)) {
    const state = value?.state;
    if (["unexecuted", "settled", "error", "cancelled"].includes(state)) status[key] = { state };
    else if (state === "complete") status[key] = { state: "settled" };
  }
}
for (const key of Object.keys(completed)) status[key] ??= { state: "settled" };
const checkpoint = { completed, status };
const terminal = ["settled", "error", "cancelled"];
const branches = candidates.filter(({ key }) => selectedKeys.includes(key)
  && !Object.hasOwn(checkpoint.completed, key) && !terminal.includes(checkpoint.status[key]?.state));
for (const { key } of branches) checkpoint.status[key] = { state: "unexecuted" };
if (!branches.length) return checkpoint;
const maxOutcome = () => ({
  version: 1,
  request: { tool: "x".repeat(64), request_id: "x".repeat(64), started_at: "x".repeat(64), mode: "x".repeat(32), limit: Number.MAX_SAFE_INTEGER },
  execution: "unknown", capture: "x".repeat(64), decode: "not_attempted",
  process: { exit_code: Number.MIN_SAFE_INTEGER, signal: "x".repeat(64), timed_out: true, stop_reason: "x".repeat(64), cleanup: "x".repeat(64) },
  limits: { max_output_bytes: Number.MAX_SAFE_INTEGER, timeout_seconds: Number.MAX_SAFE_INTEGER, stdout_bytes: Number.MAX_SAFE_INTEGER, stderr_bytes: Number.MAX_SAFE_INTEGER },
  captured: { stdout_bytes: Number.MAX_SAFE_INTEGER, stderr_bytes: Number.MAX_SAFE_INTEGER },
  capture_ref: { artifact_id: "x".repeat(128) }, error_code: "X".repeat(64),
});
const projected = { completed: { ...checkpoint.completed }, status: { ...checkpoint.status } };
for (const { key } of branches) {
  projected.completed[key] = maxOutcome();
  projected.status[key] = { state: "settled" };
}
if (JSON.stringify(projected).length > 262144) {
  return { dispatch: "blocked", state: "unexecuted", reason: "reduce selectedKeys to fit the per-value store cap" };
}
const declarations = await Promise.all(branches.map(async ({ tool }) =>
  ALL_TOOLS.some(({ name }) => name === tool) ? await describeTool(tool) : undefined));
if (declarations.some((declaration) => !declaration)) {
  try {
    store("saved-query-batch", checkpoint);
    return checkpoint; // actual preflight status; no branch was dispatched
  } catch {
    return { dispatch: "blocked", state: "unexecuted", reason: "cannot save preflight status; no branches dispatched" };
  }
}
// Native store() checks both caps before changing its value or pending write. Reserve total capacity after metadata preflight.
try {
  store("saved-query-batch", projected);
} catch {
  return { dispatch: "blocked", state: "unexecuted", reason: "store reservation failed; no branches dispatched" };
}
await Promise.all(branches.map(async (branch) => {
  const { key, tool, args } = branch;
  try {
    const result = await tools[tool](args);
    checkpoint.completed[key] = compactOutcome(result, branch);
    checkpoint.status[key] = { state: "settled" };
  } catch {
    checkpoint.status[key] = { state: "error" }; // inspect details.calls; do not save raw error text
  }
}));
// Replace the reserved projection; no early return may commit its placeholder outcomes.
store("saved-query-batch", checkpoint);
return checkpoint;
```

The reservation uses Pi's native `store()` admission check against both the 262,144-character per-value limit and the 1,048,576-character total limit, including key text. The check accounts for values already in the store; Pi exposes no key-list or total-size API. Do not infer spare capacity from the current checkpoint alone. The projected outcome is temporary: final `store()` replaces it with actual results. There is no return after a successful reservation until that replacement. If the script fails or is cancelled, its writes roll back.

`completed[key]` is a bounded process/status summary, not an evidence cache. `execution` checks envelope `is_error` and process details; a structured error envelope can resolve normally and still mean `execution: "failed"`. `capture` and `decode` remain separate; this recipe leaves decode as `not_attempted`. The summary keeps only selected request labels, limits, process status, captured byte counts, error code, and an opaque artifact ID. It never keeps previews, `stdout_text`, raw records, argument arrays, paths, or error messages. Project or decode data inside the branch before discarding the result; for a later read, retain an artifact reference.

`settled` means the nested call returned, not that execution or evidence succeeded. A failed executed key stays terminal and is not retried by this recipe. `unexecuted` means dispatch preflight or store admission blocked dispatch; it is eligible only when you explicitly select its key again after fixing the block. Check outer `details.calls`; when it explicitly says `cancelled`, reconcile that key to `{ state: "cancelled" }` and keep it terminal. Do not infer cancellation from a generic caught error. Recover a failed or cancelled read only after reviewing its saved status and deliberately adding a new key/request. Branch catches let completed summaries commit after a sibling error. If the whole codemode script is cancelled or fails, its store writes roll back; inspect outer `details.calls` and use only the prior checkpoint.