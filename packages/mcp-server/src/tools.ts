// MCP tools v0. See Docs/MCP-Contract.md.
// Tool names are registered bare (status, get_errors, ...); OpenCode exposes them as inspect_*.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  countFindings,
  FINDING_SEVERITY_ORDER,
  formatErrorsMarkdown,
  formatFindingsMarkdown,
  representativeEvent,
  SEV_ORDER,
  type Breadcrumb,
  type ErrorGroup,
  type ErrorGroupSummary,
  type FindingMode,
  type Frame,
  type SecurityFinding,
  type SecuritySummary,
  type Severity,
} from "@inspect/core";
import type { Bridge } from "./bridge.js";
import { isOriginAllowed, loadAllowlist, normalizeOrigin, type Allowlist } from "./allowlist.js";
import type { SessionState, Store } from "./store.js";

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

const NO_SESSIONS: Fail = { ok: false, code: "NO_SESSIONS", message: NO_SESSIONS_MESSAGE };

type Fail = { ok: false; code: string; message: string; details?: Record<string, unknown> };

export interface ServerDeps {
  store: Store;
  bridge: Bridge;
  /** Probe capability is off until Phase 4. */
  probes?: boolean;
  sourceMaps?: boolean;
  now?: () => string;
  version?: string;
}

interface ToolResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

function okResult(text: string, data: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text }], structuredContent: data };
}

function errResult(code: string, message: string, details?: Record<string, unknown>): ToolResult {
  const error: Record<string, unknown> = { code, message };
  if (details) Object.assign(error, details);
  return {
    isError: true,
    content: [{ type: "text", text: `${code}: ${message}` }],
    structuredContent: { format: FORMAT, error },
  };
}

const looseOutput = z.object({}).passthrough();

function timeOfDay(ts: string | undefined): string {
  if (!ts) return "??:??:??";
  const m = /T(\d{2}:\d{2}:\d{2})/.exec(ts);
  return m ? m[1]! : ts;
}

// ---------- shared result builders ----------

function groupSummary(g: ErrorGroup, rank: number, sessionId: string): ErrorGroupSummary {
  return {
    id: g.id,
    rank,
    sessionId: g.sessionId || sessionId,
    category: g.category,
    severity: g.noise ? "low" : g.severity,
    title: g.title,
    message: g.message,
    count: g.count,
    firstSeen: g.firstSeen,
    lastSeen: g.lastSeen,
    location: g.primaryLocation,
    request: g.request,
    trigger: g.trigger,
    hint: g.hint,
    relatedGroupIds: g.relatedGroupIds,
    noise: g.noise,
    noiseReason: g.noiseReason,
    sampleEventIds: g.sampleEventIds,
  };
}

interface ErrorsOptions {
  includeNoise?: boolean;
  limit?: number;
  minSeverity?: "low" | "medium" | "high" | "critical";
  since?: string;
}

function buildErrors(store: Store, st: SessionState, opts: ErrorsOptions, now: string): Record<string, unknown> {
  const sid = st.session.id;
  // With 2+ navigations the live list is the latest navigation's groups; groups from the
  // previous navigation that were NOT re-observed are reported through `delta.resolved`.
  const allRanked = store.visibleGroups(sid);
  const includeNoise = opts.includeNoise === true;
  const minOrder = SEV_ORDER[opts.minSeverity ?? "low"] ?? 3;
  let sinceMs: number | undefined;
  if (opts.since !== undefined) {
    const t = Date.parse(opts.since);
    if (Number.isFinite(t)) sinceMs = t;
  }
  // `base` keeps noise so the formatter can count hidden noise; `filtered` is what the caller sees.
  const base = allRanked
    .filter((g) => (SEV_ORDER[g.severity] ?? 2) <= minOrder)
    .filter((g) => (sinceMs === undefined ? true : Date.parse(g.lastSeen) >= sinceMs));
  const filtered = base.filter((g) => (includeNoise ? true : !g.noise));
  const limit = Math.max(1, Math.min(opts.limit ?? 20, 50));
  const shown = filtered.slice(0, limit);
  const groups = shown.map((g, i) => groupSummary(g, i + 1, sid));
  const hiddenNoiseCount = includeNoise ? 0 : base.filter((g) => g.noise).length;
  const delta = store.getDelta(sid);
  const findings = store.findingsList(sid).filter((f) => !f.ignored);
  const counts = countFindings(findings);
  const securitySummary: SecuritySummary | undefined =
    findings.length > 0
      ? { total: findings.length, critical: counts.critical, high: counts.high, medium: counts.medium, low: counts.low, info: counts.info, criticalOrHigh: counts.critical + counts.high, tool: "get_security_findings" }
      : undefined;

  const md = formatErrorsMarkdown({
    sessionId: sid,
    sessionUrl: st.session.url,
    groups: base,
    includeNoise,
    limit,
    generatedAt: now,
    delta,
    securityPointer: securitySummary ? { total: securitySummary.total, criticalOrHigh: securitySummary.criticalOrHigh } : undefined,
  });

  return {
    format: FORMAT,
    sessionId: sid,
    sessionUrl: st.session.url,
    generatedAt: now,
    totalGroups: filtered.length,
    shownGroups: groups.length,
    hiddenNoiseCount,
    groups,
    ...(securitySummary ? { security: securitySummary, securityPointer: securitySummary } : {}),
    ...(delta ? { delta } : {}),
    markdown: md,
  };
}

