import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  SUBAGENT_REPORT_TOOL_NAME,
  SubagentReportSchema,
  subagentReportReference,
  validateSubagentReport,
} from "./report.ts";

/** Load this extension explicitly in each child. Do not load it in the parent. */
export default function childSupport(pi: ExtensionAPI): void {
  pi.registerTool({
    name: SUBAGENT_REPORT_TOOL_NAME,
    label: "Subagent report",
    description: "Submit the final task report. Put the exact requested output in result. Call this tool alone, last.",
    promptGuidelines: ["Finish each task with subagent_report. Use result for the exact requested output format."],
    parameters: SubagentReportSchema,
    exposure: "model-only",
    executionMode: "sequential",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async execute(_toolCallId, params, signal) {
      signal?.throwIfAborted();
      const report = validateSubagentReport(params);
      return {
        content: [
          {
            type: "text",
            text: `Final report recorded. sha256=${subagentReportReference(report).sha256}; outcome=${report.outcome}; structure checked, claims unverified.`,
          },
        ],
        details: report,
        // Pi emits the result before it stops. Sibling tools can require another turn.
        terminate: true,
      };
    },
  });

  const activateReport = () => {
    const active = pi.getActiveTools();
    if (!active.includes(SUBAGENT_REPORT_TOOL_NAME)) pi.setActiveTools([...active, SUBAGENT_REPORT_TOOL_NAME]);
  };
  // The host can apply its custom allowlist after the extension factory runs.
  pi.on("session_start", activateReport);
  pi.on("before_agent_start", activateReport);
}
