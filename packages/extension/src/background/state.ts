// In-memory state shared by the service-worker modules. Lost when Chrome stops the worker.

import type { Breadcrumb, ErrorEvent, SecurityFinding } from "@inspect/core";
import { Mirror } from "../lib/mirror.js";

export const mirror = new Mirror();
export const tabSessions = new Map<number, string>();
export const sessionTabs = new Map<string, number>();
export const pending = new Map<string, { errors: ErrorEvent[]; breadcrumbs: Breadcrumb[]; findings: SecurityFinding[] }>();
export const scriptScan = new Map<string, { urls: Set<string>; count: number; bytes: number }>();
/** Per-tab relay processing chain so page-load → event → page-scan → finding order is preserved. */
export const relayChains = new Map<number, Promise<void>>();


export function broadcastState(): void {
  try {
    void chrome.runtime.sendMessage({ type: "inspect:state-changed" }).catch(() => {});
  } catch {
    // no panel or options page open
  }
}
