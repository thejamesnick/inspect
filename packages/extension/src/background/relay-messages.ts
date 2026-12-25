// Validates and applies messages from the content-script relay (untrusted page-derived input).

import { redactUrl, scanText, scrubKnownSecrets, type Breadcrumb, type SecurityFinding } from "@inspect/core";
import type { RelayToSw, Settings, WireEvent } from "../lib/protocol.js";
import { isHttpUrl, isLoopbackOrigin, originOf } from "../lib/util.js";
import { updateBadge } from "./badge.js";
import { ensureConnected, sendFrame } from "./bridge.js";
import { queueBatch, saveNav, sessionForTab } from "./sessions.js";
import { broadcastState, mirror, scriptScan, sessionTabs } from "./state.js";
import { getSalt, getSettings, isOriginEnabled } from "./storage.js";

export function validateRelayMessage(raw: Record<string, unknown>): RelayToSw | null {
  let size = 0;
  try {
    size = JSON.stringify(raw).length;
  } catch {
    return null;
  }
  if (size > 600_000) return null;
  const kind = raw.kind;
  if (typeof kind !== "string") return null;
  const loadId = typeof raw.loadId === "string" && raw.loadId.length <= 80 ? raw.loadId : "";
  const categories = new Set(["exception", "rejection", "console", "network", "csp"]);
  switch (kind) {
    case "page-load": {
      if (typeof raw.url !== "string" || typeof raw.ts !== "string") return null;
      return {
        kind,
        loadId,
        url: raw.url.slice(0, 1000),
        title: typeof raw.title === "string" ? raw.title.slice(0, 300) : "",
        userAgent: typeof raw.userAgent === "string" ? raw.userAgent.slice(0, 300) : "",
        ts: raw.ts.slice(0, 40),
      };
    }
    case "breadcrumb":
      if (!raw.breadcrumb || typeof raw.breadcrumb !== "object") return null;
      return { kind, loadId, breadcrumb: raw.breadcrumb as Breadcrumb };
    case "event": {
      if (!raw.event || typeof raw.event !== "object") return null;
      const ev = raw.event as Record<string, unknown>;
      if (typeof ev.category !== "string" || !categories.has(ev.category) || typeof ev.message !== "string") return null;
      if (ev.level !== undefined && ev.level !== "error" && ev.level !== "warning" && ev.level !== "info") return null;
      return { kind, loadId, event: raw.event as WireEvent };
    }
    case "finding":
      if (!raw.finding || typeof raw.finding !== "object") return null;
      return { kind, loadId, finding: raw.finding as SecurityFinding };
    case "page-scan": {
      if (typeof raw.url !== "string") return null;
      const inlineFindings = Array.isArray(raw.inlineFindings)
        ? (raw.inlineFindings.filter((x) => x && typeof x === "object").slice(0, 100) as SecurityFinding[])
        : [];
      const scriptUrls = Array.isArray(raw.scriptUrls) ? raw.scriptUrls.filter((x): x is string => typeof x === "string").slice(0, 25) : [];
      return {
        kind,
        loadId,
        url: raw.url.slice(0, 1000),
        title: typeof raw.title === "string" ? raw.title.slice(0, 300) : "",
        inlineFindings,
        scriptUrls,
        ts: typeof raw.ts === "string" ? raw.ts.slice(0, 40) : new Date().toISOString(),
      };
    }
    default:
      return null;
  }
}

function findingAllowed(f: SecurityFinding, settings: Settings): boolean {
  return settings.includeInfo || f.severity !== "info";
}

