// Local in-memory mirror of what the extension has captured for each tab session.
// Used for the badge, panel summary and the "Copy report" fallback when the MCP server is
// not running. Pure (no chrome APIs) so it can be unit-tested in Node.
// The daemon store remains the source of truth for MCP tools; this mirror runs the same
// @inspect/core grouping/ranking/report code over the same redacted events.

import {
  correlateGroups,
  countFindings,
  FINDING_SEVERITY_ORDER,
  formatCopyReport,
  formatErrorsMarkdown,
  formatFindingsMarkdown,
  ingestEventIntoGroups,
  rankGroups,
  SEV_ORDER,
  type Breadcrumb,
  type Confidence,
  type ErrorEvent,
  type ErrorGroup,
  type FindingWhere,
  type ReportDelta,
  type SecurityFinding,
  type Session,
  type Severity,
} from "@inspect/core";
import { errorSteps } from "./error-steps.js";
import { boundedString, redactFrames, safeUrl, sanitizeBreadcrumb, sanitizeRequest, scrubFreeText } from "./mirror-sanitize.js";
import type { WireEvent } from "./protocol.js";

const LIMITS = { events: 500, breadcrumbs: 200, findings: 200, occurrences: 300 };
const SEVERITIES: Severity[] = ["critical", "high", "medium", "low", "info"];
const CONFIDENCES: Confidence[] = ["certain", "likely", "possible"];
const FINDING_LOCATIONS: FindingWhere["location"][] = [
  "document",
  "script",
  "sourcemap",
  "header",
  "cookie",
  "storage",
  "response-body",
  "request-url",
  "inline-script",
  "other",
];

export interface MirrorSession {
  session: Session;
  events: ErrorEvent[];
  eventsById: Map<string, ErrorEvent>;
  breadcrumbs: Breadcrumb[];
  breadcrumbById: Map<string, Breadcrumb>;
  groups: Map<string, ErrorGroup>;
  navGroupIds: Map<number, Set<string>>;
  findings: Map<string, SecurityFinding>;
  /** page loadId → session-level navId (monotonic across full page loads). */
  loadToNav: Map<string, number>;
  nextSeq: number;
  clearedAt?: string;
  updatedMs: number;
}

export interface PageLoadInfo {
  url: string;
  title?: string;
  userAgent?: string;
  ts: string;
}

export interface MirrorSummary {
  groups: number;
  events: number;
  topGroup: { severity: string; title: string; count: number } | null;
  findings: number;
  criticalFindings: number;
  highOrCritical: number;
  badgeCount: number;
  hasCritical: boolean;
  counts: Record<Severity, number>;
}

const CONFIDENCE_ORDER: Record<string, number> = { certain: 0, likely: 1, possible: 2 };

export class Mirror {
  readonly sessions = new Map<string, MirrorSession>();

  ensureSession(sessionId: string, init: Partial<Session> = {}): MirrorSession {
    let st = this.sessions.get(sessionId);
    if (!st) {
      const now = init.startedAt ?? new Date().toISOString();
      const session: Session = {
        id: sessionId,
        title: init.title ?? "",
        url: init.url ?? "",
        startedAt: now,
        updatedAt: init.updatedAt ?? now,
        navCount: init.navCount ?? 0,
        userAgent: init.userAgent ?? "",
        captureEnabled: init.captureEnabled ?? true,
        extensionVersion: init.extensionVersion,
        bridgeConnected: true,
      };
      st = {
        session,
        events: [],
        eventsById: new Map(),
        breadcrumbs: [],
        breadcrumbById: new Map(),
        groups: new Map(),
        navGroupIds: new Map(),
        findings: new Map(),
        loadToNav: new Map(),
        nextSeq: 0,
        updatedMs: Date.now(),
      };
      this.sessions.set(sessionId, st);
    }
    return st;
  }

