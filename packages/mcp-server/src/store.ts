// In-memory bounded store for sessions, events, groups and findings.
// See Docs/Architecture-and-Data.md.

import {
  correlateGroups,
  ingestEventIntoGroups,
  rankGroups,
  redactBodyPreview,
  redactUrl,
  scrubKnownSecrets,
  type Breadcrumb,
  type ErrorEvent,
  type ErrorGroup,
  type ReportDelta,
  type SecurityFinding,
  type Session,
} from "@inspect/core";

export const LIMITS = {
  sessions: 20,
  eventsPerSession: 500,
  breadcrumbsPerSession: 200,
  findingsPerSession: 200,
  occurrencesPerGroup: 300,
} as const;

export interface SessionState {
  session: Session;
  events: ErrorEvent[];
  eventsById: Map<string, ErrorEvent>;
  breadcrumbs: Breadcrumb[];
  breadcrumbById: Map<string, Breadcrumb>;
  groups: Map<string, ErrorGroup>;
  findings: Map<string, SecurityFinding>;
  navGroupIds: Map<number, Set<string>>;
  lastSeq: number;
  clearedAt?: string;
  createdMs: number;
  updatedMs: number;
}

export interface IngestPayload {
  errors?: ErrorEvent[];
  breadcrumbs?: Breadcrumb[];
  findings?: SecurityFinding[];
  sessionPatch?: Partial<Session>;
}

export interface WaitResult {
  changed: boolean;
  reason: "new-error" | "group-count-change" | "cleared" | "timeout";
  latestSeq: number;
}

interface Waiter {
  sessionId?: string;
  afterSeq: number;
  until: "change" | "new-error" | "group-count-change";
  resolve: (r: WaitResult) => void;
  timer: NodeJS.Timeout;
}

export class Store {
  readonly sessions = new Map<string, SessionState>();
  private waiters = new Set<Waiter>();
  private lastActiveSessionId: string | undefined;

  constructor(private readonly now: () => string = () => new Date().toISOString()) {}

  upsertSession(input: Partial<Session> & { id: string }): SessionState {
    let st = this.sessions.get(input.id);
    const ts = this.now();
    if (!st) {
      const session: Session = {
        id: input.id,
        title: input.title ?? "",
        url: input.url ?? "about:blank",
        startedAt: input.startedAt ?? ts,
        updatedAt: input.updatedAt ?? ts,
        navCount: input.navCount ?? 1,
        userAgent: input.userAgent ?? "",
        captureEnabled: input.captureEnabled ?? true,
        extensionVersion: input.extensionVersion,
        bridgeConnected: input.bridgeConnected,
      };
      st = {
        session,
        events: [],
        eventsById: new Map(),
        breadcrumbs: [],
        breadcrumbById: new Map(),
        groups: new Map(),
        findings: new Map(),
        navGroupIds: new Map(),
        lastSeq: 0,
        createdMs: Date.now(),
        updatedMs: Date.now(),
      };
      this.sessions.set(session.id, st);
      this.evictSessions();
    } else {
      Object.assign(st.session, { ...input, id: input.id, updatedAt: input.updatedAt ?? ts });
    }
    st.updatedMs = Date.now();
    return st;
  }

  private evictSessions(): void {
    while (this.sessions.size > LIMITS.sessions) {
      let oldestId: string | undefined;
      let oldest = Infinity;
      for (const [id, st] of this.sessions) {
        if (id === this.lastActiveSessionId) continue;
        if (st.updatedMs < oldest) {
          oldest = st.updatedMs;
          oldestId = id;
        }
      }
      if (!oldestId) break;
      this.sessions.delete(oldestId);
    }
  }

  getSession(sessionId: string): SessionState | undefined {
    return this.sessions.get(sessionId);
  }

  /** Session resolution: explicit → active (most recently updated captureEnabled) → most recently updated. */
  resolveSessionId(explicit?: string): string | undefined {
    if (explicit) return this.sessions.has(explicit) ? explicit : undefined;
    if (this.lastActiveSessionId && this.sessions.has(this.lastActiveSessionId)) return this.lastActiveSessionId;
    let bestId: string | undefined;
    let bestMs = -1;
    for (const [id, st] of this.sessions) {
      if (st.session.captureEnabled && st.updatedMs > bestMs) {
        bestMs = st.updatedMs;
        bestId = id;
      }
    }
    if (!bestId) {
      bestMs = -1;
      for (const [id, st] of this.sessions) {
        if (st.updatedMs > bestMs) {
          bestMs = st.updatedMs;
          bestId = id;
        }
      }
    }
    return bestId;
  }

