// MCP tools: get_security_findings, get_breadcrumbs. See Docs/MCP-Contract.md.

import { z } from "zod";
import { loadAllowlist } from "../allowlist.js";
import { breadcrumbLine, buildFindings } from "./builders.js";
import { errResult, FORMAT, looseOutput, okResult, resolveSession, wrap, type ToolContext } from "./shared.js";

export function registerEvidenceTools(ctx: ToolContext): void {
  const { server, deps, store, now } = ctx;

  // ---- get_security_findings ----
  server.registerTool(
    "get_security_findings",
    {
      title: "Get client-side exposure findings",
      description:
        "Returns masked, ranked client-side exposure findings (leaked secrets in delivered code, sensitive API response fields, unsafe headers/CORS, insecure cookies, mixed content, verbose errors). Every finding carries severity, confidence, mode (observed|probed) and masked evidence — raw secret values are never available.",
      inputSchema: z
        .object({
          sessionId: z.string().optional(),
          severity: z.array(z.enum(["critical", "high", "medium", "low", "info"])).optional(),
          category: z.array(z.string()).optional(),
          mode: z.array(z.enum(["observed", "probed"])).optional(),
          includeIgnored: z.boolean().optional(),
          limit: z.number().int().optional(),
        })
        .strict(),
      outputSchema: looseOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    wrap(async (args) => {
      const r = resolveSession(store, args.sessionId);
      if (!r.ok) return r.result;
      const allowlist = loadAllowlist();
      const data = buildFindings(store, r.st, args, now(), deps, allowlist);
      const { markdown, ...rest } = data as { markdown: string } & Record<string, unknown>;
      return okResult(markdown, rest);
    }),
  );

  // ---- get_breadcrumbs ----
  server.registerTool(
    "get_breadcrumbs",
    {
      title: "Get user-action breadcrumbs",
      description: "Returns the breadcrumb ring (navigations, clicks, submits, route changes, request starts) for a session, optionally filtered by navId or around an ISO timestamp.",
      inputSchema: z
        .object({
          sessionId: z.string().optional(),
          navId: z.number().int().optional(),
          around: z.string().optional(),
          windowMs: z.number().optional(),
          limit: z.number().int().optional(),
        })
        .strict(),
      outputSchema: looseOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    wrap(async (args) => {
      if (args.around !== undefined && !Number.isFinite(Date.parse(args.around))) {
        return errResult("INVALID_ARGUMENT", `around must be an ISO timestamp; got "${args.around}"`);
      }
      if (args.windowMs !== undefined && (!Number.isFinite(args.windowMs) || args.windowMs < 0 || args.windowMs > 60000)) {
        return errResult("INVALID_ARGUMENT", "windowMs must be between 0 and 60000");
      }
      const r = resolveSession(store, args.sessionId);
      if (!r.ok) return r.result;
      const st = r.st;
      const limit = Math.max(1, Math.min(args.limit ?? 50, 200));
      const windowMs = args.windowMs ?? 15000;
      const aroundMs = args.around !== undefined ? Date.parse(args.around) : undefined;
      let list = [...st.breadcrumbs];
      if (args.navId !== undefined) list = list.filter((b) => b.navId === args.navId);
      if (aroundMs !== undefined) {
        list = list.filter((b) => Math.abs((Date.parse(b.ts) || 0) - aroundMs) <= windowMs);
      }
      list.sort((a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0));
      const totalInRing = list.length;
      if (list.length > limit) list = list.slice(-limit);
      const lines = [`## Breadcrumbs — ${st.session.url}`, `${list.length} shown of ${totalInRing} in ring · session ${st.session.id}`];
      for (const b of list) lines.push(`- [nav ${b.navId}] ${breadcrumbLine(b)}`);
      if (list.length === 0) lines.push("No breadcrumbs captured for this filter.");
      const data = { format: FORMAT, sessionId: st.session.id, sessionUrl: st.session.url, total: totalInRing, breadcrumbs: list };
      return okResult(lines.join("\n"), data as unknown as Record<string, unknown>);
    }),
  );
}