  /** Register a full page load as a new navigation (idempotent per loadId). */
  applyPageLoad(sessionId: string, loadId: string, info: PageLoadInfo): { navId: number; session: Session; navBreadcrumb: Breadcrumb } {
    const pageUrl = safeUrl(info.url, 1000);
    const st = this.ensureSession(sessionId, { url: pageUrl, title: scrubFreeText(info.title, 120), userAgent: info.userAgent ?? "" });
    const existing = st.loadToNav.get(loadId);
    if (existing !== undefined) {
      st.session.url = pageUrl;
      if (info.title) st.session.title = scrubFreeText(info.title, 120);
      if (info.userAgent) st.session.userAgent = info.userAgent.slice(0, 200);
      st.session.updatedAt = info.ts;
      st.updatedMs = Date.now();
      const bc = st.breadcrumbById.get(`${loadId}:nav`) ?? { id: `${loadId}:nav`, ts: info.ts, type: "navigation" as const, url: pageUrl, navId: existing };
      return { navId: existing, session: st.session, navBreadcrumb: bc };
    }
    let maxNav = 0;
    for (const n of st.loadToNav.values()) if (n > maxNav) maxNav = n;
    for (const n of st.navGroupIds.keys()) if (n > maxNav) maxNav = n;
    const navId = Math.max(st.session.navCount, maxNav) + 1;
    st.loadToNav.set(loadId, navId);
    st.session.navCount = navId;
    st.session.url = pageUrl;
    if (info.title) st.session.title = scrubFreeText(info.title, 120);
    if (info.userAgent) st.session.userAgent = info.userAgent.slice(0, 200);
    st.session.updatedAt = info.ts;
    st.updatedMs = Date.now();
    const navBreadcrumb: Breadcrumb = { id: `${loadId}:nav`, ts: info.ts, type: "navigation", url: pageUrl, navId };
    this.addBreadcrumb(st, navBreadcrumb);
    return { navId, session: st.session, navBreadcrumb };
  }

  private addBreadcrumb(st: MirrorSession, bc: Breadcrumb): void {
    if (st.breadcrumbById.has(bc.id)) return;
    st.breadcrumbs.push(bc);
    st.breadcrumbById.set(bc.id, bc);
    if (st.breadcrumbs.length > LIMITS.breadcrumbs) {
      const dropped = st.breadcrumbs.shift();
      if (dropped) st.breadcrumbById.delete(dropped.id);
    }
  }

  applyBreadcrumb(sessionId: string, loadId: string, bc: Breadcrumb): Breadcrumb | null {
    const st = this.ensureSession(sessionId);
    const navId = st.loadToNav.get(loadId) ?? 1;
    const clean = sanitizeBreadcrumb(bc, navId);
    if (!clean) return null;
    this.addBreadcrumb(st, clean);
    return clean;
  }

  applyEvent(sessionId: string, loadId: string, raw: WireEvent): ErrorEvent {
    const st = this.ensureSession(sessionId);
    const navId = st.loadToNav.get(loadId) ?? 1;
    const seq = ++st.nextSeq;
    const ts = /^\d{4}-\d{2}-\d{2}T/.test(String(raw.ts)) ? raw.ts : new Date().toISOString();
    const event: ErrorEvent = {
      id: `${sessionId}#e${seq}`,
      sessionId,
      seq,
      ts,
      navId,
      category: raw.category,
      level: raw.level === "warning" || raw.level === "info" ? raw.level : "error",
      message: scrubFreeText(String(raw.message ?? ""), 2000) || "(empty message)",
      frames: redactFrames(raw.frames),
      source: raw.source?.url
        ? {
            url: safeUrl(raw.source.url),
            line: typeof raw.source.line === "number" && Number.isFinite(raw.source.line) ? Math.trunc(raw.source.line) : undefined,
            column: typeof raw.source.column === "number" && Number.isFinite(raw.source.column) ? Math.trunc(raw.source.column) : undefined,
          }
        : undefined,
      request: raw.request ? sanitizeRequest(raw.request) : undefined,
      pageUrl: safeUrl(raw.pageUrl || st.session.url),
      breadcrumbIds: Array.isArray(raw.breadcrumbIds) ? raw.breadcrumbIds.filter((x): x is string => typeof x === "string").slice(0, 20) : [],
    };
    if (event.breadcrumbIds.length === 0) {
      const evMs = Date.parse(event.ts) || Date.now();
      event.breadcrumbIds = st.breadcrumbs
        .filter((b) => b.navId === event.navId && evMs - (Date.parse(b.ts) || 0) >= 0 && evMs - (Date.parse(b.ts) || 0) <= 15000)
        .slice(-10)
        .map((b) => b.id);
    }
    st.events.push(event);
    st.eventsById.set(event.id, event);
    if (st.events.length > LIMITS.events) {
      const dropped = st.events.shift();
      if (dropped) st.eventsById.delete(dropped.id);
    }
    if (event.navId > st.session.navCount) st.session.navCount = event.navId;
    const group = ingestEventIntoGroups(st.groups, event);
    if (group.occurrenceEventIds.length > LIMITS.occurrences) group.occurrenceEventIds = group.occurrenceEventIds.slice(-LIMITS.occurrences);
    let navSet = st.navGroupIds.get(event.navId);
    if (!navSet) {
      navSet = new Set();
      st.navGroupIds.set(event.navId, navSet);
    }
    navSet.add(group.id);
    correlateGroups([...st.groups.values()], st.eventsById, st.breadcrumbById);
    // Two-way display link, same as the daemon store (Docs/Error-Report-Format.md).
    for (const g of st.groups.values()) {
      for (const rid of g.relatedGroupIds) {
        const target = st.groups.get(rid);
        if (target && !target.relatedGroupIds.includes(g.id)) target.relatedGroupIds.push(g.id);
      }
    }
    st.session.updatedAt = ts;
    st.updatedMs = Date.now();
    return event;
  }

