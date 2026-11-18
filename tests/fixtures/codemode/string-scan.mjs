// Source-owned offline sandbox fixtures. Documentation is not executable input.
export const recipes = [
  async function recipe0() {
    const saved = load("saved-query-envelope");
    const identity = await tools.capture_read({ saved_capture: saved,
      project: { fields: { time: "/time", pod: "/labels/pod" }, limit: 200 } });
    const projected = identity.document?.rows?.projection;
    if (!identity.read_ok || !projected?.scan_complete || !projected.fields_complete)
      return { stage: "identity", decoded: identity };
    const representative = await tools.capture_read({ saved_capture: saved,
      string_field: { pointer: "/message", row_index: 0,
        identity_pointers: { time: "/time", pod: "/labels/pod" }, max_bytes: 2048 } });
    return { identity, representative, claim_scope: "representative message only" };
  },
  async function recipe1() {
    const decoded = await tools.capture_read({ saved_capture: load("saved-query-envelope"),
      selection: load("saved-query-selection"), string_scan: load("saved-string-scan-config") });
    const scan = decoded.document?.string_scan;
    if (!decoded.read_ok || !scan?.scan_complete || !scan.fields_complete || scan.limit_reached !== null)
      return { complete: false, status: decoded.status, capture: decoded.capture,
        capture_ref: decoded.capture_ref, provenance: decoded.provenance,
        error: decoded.decode_error, scan };
    return { complete: true, request: decoded.request, process: decoded.process,
      status: decoded.status, capture: decoded.capture, provenance: decoded.provenance,
      producer_metadata: decoded.document.producer_metadata, scan };
  },
  async function recipe2() {
    const decoded = await tools.capture_read({ saved_capture: load("saved-query-envelope"),
      selection: { rows_pointer: "/spec/template/spec/containers" },
      project: { fields: { name: "/name", cpu: "/resources/requests/cpu",
        memory: "/resources/requests/memory" } } });
    const p = decoded.document?.rows?.projection;
    if (!decoded.read_ok || !p?.scan_complete || !p.fields_complete) return decoded;
    const expected = ["api", "worker", "proxy", "metrics"];
    const names = p.items.map((row) => row.name);
    if (names.length !== expected.length || new Set(names).size !== expected.length
        || expected.some((name) => !names.includes(name)))
      return { complete: false, error: "Missing, duplicate, or unexpected container", names };
    return { complete: true, layer: "current spec", containers: p.items,
      capture_ref: decoded.capture_ref, provenance: decoded.provenance };
  },
];
