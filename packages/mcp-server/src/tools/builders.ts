// Builds the structured + markdown payloads returned by the read tools.

import {
  countFindings,
  FINDING_SEVERITY_ORDER,
  formatErrorsMarkdown,
  formatFindingsMarkdown,
  SEV_ORDER,
  type Breadcrumb,
  type ErrorGroup,
  type ErrorGroupSummary,
  type FindingMode,
  type SecuritySummary,
  type Severity,
} from "@inspect/core";
import { isOriginAllowed, type Allowlist } from "../allowlist.js";
import type { SessionState, Store } from "../store.js";
import { FORMAT, type ServerDeps } from "./shared.js";

function timeOfDay(ts: string | undefined): string {
  if (!ts) return "??:??:??";
  const m = /T(\d{2}:\d{2}:\d{2})/.exec(ts);
  return m ? m[1]! : ts;
}

export function groupSummary(g: ErrorGroup, rank: number, sessionId: string): ErrorGroupSummary {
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

export interface ErrorsOptions {
  includeNoise?: boolean;
  limit?: number;
  minSeverity?: "low" | "medium" | "high" | "critical";
  since?: string;
}

export function buildErrors(store: Store, st: SessionState, opts: ErrorsOptions, now: string): Record<string, unknown> {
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

export function buildFindings(store: Store, st: SessionState, opts: FindingsOptions, now: string, deps: ServerDeps, allowlist: Allowlist): Record<string, unknown> {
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

export interface FindingsOptions {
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

export function groupLinesMarkdown(g: ErrorGroup, rank: number): string {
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

export function breadcrumbLine(b: Breadcrumb): string {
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
