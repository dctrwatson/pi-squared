// Source-owned offline sandbox fixtures. Documentation is not executable input.
export const recipes = [
  async function recipe0() {
    const config = load("saved-string-field-config");
    if (!config) return { read_ok: false, error: "Select the saved format, row, and string field first" };
    const previous = load("saved-string-field-state");
    if (previous?.eof) return { read_ok: false, stage: "already_read", source_ref: previous.source_ref,
      error: "Field state ended; use retained facts or clear state for a new capture or field" };
    const decoded = await tools.capture_read({
      saved_capture: load("saved-query-envelope"), format: config.format, selection: config.selection,
      string_field: { max_bytes: 2048, ...config.string_field, ...(previous?.next_cursor ?? {}) },
    });
    if (!decoded.read_ok) return decoded;
    const page = decoded.document?.string_field;
    if (!page || !page.identity_complete || page.errors.length > 0)
      return { ...decoded, read_ok: false, stage: "string_identity" };
    if (previous && (JSON.stringify(previous.source_ref) !== JSON.stringify(page.source_ref)
        || JSON.stringify(previous.identity) !== JSON.stringify(page.identity)
        || JSON.stringify(previous.provenance) !== JSON.stringify(decoded.provenance)
        || previous.total_bytes !== page.total_bytes))
      return { read_ok: false, stage: "string_source_changed", status: decoded.status,
        capture: decoded.capture, source_ref: page.source_ref };
    store("saved-string-field-state", {
      source_ref: page.source_ref, identity: page.identity, provenance: decoded.provenance,
      total_bytes: page.total_bytes, next_cursor: page.next_cursor, eof: page.eof,
    });
    return { request: decoded.request, process: decoded.process, status: decoded.status,
      capture: decoded.capture, capture_ref: decoded.capture_ref, provenance: decoded.provenance,
      string_field: page };
  },
];
