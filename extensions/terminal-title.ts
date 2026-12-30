import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function terminalTitle(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "set_terminal_title",
    label: "Set Terminal Title",
    description: "Set the terminal window or tab title.",
    parameters: Type.Object({ title: Type.String() }),
    async execute(_id, { title }, _signal, _onUpdate, ctx) {
      if (/\p{Cc}/u.test(title)) throw new Error("The terminal title cannot contain control characters.");
      if (!ctx.hasUI) {
        return {
          content: [{ type: "text", text: "Cannot set the terminal title without a UI." }],
          details: { sent: false },
        };
      }
      ctx.ui.setTitle(title);
      return { content: [{ type: "text", text: "Sent the terminal title." }], details: { sent: true } };
    },
  });
}
