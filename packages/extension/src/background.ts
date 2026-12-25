// Inspect MV3 service worker: entry point. Registers Chrome listeners and starts the worker.
// Modules in ./background/ own the bridge connection, per-tab sessions, relay messages,
// content-script registration (opt-in per site), the badge and the panel/options API.
// Captured data lives in memory only. See Docs/UX-and-Workflows.md,
// Docs/Architecture-and-Data.md and Docs/Security-and-Privacy.md.

import { refreshAllBadges, updateBadge } from "./background/badge.js";
import { ensureConnected, resetConnection, wsSend } from "./background/bridge.js";
import { syncContentScripts } from "./background/capture-sites.js";
import { handleRelayMessage, validateRelayMessage } from "./background/relay-messages.js";
import { forgetTab } from "./background/sessions.js";
import { initSidePanel } from "./background/side-panel.js";
import { relayChains } from "./background/state.js";
import { getInstanceId, getSalt } from "./background/storage.js";
import { handleUiMessage } from "./background/ui-api.js";
import { STORAGE_KEYS } from "./lib/protocol.js";
import { isHttpUrl } from "./lib/util.js";

// ---------- listeners ----------

chrome.runtime.onMessage.addListener((msg: unknown, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return;
  const m = msg as Record<string, unknown> | null;
  if (!m || typeof m !== "object") return;
  if (m.__inspect === true) {
    // Content-script relay messages: only from the top frame of an http(s) tab we injected.
    if (sender.tab?.id === undefined || (sender.frameId ?? 0) !== 0) return;
    if (!isHttpUrl(sender.tab.url)) return;
    const validated = validateRelayMessage(m);
    if (!validated) return;
    const tabId = sender.tab.id;
    const prev = relayChains.get(tabId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(() => handleRelayMessage(validated, tabId, sender.tab?.url, sender.tab?.title)).catch(() => {});
    relayChains.set(tabId, next);
    void next.then(() => {
      if (relayChains.get(tabId) === next) relayChains.delete(tabId);
    });
    return;
  }
  if (typeof m.type === "string" && m.type.startsWith("inspect:")) {
    // UI messages come from extension pages only; content scripts share the extension id but have sender.url on the web origin.
    if (!sender.url || !sender.url.startsWith(chrome.runtime.getURL(""))) return;
    handleUiMessage(m).then(sendResponse, (err: unknown) => sendResponse({ ok: false, error: err instanceof Error ? err.message : "request failed" }));
    return true;
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes[STORAGE_KEYS.token] || changes[STORAGE_KEYS.port]) {
    resetConnection();
  }
  if (changes[STORAGE_KEYS.sites] || changes[STORAGE_KEYS.settings]) {
    void syncContentScripts();
    void refreshAllBadges();
  }
});

chrome.tabs.onRemoved.addListener((tabId) => forgetTab(tabId));

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url || changeInfo.status === "complete") void updateBadge(tabId);
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== "inspect-keepalive") return;
  void ensureConnected();
  wsSend({ type: "ping" }); // no-op unless connected
});

chrome.runtime.onInstalled.addListener(() => {
  void init();
});
chrome.runtime.onStartup.addListener(() => {
  void init();
});

let initPromise: Promise<void> | null = null;
function init(): Promise<void> {
  if (!initPromise) initPromise = doInit();
  return initPromise;
}

async function doInit(): Promise<void> {
  initSidePanel();
  try {
    await getInstanceId();
    await getSalt();
  } catch {
    // ignore
  }
  try {
    await chrome.alarms.create("inspect-keepalive", { periodInMinutes: 0.5 });
  } catch {
    // ignore
  }
  await syncContentScripts();
  await ensureConnected();
  await refreshAllBadges();
}

void init();