  setActiveSession(sessionId: string): void {
    if (this.sessions.has(sessionId)) this.lastActiveSessionId = sessionId;
  }

  hasActiveWaiters(): boolean {
    return this.waiters.size > 0;
  }

  ingest(sessionId: string, payload: IngestPayload): { seq: number; errorsAdded: number; findingsAdded: number; groupCountChanged: boolean; cleared: false | "errors" | "findings" | "all" } {
    const st = this.getSession(sessionId) ?? this.upsertSession({ id: sessionId });
    const ts = this.now();
    if (payload.sessionPatch) Object.assign(st.session, payload.sessionPatch, { updatedAt: payload.sessionPatch.updatedAt ?? ts });

    // Breadcrumbs first (so events can reference them).
    for (const bc of payload.breadcrumbs ?? []) {
      if (!bc || !bc.id || !bc.type) continue;
      const clean = sanitizeBreadcrumb(bc);
      if (st.breadcrumbById.has(clean.id)) continue;
      st.breadcrumbs.push(clean);
      st.breadcrumbById.set(clean.id, clean);
      if (st.breadcrumbs.length > LIMITS.breadcrumbsPerSession) {
        const dropped = st.breadcrumbs.shift();
        if (dropped) st.breadcrumbById.delete(dropped.id);
      }
    }

    const groupIdsBefore = new Set([...st.groups.values()].filter((g) => !g.noise).map((g) => g.id));
    let errorsAdded = 0;
    let nonNoiseAdded = false;
    for (const raw of payload.errors ?? []) {
      if (!raw || !raw.category || !raw.message) continue;
      st.lastSeq += 1;
      const seq = st.lastSeq;
      const event = sanitizeEvent(raw, sessionId, seq, st.session, ts);
      // Auto-attach recent breadcrumbs if the sender didn't.
      if (event.breadcrumbIds.length === 0) {
        const evMs = Date.parse(event.ts) || Date.now();
        event.breadcrumbIds = st.breadcrumbs
          .filter((b) => b.navId === event.navId && evMs - (Date.parse(b.ts) || 0) >= 0 && evMs - (Date.parse(b.ts) || 0) <= 15000)
          .slice(-10)
          .map((b) => b.id);
      }
      st.events.push(event);
      st.eventsById.set(event.id, event);
      if (st.events.length > LIMITS.eventsPerSession) {
        const dropped = st.events.shift();
        if (dropped) st.eventsById.delete(dropped.id);
      }
      if (event.navId > st.session.navCount) st.session.navCount = event.navId;
      const group = ingestEventIntoGroups(st.groups, event);
      let navSet = st.navGroupIds.get(event.navId);
      if (!navSet) {
        navSet = new Set();
        st.navGroupIds.set(event.navId, navSet);
      }
      navSet.add(group.id);
      errorsAdded++;
      if (!group.noise) nonNoiseAdded = true;
    }
    if (errorsAdded > 0) {
      correlateGroups([...st.groups.values()], st.eventsById, st.breadcrumbById);
      // Present correlated groups as a two-way link so both sides read as one story
      // (Docs/Error-Report-Format.md: the 500 points back at the exception it caused).
      for (const g of st.groups.values()) {
        for (const rid of g.relatedGroupIds) {
          const target = st.groups.get(rid);
          if (target && !target.relatedGroupIds.includes(g.id)) target.relatedGroupIds.push(g.id);
        }
      }
    }

    let findingsAdded = 0;
    for (const raw of payload.findings ?? []) {
      if (!raw || !raw.id || !raw.ruleId) continue;
      const existing = st.findings.get(raw.id);
      if (existing) {
        existing.count = (existing.count ?? 1) + 1;
        existing.ts = raw.ts ?? existing.ts;
      } else {
        st.findings.set(raw.id, sanitizeFinding(raw, sessionId, st.session.url));
        findingsAdded++;
      }
    }
    while (st.findings.size > LIMITS.findingsPerSession) {
      const firstKey = st.findings.keys().next().value as string | undefined;
      if (!firstKey) break;
      st.findings.delete(firstKey);
    }

    st.updatedMs = Date.now();
    const groupIdsAfter = new Set([...st.groups.values()].filter((g) => !g.noise).map((g) => g.id));
    let groupCountChanged = groupIdsBefore.size !== groupIdsAfter.size;
    if (!groupCountChanged) {
      for (const id of groupIdsAfter) {
        if (!groupIdsBefore.has(id)) {
          groupCountChanged = true;
          break;
        }
      }
    }
    this.lastActiveSessionId = sessionId;
    this.notify({
      sessionId,
      seq: st.lastSeq,
      newError: nonNoiseAdded,
      groupCountChanged,
    });
    return { seq: st.lastSeq, errorsAdded, findingsAdded, groupCountChanged, cleared: false };
  }

