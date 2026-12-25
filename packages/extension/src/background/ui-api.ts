// Typed message API for the side panel and options pages.

import { redactUrl } from "@inspect/core";
import { errorSteps, shortUrl } from "../lib/error-steps.js";
import type { MirrorSummary } from "../lib/mirror.js";
import { DEFAULT_ALLOWLIST_ENTRIES, EXTENSION_VERSION, STORAGE_KEYS, type AllowlistView, type Settings } from "../lib/protocol.js";
import type { AllowlistViewState, OptionsState, PanelState } from "../lib/ui-types.js";
import { isHttpUrl, isLoopbackOrigin, isOriginInAllowlist, originOf } from "../lib/util.js";
import { refreshAllBadges } from "./badge.js";
import { connectionView, requestAllowlist, resolveAllowlist, setAllowlist } from "./bridge.js";
import { setSiteEnabled } from "./capture-sites.js";
import { clearTabSession } from "./sessions.js";
import { mirror, tabSessions } from "./state.js";
import { getPort, getSettings, getSites, getToken, isOriginEnabled } from "./storage.js";

/** Rows sent to the panel; the counts and Copy report always cover everything. */
const MAX_LISTED = 50;

function emptySummary(): MirrorSummary {
  return {
    groups: 0,
    events: 0,
    topGroup: null,
    findings: 0,
    criticalFindings: 0,
    highOrCritical: 0,
    badgeCount: 0,
    hasCritical: false,
    counts: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
  };
}

async function buildState(tabId: number | undefined, tabUrl: string | undefined, tabTitle: string | undefined): Promise<PanelState> {
  const settings = await getSettings();
  const port = await getPort();
  let url = tabUrl ?? "";
  let title = tabTitle ?? "";
  if (tabId !== undefined) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab) {
      url = tab.url ?? url;
      title = tab.title ?? title;
    }
  }
  const origin = originOf(url);
  const isHttp = isHttpUrl(url);
  const enabled = !!origin && isHttp && (await isOriginEnabled(origin));
  const sessionId = tabId !== undefined ? tabSessions.get(tabId) : undefined;
  const st = sessionId ? mirror.sessions.get(sessionId) : undefined;
  // Only show data captured for the site the tab is on now (existing data stays after disabling capture on that same site).
  const sameSite = !!st && !!origin && originOf(st.session.url) === origin;
  const summary = sessionId && st && sameSite ? mirror.summary(sessionId) : emptySummary();
  const groups = sessionId && sameSite ? mirror.visibleGroups(sessionId).filter((g) => !g.noise).slice(0, MAX_LISTED) : [];
  const findings = sessionId && sameSite ? mirror.rankedFindings(sessionId).slice(0, MAX_LISTED) : [];
  const allow = await resolveAllowlist();
  const effective = allow?.effective ?? [...DEFAULT_ALLOWLIST_ENTRIES];
  return {
    ok: true,
    version: EXTENSION_VERSION,
    tab: {
      id: tabId ?? null,
      url: redactUrl(url),
      title: title.slice(0, 120),
      origin,
      isHttp,
      enabled,
      isLoopback: isLoopbackOrigin(origin),
    },
    connection: { ...connectionView(), port },
    summary,
    groups: groups.map((g, i) => ({
      rank: i + 1,
      id: g.id,
      severity: g.severity,
      category: g.category,
      title: g.title,
      count: g.count,
      location: g.primaryLocation ? { fn: g.primaryLocation.fn, file: g.primaryLocation.file && shortUrl(g.primaryLocation.file, url), line: g.primaryLocation.line, column: g.primaryLocation.column } : null,
      hint: g.hint ?? null,
      request: g.request
        ? { method: g.request.method, url: shortUrl(g.request.url, url), status: g.request.status, failure: g.request.failure, response: g.request.responseBodyPreview?.slice(0, 300) }
        : null,
      steps: st ? errorSteps(st, g) : [],
    })),
    findings: findings.map((f) => ({
      id: f.id,
      severity: f.severity,
      ruleId: f.ruleId,
      title: f.title,
      maskedEvidence: f.maskedEvidence,
      where: f.where,
      path: shortUrl(f.where.url, url),
      description: f.description,
      remediation: f.remediation,
      confidence: f.confidence,
    })),
    allowlist: {
      originAllowed: origin ? isOriginInAllowlist(origin, effective) : false,
      entries: allow?.entries ?? [],
      defaults: allow?.defaults ?? [...DEFAULT_ALLOWLIST_ENTRIES],
      effective,
      known: !!allow,
    },
    settings,
  };
}

