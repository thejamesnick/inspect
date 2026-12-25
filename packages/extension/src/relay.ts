// Isolated-world relay (document_start, only on sites where capture is enabled).
// Receives redacted messages from the MAIN-world page hook, runs @inspect/core observed
// rules over document HTML / inline scripts / captured response bodies / storage values,
// and forwards only events and masked findings to the service worker.
// Raw response bodies and storage values never leave the page process.
// Every message from the page is treated as untrusted input: shape and size are checked,
// and nothing is forwarded to the service worker except bounded, redacted values.

import {
  isLoopbackUrl,
  scanResponse,
  scanText,
  scanTransport,
  scanUrlForSecrets,
  type SecurityFinding,
} from "@inspect/core";
import { DEFAULT_SETTINGS, STORAGE_KEYS, type PageToRelay, type RelayToSw, type Settings } from "./lib/protocol.js";

const W = window as unknown as { __inspectRelay?: boolean };

if (!W.__inspectRelay) {
  W.__inspectRelay = true;
  boot();
}

function boot(): void {
  let salt = "";
  let ready = false;
  let stopped = false;
  let loadId = "";
  let scanTimer: ReturnType<typeof setTimeout> | undefined;
  let settings: Settings = { ...DEFAULT_SETTINGS };
  const pending: PageToRelay[] = [];
  const MAX_PENDING = 100;
  const MAX_MESSAGE_CHARS = 400_000;

  function sendToSw(msg: RelayToSw): void {
    try {
      void chrome.runtime.sendMessage({ __inspect: true, ...msg }).catch(() => {});
    } catch {
      // extension context invalidated (reload/update) — nothing to do
    }
  }

  function keepFindings(findings: SecurityFinding[]): SecurityFinding[] {
    return settings.includeInfo ? findings : findings.filter((f) => f.severity !== "info");
  }

  /** `isLoopback` tells core to relax header-hygiene rules; strict mode scans loopback too. */
  function loopbackFor(url: string): boolean {
    return isLoopbackUrl(url) && !settings.strictLocalhost;
  }

  function sendFinding(finding: SecurityFinding, forLoadId: string): void {
    sendToSw({ kind: "finding", loadId: forLoadId || loadId || "doc", finding });
  }

  function currentUrl(): string {
    try {
      return location.origin + location.pathname;
    } catch {
      return location.href;
    }
  }

  function isHttpUrl(raw: unknown): raw is string {
    return typeof raw === "string" && /^https?:\/\//i.test(raw);
  }

  function validLoadId(raw: unknown): string {
    return typeof raw === "string" && raw.length > 0 && raw.length <= 80 ? raw : loadId || "doc";
  }

  function sanitizeHeaders(raw: unknown): Record<string, string | string[]> {
    const out: Record<string, string | string[]> = {};
    if (!raw || typeof raw !== "object") return out;
    for (const [k, v] of Object.entries(raw as Record<string, unknown>).slice(0, 60)) {
      if (!/^[a-z0-9-]{1,80}$/i.test(k)) continue;
      if (typeof v === "string") out[k] = v.slice(0, 2048);
      else if (Array.isArray(v)) out[k] = v.filter((x): x is string => typeof x === "string").slice(0, 20).map((x) => x.slice(0, 2048));
    }
    return out;
  }

  function scanResponseMessage(d: Extract<PageToRelay, { kind: "scan-response" }>): void {
    try {
      if (!isHttpUrl(d.url)) return;
      const url = d.url.slice(0, 2000);
      const bodyText = typeof d.bodyText === "string" ? d.bodyText.slice(0, 64 * 1024) : undefined;
      const contentType = typeof d.contentType === "string" ? d.contentType.slice(0, 120) : undefined;
      const method = typeof d.method === "string" ? d.method.toUpperCase().slice(0, 10) : "GET";
      const forLoadId = validLoadId(d.loadId);
      const isLoopback = loopbackFor(url);
      const findings = scanResponse({
        sessionId: "",
        url,
        method,
        status: typeof d.status === "number" ? d.status : undefined,
        headers: sanitizeHeaders(d.headers),
        bodyText,
        contentType,
        isLoopback,
        ts: d.ts,
        salt,
      });
      for (const f of keepFindings(findings)) sendFinding(f, forLoadId);
      const urlFindings = scanUrlForSecrets(url, {
        sessionId: "",
        url,
        origin: location.origin,
        location: "request-url",
        requestMethod: method,
        isLoopback,
        ts: d.ts,
        salt,
      });
      for (const f of keepFindings(urlFindings)) sendFinding(f, forLoadId);
      for (const f of keepFindings(scanTransport({ sessionId: "", pageUrl: location.href, requestUrl: url, ts: d.ts, salt }))) {
        sendFinding(f, forLoadId);
      }
    } catch {
      // never break the page
    }
  }

  function scanStorageMessage(d: Extract<PageToRelay, { kind: "scan-storage" }>): void {
    try {
      if (typeof d.value !== "string" || d.value.length > 64 * 1024) return;
      if (d.storage !== "localStorage" && d.storage !== "sessionStorage") return;
      if (typeof d.key !== "string" || d.key.length > 200) return;
      const findings = scanText(d.value, {
        sessionId: "",
        url: currentUrl(),
        origin: location.origin,
        location: "storage",
        field: `${d.storage}.${d.key}`,
        isLoopback: loopbackFor(location.href),
        ts: typeof d.ts === "string" ? d.ts : new Date().toISOString(),
        salt,
      });
      for (const f of keepFindings(findings)) sendFinding(f, validLoadId(d.loadId));
    } catch {
      // ignore
    }
  }

  function handlePageMessage(d: PageToRelay): void {
    if (stopped) return;
    switch (d.kind) {
      case "page-load":
        if (loadId && d.loadId !== loadId) return; // one page load per document
        if (loadId && d.loadId === loadId) return;
        if (typeof d.url !== "string" || !isHttpUrl(d.url)) return;
        loadId = d.loadId;
        sendToSw({
          kind: "page-load",
          loadId: d.loadId,
          url: d.url.slice(0, 1000),
          title: typeof d.title === "string" ? d.title.slice(0, 300) : "",
          userAgent: typeof d.userAgent === "string" ? d.userAgent.slice(0, 300) : "",
          ts: typeof d.ts === "string" ? d.ts : new Date().toISOString(),
        });
        break;
      case "breadcrumb":
        if (d.breadcrumb && typeof d.breadcrumb === "object") {
          sendToSw({ kind: "breadcrumb", loadId: validLoadId(d.loadId), breadcrumb: d.breadcrumb });
        }
        break;
      case "event":
        if (d.event && typeof d.event === "object") {
          sendToSw({ kind: "event", loadId: validLoadId(d.loadId), event: d.event });
        }
        break;
      case "route":
        scheduleScan(400);
        break;
      case "scan-response":
        scanResponseMessage(d);
        break;
      case "scan-storage":
        scanStorageMessage(d);
        break;
      default:
        break;
    }
  }

  function isPageToRelay(raw: unknown): raw is PageToRelay & { __inspect: true; dir: "to-relay" } {
    if (!raw || typeof raw !== "object") return false;
    const m = raw as Record<string, unknown>;
    if (m.__inspect !== true || m.dir !== "to-relay" || typeof m.kind !== "string") return false;
    if (typeof m.loadId !== "string" || m.loadId.length > 80) return false;
    let approx = 0;
    try {
      approx = JSON.stringify(m).length;
    } catch {
      return false;
    }
    if (approx > MAX_MESSAGE_CHARS) return false;
    switch (m.kind) {
      case "page-load":
        return typeof m.url === "string" && typeof m.ts === "string";
      case "breadcrumb":
        return !!m.breadcrumb && typeof m.breadcrumb === "object";
      case "event":
        return !!m.event && typeof m.event === "object";
      case "route":
        return typeof m.url === "string";
      case "scan-response":
        return (
          typeof m.url === "string" &&
          typeof m.method === "string" &&
          typeof m.ts === "string" &&
          (m.bodyText === undefined || (typeof m.bodyText === "string" && m.bodyText.length <= 128 * 1024))
        );
      case "scan-storage":
        return (
          typeof m.key === "string" &&
          typeof m.value === "string" &&
          m.value.length <= 64 * 1024 &&
          (m.storage === "localStorage" || m.storage === "sessionStorage") &&
          typeof m.ts === "string"
        );
      default:
        return false;
    }
  }

  /** Scan the document HTML and inline scripts for secret-shaped values (masked findings only leave). */
  function scanDocument(): void {
    if (stopped) return;
    try {
      const root = document.documentElement;
      if (!root) return;
      // Include the doctype line so line numbers match the delivered HTML source.
      const html = (document.doctype ? "<!DOCTYPE html>\n" : "") + root.outerHTML;
      const url = currentUrl();
      const origin = location.origin;
      const ts = new Date().toISOString();
      const isLoopback = loopbackFor(location.href);
      const findings: SecurityFinding[] = [];

      const scripts = Array.from(document.scripts);
      const inlineTexts: string[] = [];
      for (const s of scripts) {
        if (s.src) continue;
        const text = s.textContent || "";
        if (!text.trim()) continue;
        inlineTexts.push(text);
        const idx = html.indexOf(text);
        let lineOffset = 0;
        if (idx >= 0) {
          for (let i = 0; i < idx; i++) if (html.charCodeAt(i) === 10) lineOffset++;
        }
        const found = scanText(text, { sessionId: "", url, origin, location: "inline-script", isLoopback, ts, salt });
        for (const f of found) {
          if (f.where.line !== undefined) f.where.line += lineOffset;
          findings.push(f);
        }
      }

      // Scan the rest of the document (inline script bodies blanked, newlines preserved).
      let rest = html;
      for (const text of inlineTexts) rest = rest.split(text).join(text.replace(/[^\n]/g, " "));
      findings.push(...scanText(rest, { sessionId: "", url, origin, location: "document", isLoopback, ts, salt }));

      const scriptUrls: string[] = [];
      for (const s of scripts) {
        if (!s.src) continue;
        try {
          const u = new URL(s.src, location.href);
          if (u.origin === location.origin && (u.protocol === "http:" || u.protocol === "https:")) scriptUrls.push(u.href);
        } catch {
          // ignore malformed src
        }
      }

      sendToSw({
        kind: "page-scan",
        loadId: loadId || "doc",
        url,
        title: document.title || "",
        inlineFindings: keepFindings(findings),
        scriptUrls: [...new Set(scriptUrls)].slice(0, 25),
        ts,
      });
    } catch {
      // ignore
    }
  }

  function runScheduledScan(): void {
    scanTimer = undefined;
    scanDocument();
  }

  function scheduleScan(delayMs: number): void {
    if (stopped) return;
    if (scanTimer !== undefined) clearTimeout(scanTimer);
    scanTimer = setTimeout(runScheduledScan, delayMs);
  }

  // Listen synchronously so a page-load posted at document_start is not missed.
  window.addEventListener("message", (e: MessageEvent) => {
    if (e.source !== window) return;
    if (!isPageToRelay(e.data)) return;
    const d = e.data;
    if (!ready) {
      if (pending.length < MAX_PENDING) pending.push(d);
      return;
    }
    handlePageMessage(d);
  });

  function postToPage(kind: "stop" | "start"): void {
    try {
      window.postMessage({ __inspect: true, dir: "to-page", kind }, "*");
    } catch {
      // ignore
    }
  }

  try {
    chrome.runtime.onMessage.addListener((msg: { type?: string } | null) => {
      if (!msg || typeof msg.type !== "string") return;
      if (msg.type === "inspect-stop") {
        stopped = true;
        postToPage("stop");
      } else if (msg.type === "inspect-start") {
        stopped = false;
        postToPage("start");
        scheduleScan(0);
      } else if (msg.type === "inspect-rescan") {
        scheduleScan(0);
      }
    });
  } catch {
    // ignore
  }

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !changes[STORAGE_KEYS.settings]) return;
      const next = changes[STORAGE_KEYS.settings].newValue as Partial<Settings> | undefined;
      settings = { ...DEFAULT_SETTINGS, ...next };
    });
  } catch {
    // ignore
  }

  function startScanning(): void {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", () => scheduleScan(0), { once: true });
    } else {
      scheduleScan(0);
    }
  }

  async function init(): Promise<void> {
    try {
      const stored = await chrome.storage.local.get([STORAGE_KEYS.salt, STORAGE_KEYS.settings]);
      const s = stored[STORAGE_KEYS.salt];
      if (typeof s === "string") salt = s;
      const rawSettings = stored[STORAGE_KEYS.settings];
      if (rawSettings && typeof rawSettings === "object") {
        settings = { ...DEFAULT_SETTINGS, ...(rawSettings as Partial<Settings>) };
      }
    } catch {
      // ignore
    }
    ready = true;
    const queued = pending.splice(0, pending.length);
    for (const d of queued) handlePageMessage(d);
    startScanning();
  }

  void init();
}