  applyFinding(sessionId: string, raw: SecurityFinding): SecurityFinding {
    const st = this.ensureSession(sessionId);
    const id = boundedString(raw?.id, 200) || `${sessionId}#f${st.findings.size + 1}`;
    const existing = st.findings.get(id);
    if (existing) {
      existing.count = (existing.count ?? 1) + 1;
      existing.ts = typeof raw.ts === "string" && /^\d{4}-\d{2}-\d{2}T/.test(raw.ts) ? raw.ts : existing.ts;
      return existing;
    }
    const severity = SEVERITIES.includes(raw?.severity) ? raw.severity : "info";
    const confidence = CONFIDENCES.includes(raw?.confidence) ? raw.confidence : "possible";
    const whereRaw = raw?.where && typeof raw.where === "object" ? raw.where : ({} as Partial<FindingWhere>);
    const where: FindingWhere = {
      url: safeUrl(whereRaw.url ?? st.session.url),
      origin: boundedString(whereRaw.origin, 300),
      location: FINDING_LOCATIONS.includes(whereRaw.location as FindingWhere["location"]) ? (whereRaw.location as FindingWhere["location"]) : "other",
      ...(typeof whereRaw.line === "number" && Number.isFinite(whereRaw.line) ? { line: Math.trunc(whereRaw.line) } : {}),
      ...(typeof whereRaw.column === "number" && Number.isFinite(whereRaw.column) ? { column: Math.trunc(whereRaw.column) } : {}),
      ...(whereRaw.field ? { field: boundedString(whereRaw.field, 120) } : {}),
      ...(whereRaw.requestMethod ? { requestMethod: boundedString(whereRaw.requestMethod, 10).toUpperCase() } : {}),
    };
    const f: SecurityFinding = {
      id,
      sessionId,
      ruleId: boundedString(raw?.ruleId, 100) || "unknown",
      title: scrubFreeText(raw?.title, 160),
      category: raw?.category ?? "misconfiguration",
      severity,
      confidence,
      mode: raw?.mode === "probed" ? "probed" : "observed",
      where,
      maskedEvidence: boundedString(raw?.maskedEvidence, 300),
      evidenceHash: boundedString(raw?.evidenceHash, 64),
      ...(typeof raw?.valueLength === "number" && Number.isFinite(raw.valueLength) ? { valueLength: Math.trunc(raw.valueLength) } : {}),
      description: scrubFreeText(raw?.description, 500),
      remediation: scrubFreeText(raw?.remediation, 400),
      affectsOrigin: boundedString(raw?.affectsOrigin ?? whereRaw.origin, 300),
      ...(Array.isArray(raw?.relatedErrorGroupIds) ? { relatedErrorGroupIds: raw.relatedErrorGroupIds.filter((x): x is string => typeof x === "string").slice(0, 20) } : {}),
      ...(raw?.ignored === true ? { ignored: true } : {}),
      ts: typeof raw?.ts === "string" && /^\d{4}-\d{2}-\d{2}T/.test(raw.ts) ? raw.ts : new Date().toISOString(),
    };
    st.findings.set(f.id, f);
    while (st.findings.size > LIMITS.findings) {
      const first = st.findings.keys().next().value as string | undefined;
      if (first === undefined) break;
      st.findings.delete(first);
    }
    st.updatedMs = Date.now();
    return f;
  }

  clear(sessionId: string, scope: "all" | "errors" | "findings" = "all"): void {
    const st = this.sessions.get(sessionId);
    if (!st) return;
    if (scope === "all" || scope === "errors") {
      st.events = [];
      st.eventsById.clear();
      st.groups.clear();
      st.navGroupIds.clear();
      st.clearedAt = new Date().toISOString();
    }
    if (scope === "all" || scope === "findings") st.findings.clear();
    st.updatedMs = Date.now();
  }

  /** Live groups: latest navigation's groups once 2+ navigations are observed (same rule as the daemon store). */
  visibleGroups(sessionId: string): ErrorGroup[] {
    const st = this.sessions.get(sessionId);
    if (!st) return [];
    const navs = [...st.navGroupIds.keys()].sort((a, b) => a - b);
    if (navs.length < 2) return rankGroups([...st.groups.values()]);
    const latest = navs[navs.length - 1]!;
    const ids = st.navGroupIds.get(latest) ?? new Set<string>();
    const groups: ErrorGroup[] = [];
    for (const id of ids) {
      const g = st.groups.get(id);
      if (g) groups.push(g);
    }
    return rankGroups(groups);
  }

