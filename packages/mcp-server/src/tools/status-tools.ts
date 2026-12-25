// MCP tools: status, list_sessions. See Docs/MCP-Contract.md.

import { z } from "zod";
import { loadAllowlist } from "../allowlist.js";
import { FORMAT, looseOutput, okResult, PROTOCOL_VERSION, wrap, type ToolContext } from "./shared.js";

export function registerStatusTools(ctx: ToolContext): void {
  const { server, deps, store, bridge, version } = ctx;
  const probesCapability = deps.probes === true;

  // ---- status ----
  server.registerTool(
    "status",
    {
      title: "Inspect status",
      description: "Returns server, bridge, extension connection, store counts and allowlist state. Start here if a tool fails or sessions look empty.",
      inputSchema: z.object({}).strict(),
      outputSchema: looseOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    wrap(async () => {
      const allowlist = loadAllowlist();
      let errors = 0;
      let groups = 0;
      let findings = 0;
      for (const st of store.sessions.values()) {
        errors += st.events.length;
        groups += [...st.groups.values()].filter((g) => !g.noise).length;
        findings += st.findings.size;
      }
      const activeSessionId = store.resolveSessionId() ?? null;
      const pairingRequired = !bridge.everAuthenticated;
      const bridgeState = {
        state: bridge.state,
        port: bridge.port,
        extensionConnected: bridge.extensionConnected,
        extensionVersion: bridge.extensionInfo?.version ?? null,
        browser: bridge.extensionInfo?.browser ?? null,
        pairingRequired,
      };
      const data = {
        format: FORMAT,
        serverVersion: version,
        protocol: PROTOCOL_VERSION,
        bridge: bridgeState,
        store: { sessions: store.sessions.size, activeSessionId, errors, groups, findings },
        allowlist: allowlist.entries,
        capabilities: { probes: probesCapability, sourceMaps: deps.sourceMaps === true },
      };
      let pairingNote = "";
      if (pairingRequired && bridge.state !== "listening") {
        pairingNote = `\nBridge is ${bridge.state}. Only one Inspect MCP server can own port ${bridge.port}; replay injection needs a listening bridge.`;
      } else if (pairingRequired) {
        pairingNote = "\nPairing required: paste the token from ~/.inspect/bridge.json into the Inspect extension Options (pairing token).";
      }
      const text =
        `Inspect ${version} · protocol ${PROTOCOL_VERSION}\n` +
        `Bridge: ${bridge.state} on 127.0.0.1:${bridge.port} · extension ${bridge.extensionConnected ? "connected" : "not connected"}` +
        `${bridge.extensionInfo?.version ? ` (v${bridge.extensionInfo.version})` : ""}\n` +
        `Store: ${store.sessions.size} session(s) · active ${activeSessionId ?? "none"} · ${errors} errors · ${groups} groups · ${findings} findings\n` +
        `Allowlist: ${allowlist.entries.join(", ")}\n` +
        `Capabilities: probes ${probesCapability ? "on" : "off"} · source maps ${deps.sourceMaps ? "on" : "off"}` +
        pairingNote;
      return okResult(text, data as unknown as Record<string, unknown>);
    }),
  );

  // ---- list_sessions ----
  server.registerTool(
    "list_sessions",
    {
      title: "List captured browser sessions",
      description: "Lists captured page sessions with counts. By default only active sessions (capture enabled or updated within the last 10 minutes) are shown; pass includeIdle to see all.",
      inputSchema: z.object({ includeIdle: z.boolean().optional() }).strict(),
      outputSchema: looseOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    wrap(async (args) => {
      const includeIdle = args.includeIdle === true;
      const cutoff = Date.now() - 10 * 60 * 1000;
      const sessions = [...store.sessions.values()]
        .filter((st) => includeIdle || st.session.captureEnabled || st.updatedMs >= cutoff)
        .sort((a, b) => b.updatedMs - a.updatedMs)
        .map((st) => {
          const findings = [...st.findings.values()].filter((f) => !f.ignored);
          const counts = {
            groups: [...st.groups.values()].filter((g) => !g.noise).length,
            errors: st.events.length,
            findings: findings.length,
            highOrCriticalFindings: findings.filter((f) => f.severity === "critical" || f.severity === "high").length,
          };
          return { ...st.session, counts };
        });
      const lines = [`${sessions.length} session(s)`];
      for (const s of sessions) {
        lines.push(
          `- ${s.id}${s.id === store.resolveSessionId() ? " (active)" : ""} · ${s.url} · ${s.counts.groups} groups / ${s.counts.errors} errors / ${s.counts.findings} findings${s.title ? ` · ${s.title}` : ""}`,
        );
      }
      if (sessions.length === 0) lines.push("No sessions captured yet.");
      return okResult(lines.join("\n"), { format: FORMAT, sessions } as unknown as Record<string, unknown>);
    }),
  );
}