export async function handleRelayMessage(msg: RelayToSw, tabId: number, senderUrl: string | undefined, senderTitle: string | undefined): Promise<void> {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const url = tab?.url ?? senderUrl ?? "";
  const origin = originOf(url);
  if (!origin || !isHttpUrl(url)) return;
  // D-018: only origins explicitly enabled for capture are accepted, regardless of sender.
  if (!(await isOriginEnabled(origin))) return;
  const settings = await getSettings();
  const title = tab?.title ?? senderTitle ?? "";
  let st = await sessionForTab(tabId, { url, title });
  const sessionId = st.session.id;
  const loadKey = msg.loadId || "doc";

  // Ensure navigation state exists even if a page event reaches us before page-load.
  if (!st.loadToNav.has(loadKey)) {
    const loadTs = msg.kind === "page-load" ? msg.ts : new Date().toISOString();
    const res = mirror.applyPageLoad(sessionId, loadKey, {
      url: msg.kind === "page-load" && originOf(msg.url) === origin ? msg.url : url,
      title: msg.kind === "page-load" && msg.title ? msg.title : title,
      userAgent: msg.kind === "page-load" ? msg.userAgent : undefined,
      ts: loadTs,
    });
    st = mirror.ensureSession(sessionId);
    await saveNav(sessionId, loadKey, res.navId);
    sendFrame({ type: "session", session: res.session });
    queueBatch(sessionId, { breadcrumb: res.navBreadcrumb });
  }

  switch (msg.kind) {
    case "page-load": {
      if (originOf(msg.url) !== origin) return; // ignore cross-origin page-load claims
      const res = mirror.applyPageLoad(sessionId, loadKey, {
        url: msg.url,
        title: msg.title || title,
        userAgent: msg.userAgent,
        ts: msg.ts,
      });
      scriptScan.set(sessionId, { urls: new Set(), count: 0, bytes: 0 });
      sendFrame({ type: "session", session: res.session });
      void updateBadge(tabId);
      void ensureConnected();
      break;
    }
    case "breadcrumb": {
      const bc = mirror.applyBreadcrumb(sessionId, loadKey, msg.breadcrumb);
      if (bc) queueBatch(sessionId, { breadcrumb: bc });
      break;
    }
    case "event": {
      const ev = mirror.applyEvent(sessionId, loadKey, msg.event);
      queueBatch(sessionId, { error: ev });
      void updateBadge(tabId);
      break;
    }
    case "finding": {
      if (!findingAllowed(msg.finding, settings)) break;
      const f = mirror.applyFinding(sessionId, msg.finding);
      queueBatch(sessionId, { finding: f });
      void updateBadge(tabId);
      break;
    }
    case "page-scan": {
      if (originOf(msg.url) === origin) st.session.url = scrubKnownSecrets(redactUrl(msg.url)).slice(0, 1000);
      if (msg.title) st.session.title = scrubKnownSecrets(msg.title).slice(0, 120);
      sendFrame({ type: "session", session: st.session });
      let added = false;
      for (const rawFinding of msg.inlineFindings) {
        if (!findingAllowed(rawFinding, settings)) continue;
        const stored = mirror.applyFinding(sessionId, rawFinding);
        queueBatch(sessionId, { finding: stored });
        added = true;
      }
      if (added) void updateBadge(tabId);
      if (settings.passiveScriptScan) {
        const salt = await getSalt();
        for (const scriptUrl of msg.scriptUrls) {
          if (originOf(scriptUrl) !== origin) continue;
          void scanScript(sessionId, scriptUrl, origin, salt, settings);
        }
      }
      break;
    }
    default:
      break;
  }
  broadcastState();
}

/** Re-fetch same-origin scripts once per page load (capped) and scan them with core rules. */
async function scanScript(sessionId: string, url: string, origin: string, salt: string, settings: Settings): Promise<void> {
  if (originOf(url) !== origin || !isHttpUrl(url)) return;
  const state = scriptScan.get(sessionId) ?? { urls: new Set<string>(), count: 0, bytes: 0 };
  scriptScan.set(sessionId, state);
  if (state.urls.has(url)) return;
  if (state.count >= 25 || state.bytes >= 5 * 1024 * 1024) return;
  state.urls.add(url);
  state.count++;
  try {
    const res = await fetch(url, { credentials: "omit", cache: "force-cache", redirect: "error" });
    if (!res.ok || originOf(res.url) !== origin) return;
    const text = await res.text();
    if (text.length > 5 * 1024 * 1024) return;
    state.bytes += text.length;
    const findings = scanText(text, {
      sessionId,
      url: redactUrl(url),
      origin,
      location: "script",
      requestMethod: "GET",
      isLoopback: isLoopbackOrigin(origin) && !settings.strictLocalhost,
      ts: new Date().toISOString(),
      salt,
    });
    let added = false;
    for (const f of findings) {
      if (!findingAllowed(f, settings)) continue;
      let stored: SecurityFinding;
      try {
        stored = mirror.applyFinding(sessionId, f);
      } catch {
        continue;
      }
      queueBatch(sessionId, { finding: stored });
      added = true;
    }
    if (added) {
      const tabId = sessionTabs.get(sessionId);
      if (tabId !== undefined) void updateBadge(tabId);
    }
  } catch {
    // network/parse failure: scanning is best-effort
  }
}
