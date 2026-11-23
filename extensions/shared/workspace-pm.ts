import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const WORKSPACE_PM_PREFIX = "../pm/";
const WORKSPACE_PM_REQUEST = "pi-squared:workspace-pm-request";

export interface WorkspacePmRoot {
  readonly source: string;
  readonly alias: string;
  readonly root: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

interface WorkspacePmRequest {
  readonly session: string;
  readonly accept: (pm: WorkspacePmRoot) => void;
}

export function registerWorkspacePmProvider(
  events: ExtensionAPI["events"],
  getRoot: (session: string) => WorkspacePmRoot | undefined,
): void {
  events?.on(WORKSPACE_PM_REQUEST, (data) => {
    if (!data || typeof data !== "object" || !("session" in data) || typeof data.session !== "string") return;
    if (!("accept" in data) || typeof data.accept !== "function") return;
    const pm = getRoot(data.session);
    if (pm) data.accept(pm);
  });
}

export function requestWorkspacePm(
  events: ExtensionAPI["events"] | undefined,
  ctx: ExtensionContext,
): WorkspacePmRoot | undefined {
  if (!events) return undefined;
  const session = ctx.sessionManager.getSessionFile?.();
  if (!session) return undefined;
  let result: WorkspacePmRoot | undefined;
  const request: WorkspacePmRequest = {
    session,
    accept: (pm) => {
      result = pm;
    },
  };
  // Pi delivers bus handlers synchronously. Query the owner instead of caching its session state.
  events.emit(WORKSPACE_PM_REQUEST, request);
  return result;
}
