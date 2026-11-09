import { createHash } from "node:crypto";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";

export const SUBAGENT_REPORT_TOOL_NAME = "subagent_report";
export const MAX_SUBAGENT_REPORT_BYTES = 1_024 * 1_024;

const reportItems = () => Type.Array(Type.String({ maxLength: 4_000 }), { maxItems: 200 });

/** These limits bound transport data, not the work a child can do. */
export const SubagentReportSchema = Type.Object(
  {
    outcome: Type.Union([Type.Literal("completed"), Type.Literal("failed"), Type.Literal("blocked")]),
    summary: Type.String({ minLength: 1, maxLength: 4_000, pattern: "\\S" }),
    result: Type.Optional(Type.String({ maxLength: MAX_SUBAGENT_REPORT_BYTES })),
    changed_files: Type.Optional(reportItems()),
    validation: Type.Optional(reportItems()),
    risks: Type.Optional(reportItems()),
    artifacts: Type.Optional(reportItems()),
  },
  { additionalProperties: false },
);

export type SubagentReport = Static<typeof SubagentReportSchema>;

export function isSubagentReport(value: unknown): value is SubagentReport {
  return (
    Check(SubagentReportSchema, value) && Buffer.byteLength(JSON.stringify(value), "utf8") <= MAX_SUBAGENT_REPORT_BYTES
  );
}

export function validateSubagentReport(value: unknown): SubagentReport {
  if (!isSubagentReport(value)) throw new Error("Invalid or oversized subagent report");
  return value;
}

/** Hash the exact UTF-8 JSON bytes served by report retrieval. */
export function subagentReportReference(report: SubagentReport) {
  const bytes = Buffer.from(JSON.stringify(report), "utf8");
  return { sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length };
}
