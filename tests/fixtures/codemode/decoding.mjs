// Source-owned offline sandbox fixtures. Documentation is not executable input.
export const recipes = [
  async function recipe0() {
    const decoded = await tools.capture_read({
      saved_capture: load("saved-query-envelope"),
      selection: load("saved-query-selection"),
      project: { fields: { time: "/timestamp", value: "/value" }, limit: 100 },
      // Use /metric only if that observed value contains both metric name and unit.
      reduce: { group_pointer: "/metric", value_pointer: "/value", time_pointer: "/timestamp" },
    });
    if (!decoded.read_ok) return decoded;
    if (decoded.document?.rows?.state !== "array") return { ...decoded, read_ok: false, stage: "selected_shape" };
    store("saved-query-capture", decoded);
    return decoded;
  },
  async function recipe1() {
    const decoded = await tools.capture_read({
      saved_capture: load("saved-query-envelope"),
      format: "jsonl",
      project: { fields: { time: "/time", caller: "/labels/caller" }, limit: 100 },
      reduce: { group_pointer: "/labels/caller", value_pointer: "/duration_ms" },
    });
    if (!decoded.read_ok) return decoded;
    store("saved-query-capture", decoded);
    return decoded;
  },
  async function recipe2() {
    const decoded = await tools.capture_read({
      saved_capture: load("saved-query-envelope"),
      gzip_field: {
        pointer: "/payload/compressed",
        max_decoded_bytes: 256 * 1024,
        start_byte: 0,
        max_bytes: 16 * 1024,
      },
    });
    if (!decoded.read_ok) return decoded;
    const page = decoded.document.gzip_field;
    return {
      text: page.text,
      total_decoded_bytes: page.total_decoded_bytes,
      start_byte: page.start_byte,
      next_start_byte: page.next_start_byte,
      eof: page.eof,
      crc_verified: page.crc_verified,
      provenance: decoded.provenance,
    };
  },
];
