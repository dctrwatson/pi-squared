import type { SubagentBackendFactory } from "./backend.ts";
import { createPiRpcBackend } from "./pi-backend.ts";

export const createSubagentBackend: SubagentBackendFactory = createPiRpcBackend;
