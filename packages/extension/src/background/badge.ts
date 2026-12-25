// Toolbar badge and tooltip per tab.

import { originOf } from "../lib/util.js";
import { mirror, tabSessions } from "./state.js";
import { isOriginEnabled } from "./storage.js";

export async function updateBadge(tabId: number): Promise<void> {
  try {
    const tab = await chrome.tabs.get(tabId);
    const origin = originOf(tab.url);
    const enabled = !!origin && (await isOriginEnabled(origin));
    if (!enabled) {
      await chrome.action.setBadgeText({ tabId, text: "" });
      await chrome.action.setTitle({ tabId, title: "Inspect — capture off for this site" });
      return;
    }
    const sessionId = tabSessions.get(tabId);
    const st = sessionId ? mirror.sessions.get(sessionId) : undefined;
    if (!sessionId || !st) {
      await chrome.action.setBadgeText({ tabId, text: "" });
      await chrome.action.setTitle({ tabId, title: "Inspect — capture on (no data yet)" });
      return;
    }
    const sum = mirror.summary(sessionId);
    await chrome.action.setBadgeText({ tabId, text: sum.badgeCount > 0 ? String(sum.badgeCount) : "" });
    await chrome.action.setBadgeBackgroundColor({ tabId, color: sum.hasCritical ? "#d93025" : "#f29900" });
    await chrome.action.setTitle({
      tabId,
      title: `Inspect — ${sum.groups} error group${sum.groups === 1 ? "" : "s"}, ${sum.findings} finding${sum.findings === 1 ? "" : "s"} (capture on)`,
    });
  } catch {
    // tab closed
  }
}

export async function refreshAllBadges(): Promise<void> {
  try {
    const tabs = await chrome.tabs.query({});
    for (const t of tabs) if (t.id !== undefined) void updateBadge(t.id);
  } catch {
    // ignore
  }
}
