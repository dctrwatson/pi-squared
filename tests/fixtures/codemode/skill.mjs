// Source-owned offline sandbox fixtures. Documentation is not executable input.
export const recipes = [
  async function recipe0() {
    const details = processEnvelope.details;
    const process = details.process ?? details;
    const stderr = process.stderr ?? details.stderr;
    const artifact = details.artifact ?? process.artifact;
    const hasArtifact = artifact !== undefined || typeof (process.stdout ?? details.stdout)?.artifact === "string";
    const failed = processEnvelope.is_error === true || details.ok === false
      || (typeof process.exit_code === "number" && process.exit_code !== 0)
      || process.signal != null || process.timed_out === true || process.stop_reason != null;
    const hasError = typeof details.error?.message === "string" && details.error.message.length > 0;
    const hasStderr = (typeof stderr?.artifact === "string" && stderr.artifact.length > 0)
      || (typeof artifact?.stderr_path === "string" && artifact.stderr_path.length > 0);
    store("saved-query-envelope", {
      details, is_error: processEnvelope.is_error, preview_truncated: processEnvelope.preview_truncated,
      ...(!hasArtifact && typeof processEnvelope.stdout_text === "string" ? { stdout_text: processEnvelope.stdout_text } : {}),
      ...(failed && !hasError && !hasStderr && typeof processEnvelope.preview === "string"
        ? { failure_display: processEnvelope.preview } : {}),
    });
    store("saved-query-selection", undefined);
    store("saved-string-field-config", undefined);
    store("saved-string-field-state", undefined);
  },
  async function recipe1() {
    const listed = ALL_TOOLS.some(({ name }) => name === "capture_read");
    const declared = listed ? await describeTool("capture_read") : undefined;
    if (!declared) return { read_ok: false, error: "capture_read is not callable" };
    const decoded = await tools.capture_read({ saved_capture: load("saved-query-envelope"),
      selection: load("saved-query-selection") });
    if (!decoded.read_ok) return decoded;
    if (decoded.document?.rows?.state !== "array") return { ...decoded, read_ok: false, stage: "selected_shape" };
    store("saved-query-capture", decoded);
    return decoded;
  },
  async function recipe2() {
    store("saved-query-facts", undefined);
    const decoded = await tools.capture_read({
      saved_capture: load("saved-query-envelope"),
      selection: load("saved-query-selection"),
      project: { fields: { id: "/id", type: "/type", value: "/value" }, limit: 200 },
    });
    if (!decoded.read_ok) return decoded;
    const projection = decoded.document?.rows?.projection;
    if (decoded.document?.rows?.state !== "array" || !projection)
      return { ...decoded, read_ok: false, stage: "selected_shape" };
    const projectionComplete = projection.scan_complete === true && projection.fields_complete === true
      && projection.invalid_rows === 0 && projection.limit_reached === null;
    const facts = {
      projection_complete: projectionComplete, partial: !projectionComplete,
      request: decoded.request, process: decoded.process, capture_ref: decoded.capture_ref,
      status: decoded.status, capture: decoded.capture,
      query_error: decoded.query_error, failure_display: decoded.failure_display,
      producer_metadata: decoded.document.producer_metadata,
      missing_metadata: decoded.document.missing_metadata,
      rows: projection.items, scan_complete: projection.scan_complete,
      fields_complete: projection.fields_complete, invalid_rows: projection.invalid_rows,
      limit_reached: projection.limit_reached, diagnostics: projection.diagnostics, provenance: decoded.provenance,
    };
    store("saved-query-facts", facts);
    if (!projectionComplete) return { ...facts, stage: "partial_projection" };
    // Compute statistics only here, after you also check producer coverage and process/capture status.
    return facts;
  },
];
