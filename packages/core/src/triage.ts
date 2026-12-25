// Severity, noise, hints, grouping, correlation and ranking.
// Deterministic arrangement rules from Docs/Capture-and-Triage.md.

import { displayLocation, fingerprintEvent, firstNonInternalFrame, stripQuery, titleFromMessage } from "./normalize.js";
import type { Breadcrumb, ErrorCategory, ErrorEvent, ErrorGroup, ErrorSeverity } from "./types.js";

const SEV_ORDER: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
const ERROR_SEV_ORDER: ErrorSeverity[] = ["high", "medium", "low"];

export function maxErrorSeverity(a: ErrorSeverity, b: ErrorSeverity): ErrorSeverity {
  return ERROR_SEV_ORDER.indexOf(a) <= ERROR_SEV_ORDER.indexOf(b) ? a : b;
}

/** Severity rubric (errors). See Docs/Capture-and-Triage.md. */
export function severityForEvent(ev: Pick<ErrorEvent, "category" | "level" | "message" | "request">): ErrorSeverity {
  switch (ev.category) {
    case "exception":
    case "rejection":
      return "high";
    case "console":
      return ev.level === "warning" ? "low" : "medium";
    case "csp":
      return /(?:script|frame|connect|worker|object|base)/i.test(ev.message) ? "high" : "medium";
    case "network": {
      const req = ev.request;
      if (!req) return "medium";
      const rt = req.resourceType ?? "fetch";
      const isAsset = rt === "image" || rt === "font" || rt === "stylesheet" || rt === "other";
      if (req.status !== undefined) {
        if (req.status >= 500) return "high";
        if (req.status >= 400) {
          if (rt === "image" || rt === "font" || rt === "stylesheet") return "low";
          if (req.status === 404 && isAsset) return "low";
          return "medium";
        }
        return "low";
      }
      // No status → network-level failure
      if (isAsset) return "low";
      if (rt === "fetch" || rt === "xhr" || req.sameOrigin) return "high";
      return "medium";
    }
    default:
      return "medium";
  }
}

const THIRD_PARTY_NOISE_HOSTS = [
  "google-analytics.com",
  "googletagmanager.com",
  "doubleclick.net",
  "facebook.net",
  "hotjar.com",
  "segment.io",
  "segment.com",
  "clarity.ms",
  "fullstory.com",
];

function hostMatches(host: string, list: string[]): boolean {
  return list.some((h) => host === h || host.endsWith(`.${h}`));
}

/** Noise classification. Never deletes — only flags. */
export function classifyNoise(ev: ErrorEvent): { noise: boolean; reason?: string } {
  const urls: string[] = [];
  if (ev.source?.url) urls.push(ev.source.url);
  if (ev.frames) for (const f of ev.frames) if (f.file) urls.push(f.file);
  const primaryUrl = urls[0];

  if (/^(?:chrome|moz|safari|edge)-extension:\/\//i.test(ev.source?.url ?? "") || /^(?:chrome|moz|safari|edge)-extension:\/\//i.test(primaryUrl ?? "")) {
    return { noise: true, reason: "browser-extension" };
  }
  if (/^webkit-masked-url:/i.test(primaryUrl ?? "")) return { noise: true, reason: "browser-internal" };
  if (/^ResizeObserver loop (?:limit exceeded|completed with undelivered notifications)/i.test(ev.message)) {
    return { noise: true, reason: "browser-internal" };
  }
  if (/Extension context invalidated/i.test(ev.message)) return { noise: true, reason: "browser-extension" };
  if (/^Script error\.?$/i.test(ev.message.trim()) && !ev.frames?.length && !ev.source?.url) {
    return { noise: true, reason: "cross-origin-script" };
  }
  if (ev.category === "network" && ev.request) {
    try {
      const u = new URL(ev.request.url);
      if (u.pathname === "/favicon.ico" && ev.request.status === 404) return { noise: true, reason: "favicon" };
      if (u.pathname === "/favicon.ico" && ev.request.status === undefined) return { noise: true, reason: "favicon" };
    } catch {
      // ignore malformed URL
    }
  }
  for (const u of urls) {
    try {
      const host = new URL(u).hostname;
      if (hostMatches(host, THIRD_PARTY_NOISE_HOSTS) && ev.category !== "network") {
        return { noise: true, reason: "third-party-analytics" };
      }
    } catch {
      // ignore
    }
  }
  return { noise: false };
}

