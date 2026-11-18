// Source-owned offline sandbox fixtures. Documentation is not executable input.
export const recipes = [
  async function recipe0() {
    const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
    const details = processEnvelope.details;
    const status = details.process ?? details;
    const stderr = status.stderr ?? details.stderr;
    const artifact = details.artifact ?? status.artifact;
    const failed = processEnvelope.is_error === true || details.ok === false
      || (typeof status.exit_code === "number" && status.exit_code !== 0)
      || status.signal != null || status.timed_out === true || status.stop_reason != null;
    const hasStructuredError = isObject(details.error)
      && typeof details.error.message === "string" && details.error.message.length > 0;
    const hasStderrReference = (isObject(stderr) && typeof stderr.artifact === "string" && stderr.artifact.length > 0)
      || (isObject(artifact) && typeof artifact.stderr_path === "string" && artifact.stderr_path.length > 0);
    const checkpoint = {
      details,
      is_error: processEnvelope.is_error,
      preview_truncated: processEnvelope.preview_truncated,
      ...(!artifact && typeof processEnvelope.stdout_text === "string"
        ? { stdout_text: processEnvelope.stdout_text } : {}),
      ...(failed && !hasStructuredError && !hasStderrReference
        && typeof processEnvelope.preview === "string" && processEnvelope.preview.length > 0
        ? { failure_display: processEnvelope.preview } : {}),
    };
    store("saved-query-envelope", checkpoint);
    store("saved-query-selection", undefined);
    store("saved-string-field-config", undefined);
    store("saved-string-field-state", undefined);
  },
  async function recipe1() {
    const obsoleteKeys = ["saved-query-envelope", "saved-query-selection"];
    for (const key of obsoleteKeys) store(key, undefined);
    return { deleted: obsoleteKeys };
  },
];