  clear(sessionId: string, scope: "errors" | "findings" | "all" = "all"): { errors: number; findings: number } {
    const st = this.getSession(sessionId);
    if (!st) return { errors: 0, findings: 0 };
    let errors = 0;
    let findings = 0;
    if (scope === "errors" || scope === "all") {
      errors = st.events.length;
      st.events = [];
      st.eventsById.clear();
      st.groups.clear();
      st.navGroupIds.clear();
      st.clearedAt = this.now();
      st.updatedMs = Date.now();
    }
    if (scope === "findings" || scope === "all") {
      findings = st.findings.size;
      st.findings.clear();
    }
    st.clearedAt = st.clearedAt ?? this.now();
    for (const w of Array.from(this.waiters)) {
      if (w.sessionId && w.sessionId !== sessionId) continue;
      this.resolveWaiter(w, { changed: true, reason: "cleared", latestSeq: st.lastSeq });
    }
    return { errors, findings };
  }

  rankedGroups(sessionId: string): ErrorGroup[] {
    const st = this.getSession(sessionId);
    if (!st) return [];
    return rankGroups([...st.groups.values()]);
  }

  /**
   * Groups considered "live" for get_errors: all groups until a reload is observed; once the
   * session has 2+ navigations, only groups re-observed in the latest navigation remain live
   * (earlier-only groups become delta.resolved entries).
   */
  visibleGroups(sessionId: string): ErrorGroup[] {
    const st = this.getSession(sessionId);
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

  findingsList(sessionId: string): SecurityFinding[] {
    const st = this.getSession(sessionId);
    if (!st) return [];
    return [...st.findings.values()];
  }

  /** Evidence-based delta: groups from the previous navigation not re-observed in the latest navigation. */
  getDelta(sessionId: string): ReportDelta | undefined {
    const st = this.getSession(sessionId);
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

  lastSeq(sessionId: string): number {
    return this.sessions.get(sessionId)?.lastSeq ?? 0;
  }

  waitFor(opts: { sessionId?: string; afterSeq?: number; timeoutMs?: number; until?: "change" | "new-error" | "group-count-change" }): Promise<WaitResult> {
    const timeoutMs = Math.min(Math.max(opts.timeoutMs ?? 15000, 0), 60000);
    const sessionId = opts.sessionId;
    const afterSeq = opts.afterSeq ?? 0;
    const until = opts.until ?? "change";
    const currentSeq = sessionId ? this.lastSeq(sessionId) : Math.max(0, ...[...this.sessions.values()].map((s) => s.lastSeq));
    if (timeoutMs === 0) return Promise.resolve({ changed: false, reason: "timeout", latestSeq: currentSeq });
    return new Promise<WaitResult>((resolve) => {
      const waiter: Waiter = {
        sessionId,
        afterSeq,
        until,
        resolve,
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          resolve({ changed: false, reason: "timeout", latestSeq: sessionId ? this.lastSeq(sessionId) : currentSeq });
        }, timeoutMs),
      };
      this.waiters.add(waiter);
    });
  }

  private resolveWaiter(w: Waiter, result: WaitResult): void {
    clearTimeout(w.timer);
    this.waiters.delete(w);
    w.resolve(result);
  }

  private notify(ev: { sessionId: string; seq: number; newError: boolean; groupCountChanged: boolean }): void {
    for (const w of Array.from(this.waiters)) {
      if (w.sessionId && w.sessionId !== ev.sessionId) continue;
      if (w.afterSeq > 0 && ev.seq <= w.afterSeq) continue;
      let reason: WaitResult["reason"] | undefined;
      if (w.until === "change") reason = ev.newError ? "new-error" : ev.groupCountChanged ? "group-count-change" : undefined;
      if (w.until === "new-error" && ev.newError) reason = "new-error";
      if (w.until === "group-count-change" && ev.groupCountChanged) reason = "group-count-change";
      if (!reason) continue;
      this.resolveWaiter(w, { changed: true, reason, latestSeq: ev.seq });
    }
  }
}

