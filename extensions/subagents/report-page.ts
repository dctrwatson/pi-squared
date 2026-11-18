export const MAX_SUBAGENT_RESPONSE_BYTES = 16 * 1_024;

export interface Utf8SubagentReportPage {
  encoding: "utf8";
  data: string;
  offset: number;
  nextOffset: number | null;
}

export function isUtf8SubagentReportPage(value: unknown): value is Utf8SubagentReportPage {
  return (
    value !== null &&
    typeof value === "object" &&
    "encoding" in value &&
    value.encoding === "utf8" &&
    "data" in value &&
    typeof value.data === "string" &&
    value.data.isWellFormed() &&
    "offset" in value &&
    typeof value.offset === "number" &&
    Number.isSafeInteger(value.offset) &&
    value.offset >= 0 &&
    "nextOffset" in value &&
    (value.nextOffset === null ||
      (typeof value.nextOffset === "number" &&
        Number.isSafeInteger(value.nextOffset) &&
        value.nextOffset === value.offset + Buffer.byteLength(value.data, "utf8")))
  );
}

/** Include all host metadata before fitting the JSON response. Saved bytes and hashes do not change. */
export function boundSubagentReportPage<T extends Utf8SubagentReportPage>(page: T): T {
  if (Buffer.byteLength(JSON.stringify(page), "utf8") <= MAX_SUBAGENT_RESPONSE_BYTES) return { ...page };
  const bytes = Buffer.from(page.data, "utf8");
  let low = 1;
  let high = bytes.length;
  let fitted: T | undefined;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    let end = middle;
    while (end > 0 && end < bytes.length && (bytes.readUInt8(end) & 0xc0) === 0x80) end--;
    const candidate = {
      ...page,
      data: bytes.subarray(0, end).toString("utf8"),
      nextOffset: end < bytes.length ? page.offset + end : page.nextOffset,
    };
    if (Buffer.byteLength(JSON.stringify(candidate), "utf8") <= MAX_SUBAGENT_RESPONSE_BYTES) {
      if (end > 0) fitted = candidate;
      low = middle + 1;
    } else high = middle - 1;
  }
  if (!fitted) throw new Error("Report page metadata leaves no room for a UTF-8 character");
  return fitted;
}
