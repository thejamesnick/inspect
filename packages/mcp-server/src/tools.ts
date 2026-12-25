// MCP server factory. See Docs/MCP-Contract.md.
// Tool names are registered bare (status, get_errors, ...); OpenCode exposes them as inspect_*.
// Tool implementations live in ./tools/.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerErrorTools } from "./tools/error-tools.js";
import { registerEvidenceTools } from "./tools/evidence-tools.js";
import { SERVER_INSTRUCTIONS, SERVER_VERSION, type ServerDeps, type ToolContext } from "./tools/shared.js";
import { registerStatusTools } from "./tools/status-tools.js";

export { normalizeOrigin } from "./allowlist.js";
export { FORMAT, NO_SESSIONS_MESSAGE, PROTOCOL_VERSION, SERVER_INSTRUCTIONS, SERVER_VERSION, type ServerDeps } from "./tools/shared.js";

export function createInspectServer(deps: ServerDeps): McpServer {
  const version = deps.version ?? SERVER_VERSION;
  const server = new McpServer(
    { name: "inspect", version },
    { instructions: SERVER_INSTRUCTIONS, capabilities: { tools: {} } },
  );
  const ctx: ToolContext = {
    server,
    deps,
    store: deps.store,
    bridge: deps.bridge,
    now: deps.now ?? (() => new Date().toISOString()),
    version,
  };
  registerStatusTools(ctx);
  registerErrorTools(ctx);
  registerEvidenceTools(ctx);
  // run_probes: only registered when the capability is enabled (Phase 4).
  return server;
}
