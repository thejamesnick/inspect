// Per-tab capture sessions: identity (D-025), navigation numbering (D-026), batching, clear and cleanup.

import { redactUrl, scrubKnownSecrets, shortHash, type Breadcrumb, type ErrorEvent, type SecurityFinding } from "@inspect/core";
import type { MirrorSession } from "../lib/mirror.js";
import { EXTENSION_VERSION } from "../lib/protocol.js";
import { originOf } from "../lib/util.js";
import { updateBadge } from "./badge.js";
import { sendFrame } from "./bridge.js";
import { broadcastState, mirror, pending, scriptScan, sessionTabs, tabSessions } from "./state.js";
import { getInstanceId } from "./storage.js";

let flushTimer: ReturnType<typeof setTimeout> | undefined;

export function queueBatch(sessionId: string, item: { error?: ErrorEvent; breadcrumb?: Breadcrumb; finding?: SecurityFinding }): void {
  let p = pending.get(sessionId);
  if (!p) {
    p = { errors: [], breadcrumbs: [], findings: [] };
    pending.set(sessionId, p);
  }
  if (item.error) p.errors.push(item.error);
  if (item.breadcrumb) p.breadcrumbs.push(item.breadcrumb);
  if (item.finding) p.findings.push(item.finding);
  if (flushTimer === undefined) {
    flushTimer = setTimeout(() => {
      flushTimer = undefined;
      flushPending();
    }, 0);
  }
}

function flushPending(): void {
  for (const [sessionId, p] of pending) {
    if (!p.errors.length && !p.breadcrumbs.length && !p.findings.length) {
      pending.delete(sessionId);
      continue;
    }
    const errors = p.errors.splice(0, 50);
    const breadcrumbs = p.breadcrumbs.splice(0, 200);
    const findings = p.findings.splice(0, 50);
    // Re-send the (redacted) session metadata ahead of each batch so a daemon restart or
    // reconnect after queueing still resolves the session URL/title correctly.
    const st = mirror.sessions.get(sessionId);
    if (st) sendFrame({ type: "session", session: st.session });
    sendFrame({ type: "events", sessionId, events: { errors, breadcrumbs, findings } });
    if (p.errors.length || p.breadcrumbs.length || p.findings.length) {
      if (flushTimer === undefined) {
        flushTimer = setTimeout(() => {
          flushTimer = undefined;
          flushPending();
        }, 0);
      }
    } else {
      pending.delete(sessionId);
    }
  }
}

// The daemon keeps sessions across MV3 worker restarts, so navigation numbering must survive them
// too (D-026): restarting at 1 would file live errors under an old page load and hide them.
// storage.session is memory-only; it holds just the last page-load id and its number.
const navKey = (sessionId: string): string => `nav:${sessionId}`;

async function restoreNav(st: MirrorSession): Promise<void> {
  const key = navKey(st.session.id);
  const saved = (await chrome.storage.session.get(key))[key] as { loadId?: unknown; navId?: unknown } | undefined;
  if (typeof saved?.loadId !== "string" || typeof saved.navId !== "number") return;
  st.loadToNav.set(saved.loadId, saved.navId);
  st.session.navCount = Math.max(st.session.navCount, saved.navId);
}

export async function sessionForTab(tabId: number, info: { url?: string; title?: string; userAgent?: string } = {}): Promise<MirrorSession> {
  const instanceId = await getInstanceId();
  const origin = originOf(info.url);
  // One session per tab AND origin so navigating a tab to another site never mixes findings.
  const sessionId = origin ? `${instanceId}:${tabId}:${shortHash(origin, 6)}` : `${instanceId}:${tabId}`;
  tabSessions.set(tabId, sessionId);
  sessionTabs.set(sessionId, tabId);
  const known = mirror.sessions.has(sessionId);
  const st = mirror.ensureSession(sessionId, {
    url: info.url ? scrubKnownSecrets(redactUrl(info.url)).slice(0, 1000) : "",
    title: info.title ?? "",
    userAgent: info.userAgent ?? "",
    extensionVersion: EXTENSION_VERSION,
    captureEnabled: true,
  });
  if (!known) await restoreNav(st);
  return st;
}


export async function saveNav(sessionId: string, loadId: string, navId: number): Promise<void> {
  await chrome.storage.session.set({ [navKey(sessionId)]: { loadId, navId } });
}

export async function clearTabSession(tabId: number): Promise<void> {
  const sessionId = tabSessions.get(tabId);
  if (!sessionId) return;
  pending.delete(sessionId);
  scriptScan.delete(sessionId);
  mirror.clear(sessionId, "all");
  sendFrame({ type: "clear", sessionId, scope: "all" });
  await updateBadge(tabId);
  broadcastState();
}

/** Drop everything kept for a closed tab. */
export function forgetTab(tabId: number): void {
  tabSessions.delete(tabId);
  for (const [sessionId, ownerTabId] of Array.from(sessionTabs)) {
    if (ownerTabId !== tabId) continue;
    sessionTabs.delete(sessionId);
    pending.delete(sessionId);
    scriptScan.delete(sessionId);
    mirror.sessions.delete(sessionId);
  }
  void chrome.storage.session
    .get(null)
    .then((all) => chrome.storage.session.remove(Object.keys(all).filter((k) => k.startsWith("nav:") && k.includes(`:${tabId}:`))))
    .catch(() => {});
}