async function buildOptionsState(): Promise<OptionsState> {
  const settings = await getSettings();
  const sites = await getSites();
  const port = await getPort();
  const token = await getToken();
  const allow = await resolveAllowlist(true);
  const allowlist: AllowlistViewState = allow
    ? { ...allow, known: true }
    : { entries: [], defaults: [...DEFAULT_ALLOWLIST_ENTRIES], effective: [...DEFAULT_ALLOWLIST_ENTRIES], known: false };
  return {
    ok: true,
    version: EXTENSION_VERSION,
    tokenSet: !!token,
    port,
    connection: { ...connectionView(), port },
    sites,
    settings,
    allowlist,
  };
}

function allowlistResult(res: { ok: boolean; error?: string; view?: AllowlistView }, fallbackError: string): unknown {
  if (res.ok && res.view) return { ok: true, ...res.view, known: true };
  return { ok: false, error: res.error ?? fallbackError, known: false };
}

export async function handleUiMessage(msg: Record<string, unknown>): Promise<unknown> {
  if (typeof msg.type !== "string") return { ok: false, error: "Invalid message" };
  const type = msg.type;
  const tabId = typeof msg.tabId === "number" && Number.isInteger(msg.tabId) ? msg.tabId : undefined;
  const url = typeof msg.url === "string" ? msg.url.slice(0, 2000) : undefined;
  const titleArg = typeof msg.title === "string" ? msg.title.slice(0, 300) : undefined;
  switch (type) {
    case "inspect:get-state":
      return buildState(tabId, url, titleArg);
    case "inspect:set-capture": {
      const origin = typeof msg.origin === "string" ? originOf(msg.origin) : null;
      if (!origin || origin !== msg.origin) return { ok: false, error: "Not an http(s) origin" };
      await setSiteEnabled(origin, msg.enabled === true);
      return buildState(tabId, url, titleArg);
    }
    case "inspect:clear": {
      if (tabId !== undefined) await clearTabSession(tabId);
      return buildState(tabId, url, titleArg);
    }
    case "inspect:copy-report": {
      const sessionId = tabId !== undefined ? tabSessions.get(tabId) : undefined;
      if (!sessionId) return { ok: true, markdown: "" };
      return { ok: true, markdown: typeof msg.itemId === "string" ? mirror.copyItem(sessionId, msg.itemId) : mirror.copyReport(sessionId) };
    }
    case "inspect:run-checks":
      return { ok: false, error: "NOT_AVAILABLE", message: "Active checks are not available in this build (probes ship in Phase 4)." };
    case "inspect:get-options":
      return buildOptionsState();
    case "inspect:set-token": {
      const token = typeof msg.token === "string" ? msg.token.trim() : "";
      if (token.length < 24 || token.length > 256 || !/^[A-Za-z0-9_-]+$/.test(token)) {
        return { ok: false, error: "That does not look like a bridge token (expected the 48-character token from ~/.inspect/bridge.json)" };
      }
      await chrome.storage.local.set({ [STORAGE_KEYS.token]: token });
      return { ok: true };
    }
    case "inspect:clear-token": {
      await chrome.storage.local.remove(STORAGE_KEYS.token);
      return { ok: true };
    }
    case "inspect:set-port": {
      const port = Number(msg.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, error: "Port must be between 1 and 65535" };
      await chrome.storage.local.set({ [STORAGE_KEYS.port]: port });
      return { ok: true };
    }
    case "inspect:set-settings": {
      const current = await getSettings();
      const patch = (msg.settings && typeof msg.settings === "object" ? msg.settings : {}) as Record<string, unknown>;
      const next: Settings = {
        strictLocalhost: typeof patch.strictLocalhost === "boolean" ? patch.strictLocalhost : current.strictLocalhost,
        passiveScriptScan: typeof patch.passiveScriptScan === "boolean" ? patch.passiveScriptScan : current.passiveScriptScan,
        includeInfo: typeof patch.includeInfo === "boolean" ? patch.includeInfo : current.includeInfo,
      };
      await chrome.storage.local.set({ [STORAGE_KEYS.settings]: next });
      await refreshAllBadges();
      return { ok: true, settings: next };
    }
    case "inspect:remove-site": {
      const origin = typeof msg.origin === "string" ? originOf(msg.origin) : null;
      if (!origin) return { ok: false, error: "Not an http(s) origin" };
      await setSiteEnabled(origin, false);
      return { ok: true };
    }
    case "inspect:get-allowlist": {
      const res = await requestAllowlist();
      return allowlistResult(res, "Agent bridge offline");
    }
    case "inspect:set-allowlist": {
      const raw = Array.isArray(msg.entries) ? msg.entries : null;
      if (!raw || raw.length > 100 || raw.some((x) => typeof x !== "string" || x.length > 200)) {
        return { ok: false, error: "Invalid allowlist entries", known: false };
      }
      const res = await setAllowlist(raw as string[]);
      return allowlistResult(res, "Could not update allowlist");
    }
    default:
      return { ok: false, error: `Unknown message: ${type}` };
  }
}