function buildFindings(store: Store, st: SessionState, opts: FindingsOptions, now: string, deps: ServerDeps, allowlist: Allowlist): Record<string, unknown> {
  const sid = st.session.id;
  const all = store.findingsList(sid).filter((f) => (opts.includeIgnored === true ? true : !f.ignored));
  const sevSet = opts.severity && opts.severity.length ? new Set(opts.severity) : undefined;
  const catSet = opts.category && opts.category.length ? new Set(opts.category) : undefined;
  const modeSet = opts.mode && opts.mode.length ? new Set(opts.mode) : undefined;
  const filtered = all.filter((f) => {
    if (sevSet && !sevSet.has(f.severity)) return false;
    if (catSet && !catSet.has(f.category)) return false;
    if (modeSet && !modeSet.has(f.mode)) return false;
    return true;
  });
  const CONF_ORDER: Record<string, number> = { certain: 0, likely: 1, possible: 2 };
  filtered.sort((a, b) => {
    const s = (FINDING_SEVERITY_ORDER.indexOf(a.severity) + 1) - (FINDING_SEVERITY_ORDER.indexOf(b.severity) + 1);
    if (s !== 0) return s;
    const c = (CONF_ORDER[a.confidence] ?? 3) - (CONF_ORDER[b.confidence] ?? 3);
    if (c !== 0) return c;
    const t = (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0);
    if (t !== 0) return t;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const counts = countFindings(filtered);
  const limit = Math.max(1, Math.min(opts.limit ?? 30, 100));
  const shown = filtered.slice(0, limit);
  const origin = originOf(st.session.url);
  const originAllowed = origin ? isOriginAllowed(origin, allowlist) : false;
  const probesImplemented = deps.probes === true;
  const md = formatFindingsMarkdown({
    sessionId: sid,
    sessionUrl: st.session.url,
    findings: filtered,
    generatedAt: now,
    allowlist: allowlist.entries,
    probesAvailable: originAllowed ? true : false,
    limit,
  });
  let mdOut = md;
  if (!probesImplemented) {
    mdOut += "\n\nActive probes are not available in this build (capabilities.probes = false); findings above are from passive observed rules.";
  }
  return {
    format: FORMAT,
    sessionId: sid,
    sessionUrl: st.session.url,
    generatedAt: now,
    counts,
    totalFindings: filtered.length,
    shownFindings: shown.length,
    findings: shown,
    allowlist: allowlist.entries,
    probesAvailable: probesImplemented && originAllowed,
    markdown: mdOut,
  };
}

interface FindingsOptions {
  severity?: Severity[];
  category?: string[];
  mode?: FindingMode[];
  includeIgnored?: boolean;
  limit?: number;
}

function originOf(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return null;
  }
}

interface Resolved {
  ok: true;
  st: SessionState;
}
interface NotResolved {
  ok: false;
  result: ToolResult;
}

function resolveSession(store: Store, explicit?: string): Resolved | NotResolved {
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

function groupLinesMarkdown(g: ErrorGroup, rank: number): string {
  const lines: string[] = [];
  const sev = g.noise ? "NOISE" : g.severity.toUpperCase();
  lines.push(`[${rank}] ${sev}  ${g.title}   ×${g.count}`);
  if (g.primaryLocation?.file) {
    const loc = g.primaryLocation;
    const pos = loc.line !== undefined ? `:${loc.line}${loc.column !== undefined ? `:${loc.column}` : ""}` : "";
    lines.push(loc.fn ? `    at ${loc.fn} (${loc.file}${pos})` : `    at ${loc.file}${pos}`);
  }
  return lines.join("\n");
}

function breadcrumbLine(b: Breadcrumb): string {
  const t = timeOfDay(b.ts);
  switch (b.type) {
    case "navigation":
      return `${t} navigation → ${b.url}`;
    case "click":
      return `${t} click${b.label ? ` "${b.label}"` : ""} (${b.selector})`;
    case "submit":
      return `${t} submit (${b.selector})`;
    case "request":
      return `${t} request ${b.method.toUpperCase()} ${b.url}${b.status !== undefined ? ` → ${b.status}` : ""}`;
    case "route":
      return `${t} route ${b.from ? `${b.from} → ` : ""}${b.to}`;
    default:
      return `${t} ${(b as { type?: string }).type ?? "?"}`;
  }
}

// ---------- server factory ----------

export function createInspectServer(deps: ServerDeps): McpServer {
  const { store, bridge } = deps;
  const now = deps.now ?? (() => new Date().toISOString());
  const version = deps.version ?? SERVER_VERSION;
  const probesCapability = deps.probes === true;

  const server = new McpServer(
    { name: "inspect", version },
    { instructions: SERVER_INSTRUCTIONS, capabilities: { tools: {} } },
  );

  const wrap =
    <A>(fn: (args: A) => ToolResult | Promise<ToolResult>) =>
    async (args: A, _extra?: unknown): Promise<ToolResult> => {
      try {
        return await fn(args);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return errResult("INTERNAL_ERROR", message.slice(0, 300));
      }
    };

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

  // ---- get_errors ----
  server.registerTool(
    "get_errors",
    {
      title: "Get ranked browser errors",
      description:
        "Returns deduplicated, ranked error groups for a captured page session as markdown + JSON. Noise (favicon, extension scripts, analytics) is hidden unless includeNoise is true. Start here.",
      inputSchema: z
        .object({
          sessionId: z.string().optional(),
          includeNoise: z.boolean().optional(),
          limit: z.number().int().optional(),
          minSeverity: z.enum(["low", "medium", "high", "critical"]).optional(),
          since: z.string().optional(),
        })
        .strict(),
      outputSchema: looseOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    wrap(async (args) => {
      if (args.since !== undefined && !Number.isFinite(Date.parse(args.since))) {
        return errResult("INVALID_ARGUMENT", `since must be an ISO timestamp; got "${args.since}"`);
      }
      const r = resolveSession(store, args.sessionId);
      if (!r.ok) return r.result;
      const data = buildErrors(store, r.st, args, now());
      const { markdown, ...rest } = data as { markdown: string } & Record<string, unknown>;
      return okResult(markdown, rest);
    }),
  );

  // ---- get_error ----
  server.registerTool(
    "get_error",
    {
      title: "Get full detail for one error group",
      description: "Returns the full representative message, stack frames, request info (redacted), sample occurrences, preceding breadcrumbs and related groups for one error group id from get_errors.",
      inputSchema: z.object({ errorId: z.string().min(1), sessionId: z.string().optional() }).strict(),
      outputSchema: looseOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    wrap(async (args) => {
      let st: SessionState | undefined;
      if (args.sessionId !== undefined) {
        st = store.getSession(args.sessionId);
        if (!st) return errResult("NO_SUCH_SESSION", `No session with id "${args.sessionId}". Use list_sessions to see available sessions.`);
        if (!st.groups.has(args.errorId)) {
          return errResult("NO_SUCH_ERROR", `No error group "${args.errorId}" in session "${args.sessionId}". Call get_errors for current group ids.`);
        }
      } else {
        const activeId = store.resolveSessionId();
        if (!activeId) return errResult("NO_SESSIONS", NO_SESSIONS_MESSAGE);
        st = store.getSession(activeId);
        if (st && !st.groups.has(args.errorId)) {
          for (const other of store.sessions.values()) {
            if (other.groups.has(args.errorId)) {
              st = other;
              break;
            }
          }
        }
        if (!st || !st.groups.has(args.errorId)) {
          return errResult("NO_SUCH_ERROR", `No error group "${args.errorId}". Call get_errors for current group ids.`);
        }
      }
      const sid = st.session.id;
      const ranked = store.rankedGroups(sid);
      const rankIndex = ranked.findIndex((g) => g.id === args.errorId);
      const group = st.groups.get(args.errorId)!;
      const rank = rankIndex + 1;
      const summary = groupSummary(group, rank, sid);
      const rep = representativeEvent(group);
      const frames: Frame[] = rep?.frames ? rep.frames.slice(0, 5) : [];
      const occurrencesAll = group.occurrenceEventIds.map((id) => st!.eventsById.get(id)).filter((e): e is NonNullable<typeof e> => !!e);
      const occurrenceSamples = occurrencesAll.slice(0, 5).map((e) => ({ eventId: e.id, ts: e.ts, navId: e.navId, pageUrl: e.pageUrl }));
      const first = occurrencesAll[0];
      let breadcrumbs: Breadcrumb[] = [];
      if (st.breadcrumbById.size > 0) {
        if (first) {
          const firstMs = Date.parse(first.ts) || 0;
          breadcrumbs = st.breadcrumbs
            .filter((b) => b.navId === first.navId && (Date.parse(b.ts) || 0) <= firstMs)
            .slice(-10);
        }
        if (breadcrumbs.length === 0) {
          breadcrumbs = st.breadcrumbs.filter((b) => b.navId === (rep?.navId ?? 1)).slice(-10);
        }
      }
      const related = group.relatedGroupIds
        .map((id) => st!.groups.get(id))
        .filter((g): g is ErrorGroup => !!g)
        .map((g) => ({ id: g.id, severity: g.noise ? ("low" as const) : g.severity, title: g.title }));

      const data = {
        format: FORMAT,
        sessionId: sid,
        sessionUrl: st.session.url,
        generatedAt: now(),
        group: summary,
        frames,
        occurrenceSamples,
        occurrences: { count: group.count, firstSeen: group.firstSeen, lastSeen: group.lastSeen, navIds: group.navIds },
        breadcrumbs,
        related,
      };

      // Markdown detail block
      const lines: string[] = [`## Error ${args.errorId} — ${st.session.url}`, ""];
      lines.push(groupLinesMarkdown(group, Number.isFinite(rank) ? rank : 1));
      if (group.trigger) {
        lines.push(
          group.trigger.type === "click"
            ? `    trigger: click${group.trigger.label ? ` "${group.trigger.label}"` : ""} (${group.trigger.selector})`
            : group.trigger.type === "submit"
              ? `    trigger: submit (${group.trigger.selector})`
              : "",
        );
      }
      lines.push(`    message: ${group.message}`);
      if (frames.length) {
        lines.push("    frames:");
        for (const f of frames) {
          const pos = f.line !== undefined ? `:${f.line}${f.column !== undefined ? `:${f.column}` : ""}` : "";
          lines.push(f.fn ? `      at ${f.fn} (${f.file ?? "?"}${pos})` : `      at ${f.file ?? "?"}${pos}`);
        }
      } else if (summary.location?.file) {
        lines.push("    frames: (no stack frames captured — see location above)");
      }
      const r = group.request;
      if (r) {
        const outcome = r.status !== undefined ? String(r.status) : (r.failure ?? "failed");
        lines.push(`    request: ${r.method.toUpperCase()} ${r.url} → ${outcome}${r.durationMs !== undefined ? ` · ${Math.round(r.durationMs)} ms` : ""}${r.contentType ? ` · ${r.contentType.split(";")[0]}` : ""}`);
        if (r.requestBodyPreview) lines.push(`    body (redacted): ${r.requestBodyPreview.slice(0, 400)}`);
        if (r.responseBodyPreview) lines.push(`    response (redacted): ${r.responseBodyPreview.slice(0, 400)}`);
      }
      if (group.hint) lines.push(`    hint (heuristic): ${group.hint}`);
      if (related.length) {
        lines.push(`    related: ${related.map((x) => `${x.id} (${x.severity.toUpperCase()} ${x.title})`).join("; ")}`);
      }
      lines.push(`    occurrences: ×${group.count} · first ${group.firstSeen} · last ${group.lastSeen} · nav ${group.navIds.join(",") || group.lastNavId}`);
      for (const o of occurrenceSamples) {
        lines.push(`      - ${o.ts} (nav ${o.navId}) ${o.pageUrl}`);
      }
      if (breadcrumbs.length) {
        lines.push("    breadcrumbs before first occurrence:");
        for (const b of breadcrumbs) lines.push(`      - ${breadcrumbLine(b)}`);
      }

      return okResult(lines.join("\n"), data as unknown as Record<string, unknown>);
    }),
  );

  // ---- wait_for_errors ----
  server.registerTool(
    "wait_for_errors",
    {
      title: "Wait for new browser errors",
      description:
        "Blocks until new errors/groups arrive for the session (e.g. after asking the user to reload or retry), or until timeout, or until the session is cleared. Returns the same ranked report as get_errors. Loop only a few times, then ask the user to reproduce.",
      inputSchema: z
        .object({
          sessionId: z.string().optional(),
          afterSeq: z.number().int().optional(),
          timeoutMs: z.number().optional(),
          until: z.enum(["change", "new-error", "group-count-change"]).optional(),
        })
        .strict(),
      outputSchema: looseOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    wrap(async (args) => {
      if (args.timeoutMs !== undefined && (!Number.isFinite(args.timeoutMs) || args.timeoutMs < 0 || args.timeoutMs > 60000)) {
        return errResult("TIMEOUT_INVALID", `timeoutMs must be between 0 and 60000; got ${args.timeoutMs}`);
      }
      if (args.afterSeq !== undefined && args.afterSeq < 0) {
        return errResult("INVALID_ARGUMENT", "afterSeq must be >= 0");
      }
      const r = resolveSession(store, args.sessionId);
      if (!r.ok) return r.result;
      const sid = r.st.session.id;
      const timeoutMs = args.timeoutMs ?? 15000;
      const latestBefore = store.lastSeq(sid);
      const res = await store.waitFor({
        sessionId: sid,
        afterSeq: args.afterSeq ?? 0,
        timeoutMs,
        until: args.until ?? "change",
      });
      // Re-resolve: session could theoretically be evicted while waiting.
      const st = store.getSession(sid);
      if (!st) return errResult("NO_SUCH_SESSION", `Session "${sid}" is no longer available.`);
      const report = buildErrors(store, st, { limit: 20 }, now());
      const { markdown, ...reportRest } = report as { markdown: string } & Record<string, unknown>;
      const data = {
        format: FORMAT,
        sessionId: sid,
        changed: res.changed,
        reason: res.reason,
        latestSeq: res.latestSeq,
        previousLatestSeq: latestBefore,
        report: reportRest,
      };
      const head = res.changed
        ? `Wait: ${res.reason} · latestSeq ${res.latestSeq}\n\n`
        : `Wait: timeout after ${timeoutMs} ms (no qualifying change) · latestSeq ${res.latestSeq}\n\n`;
      return okResult(head + markdown, data as unknown as Record<string, unknown>);
    }),
  );

  // ---- clear_errors ----
  server.registerTool(
    "clear_errors",
    {
      title: "Clear captured errors/findings (round reset)",
      description:
        "Clears captured error events/groups and/or findings for a session to start a fresh debug round. This is a reset only — it is NOT proof a fix worked. To verify a fix, reload and compare with wait_for_errors/get_errors (resolved = not re-observed).",
      inputSchema: z
        .object({
          sessionId: z.string().optional(),
          scope: z.enum(["errors", "findings", "all"]).optional(),
        })
        .strict(),
      outputSchema: looseOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    wrap(async (args) => {
      const r = resolveSession(store, args.sessionId);
      if (!r.ok) return r.result;
      const scope = args.scope ?? "all";
      const res = store.clear(r.st.session.id, scope);
      const data = { format: FORMAT, sessionId: r.st.session.id, scope, cleared: res };
      const text = `Cleared ${res.errors} error event(s) and ${res.findings} finding(s) for ${r.st.session.id} (scope: ${scope}). Session kept; session data is unchanged in the browser. This is a round reset, not fix verification.`;
      return okResult(text, data as unknown as Record<string, unknown>);
    }),
  );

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

  // ---- run_probes: only registered when capability is enabled (Phase 4) ----

  return server;
}

export { normalizeOrigin };
