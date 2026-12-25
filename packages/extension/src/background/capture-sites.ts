// Content-script registration: hooks run only on origins the user enabled (D-018).

import { shortHash } from "@inspect/core";
import { STORAGE_KEYS } from "../lib/protocol.js";
import { isHttpUrl, originOf } from "../lib/util.js";
import { updateBadge } from "./badge.js";
import { getSites, isValidOrigin } from "./storage.js";

export async function syncContentScripts(): Promise<void> {
  try {
    const sites = await getSites();
    const desired: chrome.scripting.RegisteredContentScript[] = [];
    for (const origin of sites) {
      if (!isValidOrigin(origin)) continue;
      const h = shortHash(origin, 8);
      const matches = [`${origin}/*`];
      desired.push({
        id: `inspect-main-${h}`,
        matches,
        js: ["page-hook.js"],
        runAt: "document_start",
        world: "MAIN",
        persistAcrossSessions: true,
        allFrames: false,
      });
      desired.push({
        id: `inspect-relay-${h}`,
        matches,
        js: ["relay.js"],
        runAt: "document_start",
        world: "ISOLATED",
        persistAcrossSessions: true,
        allFrames: false,
      });
    }
    const existing = (await chrome.scripting.getRegisteredContentScripts()).filter((s) => s.id.startsWith("inspect-"));
    const norm = (s: chrome.scripting.RegisteredContentScript): string =>
      JSON.stringify([s.id, [...(s.matches ?? [])].sort(), s.js ?? [], s.runAt ?? "document_idle", s.world ?? "ISOLATED"]);
    const have = new Set(existing.map(norm));
    const want = new Set(desired.map(norm));
    if (have.size === want.size && [...want].every((x) => have.has(x))) return;
    if (existing.length) await chrome.scripting.unregisterContentScripts({ ids: existing.map((s) => s.id) });
    if (desired.length) await chrome.scripting.registerContentScripts(desired);
  } catch {
    // registration can fail for malformed entries; keep going
  }
}

export async function setSiteEnabled(originInput: string, enabled: boolean): Promise<void> {
  const origin = originOf(originInput);
  if (!origin || !isHttpUrl(originInput)) throw new Error("Not an http(s) origin");
  const sites = new Set(await getSites());
  if (enabled) sites.add(origin);
  else sites.delete(origin);
  await chrome.storage.local.set({ [STORAGE_KEYS.sites]: [...sites] });
  await syncContentScripts();
  let tabs: chrome.tabs.Tab[] = [];
  try {
    tabs = await chrome.tabs.query({ url: `${origin}/*` });
  } catch {
    tabs = [];
  }
  for (const tab of tabs) {
    if (tab.id === undefined) continue;
    if (enabled) {
      let started = false;
      try {
        await chrome.tabs.sendMessage(tab.id, { type: "inspect-start" });
        started = true;
      } catch {
        started = false;
      }
      if (!started) {
        try {
          // Relay first so the page-load posted by the hook has a listener.
          await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: "ISOLATED", files: ["relay.js"] });
          await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: "MAIN", files: ["page-hook.js"] });
        } catch {
          // restricted page (web store, error page, etc.)
        }
      }
    } else {
      try {
        await chrome.tabs.sendMessage(tab.id, { type: "inspect-stop" });
      } catch {
        // no relay in this tab
      }
    }
    void updateBadge(tab.id);
  }
}