/** Short heuristic hints. Always rendered with "(heuristic)" in reports. */
export function hintFor(ev: Pick<ErrorEvent, "category" | "message" | "request">): string | undefined {
  const msg = ev.message ?? "";
  const req = ev.request;
  if (req) {
    if (req.status === 401 || req.status === 403) return "Check session/credentials and whether the request includes them";
    if (req.status === 429) return "Rate limited — check retry/backoff";
    if (req.status !== undefined && req.status >= 500) return "Server error — look at server logs for this request";
    if (req.status === 404) return "Not found — check the URL/route or whether the resource exists";
    if (req.failure === "cors" || /cors/i.test(msg)) return "Likely CORS/origin config or blocked by CSP — compare request origin with allowed origins";
    if (/ERR_NAME_NOT_RESOLVED|ERR_CONNECTION_REFUSED/i.test(msg)) return "Target unreachable — is the server running and the URL right?";
  }
  if (/Failed to fetch/i.test(msg) && ev.category === "network") return "Network failure from the browser — check the server, the URL, and CORS/CSP";
  if (/TypeError.*(?:undefined|null)/i.test(msg) && /\b(?:reading|reading '|of undefined|of null|properties)/i.test(msg)) {
    return "Value may not be loaded yet or response shape differs — check the preceding request";
  }
  if (/ChunkLoadError|Failed to fetch dynamically imported module|Loading chunk \d+ failed/i.test(msg)) {
    return "Stale deploy or missing chunk — check build output/version";
  }
  if (/hydration|Text content does not match|did not match\. Server:/i.test(msg)) {
    return "Server and client render differ — check conditional rendering/data";
  }
  if (/unique "?key"? prop/i.test(msg)) return 'Missing React key — add a stable unique "key" to list items';
  if (ev.category === "csp" || /Content Security Policy/i.test(msg)) return "Check Content-Security-Policy directives for the blocked resource";
  return undefined;
}

function emptyGroup(fingerprint: string, ev: ErrorEvent): ErrorGroup {
  return {
    id: fingerprint,
    sessionId: ev.sessionId,
    fingerprint,
    category: ev.category,
    severity: severityForEvent(ev),
    title: titleFromMessage(ev.message),
    message: ev.message,
    count: 0,
    firstSeen: ev.ts,
    lastSeen: ev.ts,
    sampleEventIds: [],
    occurrenceEventIds: [],
    relatedGroupIds: [],
    noise: false,
    navIds: [],
    lastNavId: ev.navId,
  };
}

function requestSummary(ev: ErrorEvent): ErrorGroup["request"] | undefined {
  const r = ev.request;
  if (!r) return undefined;
  return {
    method: r.method,
    url: r.url,
    status: r.status,
    failure: r.failure,
    durationMs: r.durationMs,
    contentType: r.contentType,
    requestBodyPreview: r.requestBodyPreview,
    responseBodyPreview: r.responseBodyPreview,
    sameOrigin: r.sameOrigin,
  };
}

/** Create or update a group for one event. Mutates the map in place and returns the group. */
export function ingestEventIntoGroups(groups: Map<string, ErrorGroup>, ev: ErrorEvent): ErrorGroup {
  const fp = fingerprintEvent(ev);
  let g = groups.get(fp);
  if (!g) {
    g = emptyGroup(fp, ev);
    groups.set(fp, g);
  }
  g.count += 1;
  if (Date.parse(ev.ts) < Date.parse(g.firstSeen)) g.firstSeen = ev.ts;
  if (Date.parse(ev.ts) > Date.parse(g.lastSeen)) g.lastSeen = ev.ts;
  g.severity = maxErrorSeverity(g.severity, severityForEvent(ev));
  if (g.occurrenceEventIds.length < 300) g.occurrenceEventIds.push(ev.id);
  if (g.sampleEventIds.length < 3 && !g.sampleEventIds.includes(ev.id)) g.sampleEventIds.push(ev.id);
  if (!g.navIds.includes(ev.navId)) g.navIds.push(ev.navId);
  g.lastNavId = Math.max(g.lastNavId, ev.navId);
  const noise = classifyNoise(ev);
  if (!noise.noise) {
    g.noise = false;
    g.noiseReason = undefined;
  } else if (g.count === 1) {
    g.noise = true;
    g.noiseReason = noise.reason;
  }
  // Representative details: prefer a non-noise, highest-severity event.
  const representative = pickRepresentative(g, ev);
  g.title = titleFromMessage(representative.message);
  g.message = representative.message;
  if (representative.request) g.request = requestSummary(representative);
  const frame = firstNonInternalFrame(representative.frames);
  if (frame?.file) {
    g.primaryLocation = { fn: frame.fn, file: displayLocation(frame.file, representative.pageUrl), line: frame.line, column: frame.column, mapped: false };
  } else if (representative.source?.url) {
    g.primaryLocation = { file: displayLocation(representative.source.url, representative.pageUrl), line: representative.source.line, column: representative.source.column, mapped: false };
  }
  const hint = hintFor(representative) ?? hintFor(ev);
  if (hint) g.hint = hint;
  return g;
}

const representatives = new WeakMap<ErrorGroup, ErrorEvent>();

function pickRepresentative(g: ErrorGroup, latest: ErrorEvent): ErrorEvent {
  const cur = representatives.get(g);
  if (!cur) {
    representatives.set(g, latest);
    return latest;
  }
  const curNoise = classifyNoise(cur).noise;
  const newNoise = classifyNoise(latest).noise;
  const better =
    (curNoise && !newNoise) ||
    (!newNoise && !classifyNoise(latest as ErrorEvent).noise && severityForEvent(latest) === g.severity && latest.request && !cur.request);
  if (better) {
    representatives.set(g, latest);
    return latest;
  }
  return cur;
}

/** The representative event used for a group's title/location. Kept out of serialized groups. */
export function representativeEvent(g: ErrorGroup): ErrorEvent | undefined {
  return representatives.get(g);
}

function toMs(ts: string): number {
  const n = Date.parse(ts);
  return Number.isFinite(n) ? n : 0;
}

/** Correlate groups using breadcrumbs and events. Mutates groups (relatedGroupIds, trigger). */
export function correlateGroups(groups: ErrorGroup[], eventsById: Map<string, ErrorEvent>, breadcrumbsById: Map<string, Breadcrumb>): void {
  const networkGroups = groups.filter((g) => g.category === "network");
  for (const g of groups) {
    const related = new Set<string>();
    let trigger: Breadcrumb | undefined;
    const evs = g.occurrenceEventIds.map((id) => eventsById.get(id)).filter((e): e is ErrorEvent => !!e);
    for (const ev of evs) {
      const evMs = toMs(ev.ts);
      // Trigger: nearest preceding click/submit breadcrumb within 15 s, same nav.
      for (const bcId of ev.breadcrumbIds) {
        const bc = breadcrumbsById.get(bcId);
        if (!bc || (bc.type !== "click" && bc.type !== "submit")) continue;
        if (bc.navId !== ev.navId) continue;
        const delta = evMs - toMs(bc.ts);
        if (delta < 0 || delta > 15000) continue;
        if (!trigger || toMs(bc.ts) > toMs(trigger.ts)) trigger = bc;
      }
      // Root-cause link: nearest preceding network group within 1500 ms, same nav.
      if (g.category !== "network") {
        let best: { id: string; delta: number } | undefined;
        for (const ng of networkGroups) {
          if (ng.id === g.id) continue;
          for (const nid of ng.occurrenceEventIds) {
            const nev = eventsById.get(nid);
            if (!nev || nev.navId !== ev.navId) continue;
            const delta = evMs - toMs(nev.ts);
            if (delta < 0 || delta > 1500) continue;
            if (!best || delta < best.delta) best = { id: ng.id, delta };
          }
        }
        if (best) related.add(best.id);
      }
    }
    g.relatedGroupIds = [...related];
    if (trigger) g.trigger = trigger;
  }
}

/**
 * Rank groups deterministically: noise last; severity; related-to-higher boost; count; recency; id.
 */
export function rankGroups(groups: ErrorGroup[]): ErrorGroup[] {
  const referencedByHigher = new Set<string>();
  for (const g of groups) {
    for (const rid of g.relatedGroupIds) {
      const target = groups.find((x) => x.id === rid);
      if (target && SEV_ORDER[g.severity] < SEV_ORDER[target.severity]) referencedByHigher.add(rid);
    }
  }
  return [...groups].sort((a, b) => {
    const na = a.noise ? 1 : 0;
    const nb = b.noise ? 1 : 0;
    if (na !== nb) return na - nb;
    const sa = SEV_ORDER[a.severity] ?? 9;
    const sb = SEV_ORDER[b.severity] ?? 9;
    if (sa !== sb) return sa - sb;
    const ba = referencedByHigher.has(a.id) ? 0 : 1;
    const bb = referencedByHigher.has(b.id) ? 0 : 1;
    if (ba !== bb) return ba - bb;
    if (a.count !== b.count) return b.count - a.count;
    const ta = toMs(a.lastSeen);
    const tb = toMs(b.lastSeen);
    if (ta !== tb) return tb - ta;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

export interface DeltaGroup {
  id: string;
  title: string;
  severity: ErrorSeverity;
}

export interface ReportDelta {
  sinceNav: number;
  resolved: DeltaGroup[];
  remaining: number;
  newGroupIds: string[];
}

/** Diff a previous group list (baseline) against current groups. Evidence-based fix verification. */
export function diffGroups(previous: ErrorGroup[], current: ErrorGroup[], sinceNav = 0): ReportDelta {
  const currentIds = new Set(current.map((g) => g.id));
  const previousIds = new Set(previous.map((g) => g.id));
  return {
    sinceNav,
    resolved: previous.filter((g) => !currentIds.has(g.id) && !g.noise).map((g) => ({ id: g.id, title: g.title, severity: g.severity })),
    remaining: current.filter((g) => !g.noise).length,
    newGroupIds: current.filter((g) => !previousIds.has(g.id)).map((g) => g.id),
  };
}

export { SEV_ORDER, stripQuery };
export type { ErrorCategory };
