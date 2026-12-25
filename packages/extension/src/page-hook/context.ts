// Shared state and helpers for the page hooks. Everything posted to the relay goes through
// post()/emitEvent()/addBreadcrumb(), which redact, bound and never throw into the page.

import { redactUrl, scrubKnownSecrets, type Breadcrumb, type ErrorEvent as CoreErrorEvent, type Frame, type RequestInfo as InspectRequestInfo } from "@inspect/core";
import type { PageToRelay, WireEvent } from "../lib/protocol.js";

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type PageMessageInput = DistributiveOmit<PageToRelay, "loadId">;

function randomHex(bytes: number): string {
  const arr = new Uint8Array(bytes);
  try {
    crypto.getRandomValues(arr);
  } catch {
    for (let i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function createHookContext() {
  const loadId = randomHex(8);
  const ctx = { active: true };
  let bcSeq = 0;
  let breadcrumbs: Breadcrumb[] = [];
  const MAX_BC = 200;

  const nowIso = (): string => new Date().toISOString();

  function post(msg: PageMessageInput): void {
    try {
      window.postMessage({ __inspect: true, dir: "to-relay", loadId, ...msg }, "*");
    } catch {
      // never throw into the page
    }
  }

  function pageUrl(): string {
    try {
      return redactUrl(location.origin + location.pathname);
    } catch {
      return location.href;
    }
  }

  function absUrl(url: string): string {
    try {
      return new URL(url, location.href).href;
    } catch {
      return url;
    }
  }

  function pathOf(url: string): string {
    try {
      return new URL(url, location.href).pathname;
    } catch {
      return url;
    }
  }

  function sameOrigin(url: string): boolean {
    try {
      return new URL(url, location.href).origin === location.origin;
    } catch {
      return false;
    }
  }

  function addBreadcrumb(bc: Record<string, unknown>): Breadcrumb | undefined {
    if (!ctx.active) return undefined;
    try {
      const b = { ...bc, id: `${loadId}:b${++bcSeq}`, ts: nowIso(), navId: 1 } as unknown as Breadcrumb;
      breadcrumbs.push(b);
      if (breadcrumbs.length > MAX_BC) breadcrumbs = breadcrumbs.slice(-MAX_BC);
      post({ kind: "breadcrumb", breadcrumb: b });
      return b;
    } catch {
      return undefined;
    }
  }

  function recentBreadcrumbIds(): string[] {
    const cutoff = Date.now() - 15000;
    return breadcrumbs
      .filter((b) => {
        const t = Date.parse(b.ts);
        return Number.isFinite(t) && t >= cutoff;
      })
      .slice(-10)
      .map((b) => b.id);
  }

  function emitEvent(partial: {
    category: CoreErrorEvent["category"];
    level?: "error" | "warning" | "info";
    message: string;
    frames?: Frame[];
    source?: { url: string; line?: number; column?: number };
    request?: InspectRequestInfo;
    ts?: string;
  }): void {
    if (!ctx.active) return;
    try {
      const message = scrubKnownSecrets(String(partial.message ?? "")).slice(0, 2000);
      if (!message) return;
      const event: WireEvent = {
        ts: partial.ts ?? nowIso(),
        navId: 1,
        category: partial.category,
        level: partial.level ?? "error",
        message,
        frames: partial.frames?.slice(0, 20),
        source: partial.source?.url ? { url: redactUrl(partial.source.url), line: partial.source.line, column: partial.source.column } : undefined,
        request: partial.request,
        pageUrl: pageUrl(),
        breadcrumbIds: recentBreadcrumbIds(),
      };
      post({ kind: "event", event });
    } catch {
      // never throw into the page
    }
  }

  return Object.assign(ctx, { nowIso, post, pageUrl, absUrl, pathOf, sameOrigin, addBreadcrumb, emitEvent });
}

/** `active` is false while capture is stopped for this page; hooks stay installed but silent. */
export type HookContext = ReturnType<typeof createHookContext>;