// ---------- sanitising incoming payloads (defence in depth) ----------

function str(v: unknown, max = 2000): string {
  return typeof v === "string" ? v.slice(0, max) : v === undefined || v === null ? "" : String(v).slice(0, max);
}

function sanitizeBreadcrumb(bc: Breadcrumb): Breadcrumb {
  switch (bc.type) {
    case "navigation":
      return { ...bc, id: str(bc.id, 80), ts: str(bc.ts, 40), url: redactUrl(str(bc.url, 500)), navId: Number(bc.navId) || 1 };
    case "click":
      return { ...bc, id: str(bc.id, 80), ts: str(bc.ts, 40), selector: str(bc.selector, 120), label: bc.label ? scrubKnownSecrets(str(bc.label, 80)) : undefined, navId: Number(bc.navId) || 1 };
    case "submit":
      return { ...bc, id: str(bc.id, 80), ts: str(bc.ts, 40), selector: str(bc.selector, 120), navId: Number(bc.navId) || 1 };
    case "request":
      return { ...bc, id: str(bc.id, 80), ts: str(bc.ts, 40), method: str(bc.method, 10), url: redactUrl(str(bc.url, 500)), navId: Number(bc.navId) || 1 };
    case "route":
      return { ...bc, id: str(bc.id, 80), ts: str(bc.ts, 40), from: bc.from ? redactUrl(str(bc.from, 500)) : undefined, to: redactUrl(str(bc.to, 500)), navId: Number(bc.navId) || 1 };
    default:
      return bc;
  }
}

function sanitizeEvent(raw: ErrorEvent, sessionId: string, seq: number, session: Session, fallbackTs: string): ErrorEvent {
  const ts = /^\d{4}-\d{2}-\d{2}T/.test(String(raw.ts)) ? raw.ts : fallbackTs;
  const category = ["exception", "rejection", "console", "network", "csp"].includes(raw.category) ? raw.category : "console";
  const frames = Array.isArray(raw.frames) ? raw.frames.slice(0, 20) : undefined;
  const message = scrubKnownSecrets(str(raw.message, 2000)) || "(empty message)";
  const ev: ErrorEvent = {
    id: `${sessionId}#e${seq}`,
    sessionId,
    seq,
    ts,
    navId: Number.isFinite(Number(raw.navId)) && Number(raw.navId) > 0 ? Number(raw.navId) : 1,
    category,
    level: raw.level === "warning" || raw.level === "info" ? raw.level : "error",
    message,
    frames,
    source: raw.source?.url ? { url: redactUrl(str(raw.source.url, 500)), line: raw.source.line, column: raw.source.column } : undefined,
    breadcrumbIds: Array.isArray(raw.breadcrumbIds) ? raw.breadcrumbIds.map((x) => str(x, 80)).slice(0, 20) : [],
    pageUrl: redactUrl(str(raw.pageUrl || session.url, 500)),
  };
  if (raw.request) {
    const r = raw.request;
    ev.request = {
      method: str(r.method, 10) || "GET",
      url: redactUrl(str(r.url, 500)),
      status: typeof r.status === "number" ? r.status : undefined,
      statusText: r.statusText ? str(r.statusText, 80) : undefined,
      durationMs: typeof r.durationMs === "number" ? r.durationMs : undefined,
      resourceType: r.resourceType,
      failure: r.failure ? scrubKnownSecrets(str(r.failure, 200)) : undefined,
      contentType: r.contentType ? str(r.contentType, 120) : undefined,
      requestBodyPreview: redactBodyPreview(r.requestBodyPreview, 2000),
      responseBodyPreview: redactBodyPreview(r.responseBodyPreview, 2000),
      sameOrigin: r.sameOrigin !== false,
    };
  }
  return ev;
}

function sanitizeFinding(raw: SecurityFinding, sessionId: string, _fallbackUrl: string): SecurityFinding {
  return {
    ...raw,
    sessionId,
    maskedEvidence: scrubKnownSecrets(str(raw.maskedEvidence, 300)),
    title: str(raw.title, 160),
    description: str(raw.description, 500),
    remediation: str(raw.remediation, 400),
    ts: /^\d{4}-\d{2}-\d{2}T/.test(String(raw.ts)) ? raw.ts : new Date().toISOString(),
  };
}
