// Entry point shared by the popup (popup.html) and the sidebar (panel.html). Owns only UI state; the service worker is the source of truth for
// capture permissions, connection state, mirror and report generation (D-022).

import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { PanelView } from "./panel-view.js";
import { LoadState } from "./ui/parts.js";
import { errorMessage, isErrorResponse, onStateChanged, sendUi } from "./ui/api.js";
import type { CopyReportResponse, ErrorResponse, PanelState } from "./lib/ui-types.js";

/** Which page this is: `data-view` on <body> in popup.html or panel.html. */
const SURFACE = document.body.dataset.view === "popup" ? "popup" : "sidebar";

interface Target {
  tabId?: number;
  url?: string;
  title?: string;
}

function isHttpUrl(url: string | undefined): boolean {
  return typeof url === "string" && /^https?:\/\//i.test(url);
}

/**
 * The sidebar is opened as `panel.html?tabId=<tab>` and Chrome shows it only on that tab. The popup
 * has no parameter and uses the active tab, or the most recently used http(s) tab when the page was
 * opened by hand as an ordinary tab.
 */
async function resolveTarget(): Promise<Target> {
  const param = new URLSearchParams(location.search).get("tabId");
  if (param && /^\d+$/.test(param)) {
    const tabId = Number(param);
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    return { tabId, url: tab?.url, title: tab?.title };
  }
  try {
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
    const ownPanel = chrome.runtime.getURL("panel.html");
    if (active?.url && (active.url.startsWith(ownPanel) || active.url.startsWith(chrome.runtime.getURL("popup.html")))) {
      const tabs = await chrome.tabs.query({ currentWindow: true });
      const candidates = tabs
        .filter((t) => typeof t.id === "number" && t.id !== active.id && isHttpUrl(t.url))
        .sort((a, b) => ((b as { lastAccessed?: number }).lastAccessed ?? 0) - ((a as { lastAccessed?: number }).lastAccessed ?? 0));
      const pick = candidates[0];
      if (pick?.id !== undefined) return { tabId: pick.id, url: pick.url, title: pick.title };
    }
    if (active?.id !== undefined) return { tabId: active.id, url: active.url, title: active.title };
    return {};
  } catch {
    return {};
  }
}

/**
 * Chrome shows this page only on the tab it was opened for, but Edge may reuse it when the panel is
 * opened on a second tab. A side panel on screen always belongs to the active tab, so follow that
 * instead of trusting the URL; otherwise one site's errors could appear next to another site.
 * Returns null when nothing should change: hidden panel, or panel.html opened as an ordinary tab.
 */
async function tabBesidePanel(): Promise<Target | null> {
  if (document.visibilityState !== "visible" || (await chrome.tabs.getCurrent())) return null;
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  return active?.id === undefined ? null : { tabId: active.id, url: active.url, title: active.title };
}

function PanelApp(): React.ReactElement {
  const [state, setState] = useState<PanelState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const targetRef = useRef<Target>({});
  const copiedTimer = useRef<number | undefined>(undefined);

  const refresh = useCallback(async (): Promise<void> => {
    try {
      targetRef.current = (await tabBesidePanel().catch(() => null)) ?? targetRef.current;
      const res = await sendUi<PanelState | ErrorResponse>({ type: "inspect:get-state", ...targetRef.current });
      if (isErrorResponse(res)) {
        setLoadError(errorMessage(res, "Could not read the Inspect state"));
        return;
      }
      setState(res);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Could not read the Inspect state");
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const target = await resolveTarget();
      if (cancelled) return;
      targetRef.current = target;
      await refresh();
    })();
    const off = onStateChanged(() => {
      void refresh();
    });
    // The service worker can miss a broadcast while the panel is opening; polling keeps the
    // counts live while the panel is visible without owning any state here.
    const poll = window.setInterval(() => {
      void refresh();
    }, 1000);
    const onVisible = (): void => void refresh();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisible);
      off();
      window.clearInterval(poll);
      if (copiedTimer.current !== undefined) window.clearTimeout(copiedTimer.current);
    };
  }, [refresh]);

  const run = async (fn: () => Promise<void>): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      await fn();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Action failed");
    } finally {
      setBusy(false);
    }
  };

  const onToggleCapture = (enabled: boolean): void => {
    void run(async () => {
      if (!state?.tab.origin) return;
      const res = await sendUi<PanelState | ErrorResponse>({
        type: "inspect:set-capture",
        ...targetRef.current,
        origin: state.tab.origin,
        enabled,
      });
      if (isErrorResponse(res)) {
        setMessage(errorMessage(res, "Could not change capture for this site"));
        return;
      }
      setState(res);
    });
  };

  const onCopyReport = (itemId?: string): void => {
    void run(async () => {
      const res = await sendUi<CopyReportResponse>({ type: "inspect:copy-report", tabId: targetRef.current.tabId, itemId });
      if (!res.ok) {
        setMessage(errorMessage(res, "Could not build the report"));
        return;
      }
      if (!res.markdown) {
        setMessage("Nothing captured yet.");
        return;
      }
      try {
        await navigator.clipboard.writeText(res.markdown);
      } catch {
        setMessage("Could not write to the clipboard.");
        return;
      }
      setCopied(itemId ?? "all");
      if (copiedTimer.current !== undefined) window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => setCopied(null), 2000);
    });
  };

  const onClear = (): void => {
    void run(async () => {
      const res = await sendUi<PanelState | ErrorResponse>({ type: "inspect:clear", ...targetRef.current });
      if (isErrorResponse(res)) {
        setMessage(errorMessage(res, "Could not clear captured data"));
        return;
      }
      setState(res);
      setMessage("Cleared captured data for this page.");
      window.setTimeout(() => setMessage(null), 4000);
    });
  };

  const onSaveToken = async (token: string): Promise<string | null> => {
    setBusy(true);
    try {
      const res = await sendUi<{ ok: true } | ErrorResponse>({ type: "inspect:set-token", token });
      return isErrorResponse(res) ? errorMessage(res, "Could not save the pairing token") : null;
    } catch (err) {
      return err instanceof Error ? err.message : "Could not save the pairing token";
    } finally {
      setBusy(false);
      void refresh();
    }
  };

  // Runs straight from the click: Chrome only opens a side panel during a user gesture, so nothing is awaited first.
  const onOpenSidebar = (): void => {
    const tabId = state?.tab.id;
    if (typeof tabId !== "number") return;
    void chrome.sidePanel.setOptions({ tabId, path: `panel.html?tabId=${tabId}`, enabled: true });
    chrome.sidePanel.open({ tabId }).then(
      () => window.close(),
      () => setMessage("Could not open the sidebar on this tab."),
    );
  };

  // Switching the panel off for this tab closes it in Chrome and Edge; window.close() alone is not reliable in Edge.
  const onCloseSidebar = (): void => {
    const tabId = state?.tab.id;
    if (typeof tabId === "number") void chrome.sidePanel.setOptions({ tabId, enabled: false }).catch(() => {});
    window.close();
  };

  const onOpenOptions = (): void => {
    void chrome.runtime.openOptionsPage();
  };

  if (!state) return <LoadState error={loadError} onRetry={() => void refresh()} />;

  return (
    <PanelView
      key={state.tab.id}
      surface={SURFACE}
      state={state}
      actions={{ onToggleCapture, onCopyReport, onClear, onOpenOptions, onSaveToken, onOpenSidebar, onCloseSidebar }}
      busy={busy}
      copied={copied}
      message={message ?? loadError}
    />
  );
}

const rootEl = document.getElementById("root");
if (rootEl) createRoot(rootEl).render(<PanelApp />);