  delta(sessionId: string): ReportDelta | undefined {
    const st = this.sessions.get(sessionId);
    if (!st) return undefined;
    const navs = [...st.navGroupIds.keys()].sort((a, b) => a - b);
    if (navs.length < 2) return undefined;
    const currentNav = navs[navs.length - 1]!;
    const prevNav = navs[navs.length - 2]!;
    const prevIds = st.navGroupIds.get(prevNav) ?? new Set<string>();
    const currIds = st.navGroupIds.get(currentNav) ?? new Set<string>();
    const baselineNonNoise = [...prevIds].map((id) => st.groups.get(id)).filter((g): g is ErrorGroup => !!g && !g.noise);
    const resolved = baselineNonNoise.filter((g) => !currIds.has(g.id)).map((g) => ({ id: g.id, title: g.title, severity: g.severity }));
    const remaining = [...currIds].map((id) => st.groups.get(id)).filter((g): g is ErrorGroup => !!g && !g.noise).length;
    const newGroupIds = [...currIds].filter((id) => !prevIds.has(id) && st.groups.get(id) && !st.groups.get(id)!.noise);
    return { sinceNav: currentNav, resolved, remaining, newGroupIds };
  }

  rankedFindings(sessionId: string): SecurityFinding[] {
    const st = this.sessions.get(sessionId);
    if (!st) return [];
    return [...st.findings.values()].sort((a, b) => {
      const sa = FINDING_SEVERITY_ORDER.indexOf(a.severity);
      const sb = FINDING_SEVERITY_ORDER.indexOf(b.severity);
      if (sa !== sb) return sa - sb;
      const ca = CONFIDENCE_ORDER[a.confidence] ?? 9;
      const cb = CONFIDENCE_ORDER[b.confidence] ?? 9;
      if (ca !== cb) return ca - cb;
      const na = a.count ?? 1;
      const nb = b.count ?? 1;
      if (na !== nb) return nb - na;
      if (a.ts !== b.ts) return a.ts < b.ts ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  }

  summary(sessionId: string): MirrorSummary {
    const groups = this.visibleGroups(sessionId).filter((g) => !g.noise);
    const findings = this.rankedFindings(sessionId);
    const counts = countFindings(findings);
    const highOrCritical = counts.critical + counts.high;
    const top = groups[0];
    return {
      groups: groups.length,
      events: groups.reduce((n, g) => n + g.count, 0),
      topGroup: top ? { severity: top.severity, title: top.title, count: top.count } : null,
      findings: findings.length,
      criticalFindings: counts.critical,
      highOrCritical,
      badgeCount: groups.length + highOrCritical,
      hasCritical: counts.critical > 0,
      counts,
    };
  }

  /** Copyable markdown for one error or finding, from the same masked data and formatter as the full report. */
  copyItem(sessionId: string, itemId: string, now: string = new Date().toISOString()): string {
    const st = this.sessions.get(sessionId);
    if (!st) return "";
    const base = { sessionId, sessionUrl: st.session.url, generatedAt: now };
    const group = st.groups.get(itemId);
    if (group) {
      const trail = errorSteps(st, group).map((s) => `${s.label}: ${s.text}`);
      return [formatErrorsMarkdown({ ...base, groups: [group], includeNoise: true }), ...(trail.length ? [`    before it: ${trail.join(" → ")}`] : [])].join("\n");
    }
    const finding = st.findings.get(itemId);
    return finding ? formatFindingsMarkdown({ ...base, findings: [finding] }) : "";
  }

  /** Full copyable markdown report (same formatter as the MCP copy report). */
  copyReport(sessionId: string, now: string = new Date().toISOString()): string {
    const st = this.sessions.get(sessionId);
    if (!st) return "";
    const groups = this.visibleGroups(sessionId);
    const findings = this.rankedFindings(sessionId);
    const delta = this.delta(sessionId);
    const counts = countFindings(findings);
    return formatCopyReport({
      title: st.session.title || undefined,
      errors: {
        sessionId,
        sessionUrl: st.session.url,
        groups,
        generatedAt: now,
        delta,
        securityPointer: findings.length ? { total: findings.length, criticalOrHigh: counts.critical + counts.high } : undefined,
      },
      findings: {
        sessionId,
        sessionUrl: st.session.url,
        findings,
        generatedAt: now,
        probesAvailable: false,
      },
      maxChars: 12000,
    }).replace(/\n+$/, "");
  }
}

export { SEV_ORDER };
