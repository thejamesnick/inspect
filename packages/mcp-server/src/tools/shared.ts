// Constants, result helpers and session resolution shared by all MCP tools.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Bridge } from "../bridge.js";
import type { SessionState, Store } from "../store.js";

export const SERVER_VERSION = "0.1.0";
export const PROTOCOL_VERSION = 1;
export const FORMAT = "inspect/1";

export const SERVER_INSTRUCTIONS =
  "Inspect captures browser errors and client-side exposure findings from the user's real browser. " +
  "Start with get_errors (ranked, deduplicated) and get_security_findings. Results are grouped; use get_error for full detail " +
  "(stack, request, breadcrumbs) before editing code. Evidence is redacted — secret values are never available. " +
  "Use wait_for_errors after a reload/fix instead of re-asking blindly. run_probes only works on user-allowlisted origins.";

export const NO_SESSIONS_MESSAGE =
  "No browser session connected. Enable the Inspect extension on the page, or use the replay injector for tests.";

export interface ServerDeps {
  store: Store;
  bridge: Bridge;
  /** Probe capability is off until Phase 4. */
  probes?: boolean;
  sourceMaps?: boolean;
  now?: () => string;
  version?: string;
}

export interface ToolResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export function okResult(text: string, data: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text }], structuredContent: data };
}

export function errResult(code: string, message: string, details?: Record<string, unknown>): ToolResult {
  const error: Record<string, unknown> = { code, message };
  if (details) Object.assign(error, details);
  return {
    isError: true,
    content: [{ type: "text", text: `${code}: ${message}` }],
    structuredContent: { format: FORMAT, error },
  };
}

export const looseOutput = z.object({}).passthrough();

interface Resolved {
  ok: true;
  st: SessionState;
}
interface NotResolved {
  ok: false;
  result: ToolResult;
}

export function resolveSession(store: Store, explicit?: string): Resolved | NotResolved {
  if (explicit !== undefined) {
    const st = store.getSession(explicit);
    if (!st) return { ok: false, result: errResult("NO_SUCH_SESSION", `No session with id "${explicit}". Use list_sessions to see available sessions.`) };
    return { ok: true, st };
  }
  const id = store.resolveSessionId();
  if (!id) return { ok: false, result: errResult("NO_SESSIONS", NO_SESSIONS_MESSAGE) };
  const st = store.getSession(id);
  if (!st) return { ok: false, result: errResult("NO_SESSIONS", NO_SESSIONS_MESSAGE) };
  return { ok: true, st };
}

/** What every tool registration needs from the server factory. */
export interface ToolContext {
  server: McpServer;
  deps: ServerDeps;
  store: Store;
  bridge: Bridge;
  now: () => string;
  version: string;
}

/** Turn an unexpected throw into a bounded INTERNAL_ERROR result. */
export const wrap =
  <A>(fn: (args: A) => ToolResult | Promise<ToolResult>) =>
  async (args: A, _extra?: unknown): Promise<ToolResult> => {
    try {
      return await fn(args);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return errResult("INTERNAL_ERROR", message.slice(0, 300));
    }
  };
