// Message shapes shared by the page hook, isolated relay, service worker and UI.
// See Docs/Architecture-and-Data.md (bridge protocol) and Docs/Capture-and-Triage.md.

import type { Breadcrumb, ErrorEvent, SecurityFinding } from "@inspect/core";

export const EXTENSION_VERSION = "0.1.0";
export const DEFAULT_BRIDGE_PORT = 43190;

/** Error event as produced in the page: the service worker assigns id/seq/sessionId/navId. */
export type WireEvent = Omit<ErrorEvent, "id" | "sessionId" | "seq">;

/** page-hook (MAIN world) → relay (ISOLATED world) via window.postMessage. */
export type PageToRelay =
  | { kind: "page-load"; loadId: string; url: string; title: string; userAgent: string; ts: string }
  | { kind: "breadcrumb"; loadId: string; breadcrumb: Breadcrumb }
  | { kind: "event"; loadId: string; event: WireEvent }
  | { kind: "route"; loadId: string; url: string }
  | {
      kind: "scan-response";
      loadId: string;
      url: string;
      method: string;
      status?: number;
      headers: Record<string, string | string[]>;
      bodyText?: string;
      contentType?: string;
      ts: string;
    }
  | { kind: "scan-storage"; loadId: string; key: string; value: string; storage: "localStorage" | "sessionStorage"; ts: string };

/** relay → page-hook. */
export type RelayToPage = { kind: "stop" } | { kind: "start" };

/** relay → service worker via chrome.runtime.sendMessage. */
export type RelayToSw =
  | { kind: "page-load"; loadId: string; url: string; title: string; userAgent: string; ts: string }
  | { kind: "breadcrumb"; loadId: string; breadcrumb: Breadcrumb }
  | { kind: "event"; loadId: string; event: WireEvent }
  | { kind: "finding"; loadId: string; finding: SecurityFinding }
  | {
      kind: "page-scan";
      loadId: string;
      url: string;
      title: string;
      inlineFindings: SecurityFinding[];
      scriptUrls: string[];
      ts: string;
    };

export interface Settings {
  strictLocalhost: boolean;
  passiveScriptScan: boolean;
  includeInfo: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  strictLocalhost: false,
  passiveScriptScan: true,
  includeInfo: false,
};

export const DEFAULT_ALLOWLIST_ENTRIES = ["http://localhost:*", "http://127.0.0.1:*", "http://[::1]:*"];

export interface AllowlistView {
  /** User-added entries from ~/.inspect/allowlist.json. */
  entries: string[];
  /** Built-in loopback defaults (fixed). */
  defaults: string[];
  /** Effective entries (defaults + user entries). */
  effective: string[];
}

export const STORAGE_KEYS = {
  token: "inspect.token",
  port: "inspect.port",
  instanceId: "inspect.instanceId",
  salt: "inspect.salt",
  sites: "inspect.sites",
  settings: "inspect.settings",
} as const;
