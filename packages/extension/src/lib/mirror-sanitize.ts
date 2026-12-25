// Sanitises untrusted relay input before it enters the mirror or crosses the bridge.
// Pure (no chrome APIs). See Docs/Security-and-Privacy.md.

import {
  looksHighEntropy,
  maskSecret,
  redactBodyPreview,
  redactUrl,
  scrubKnownSecrets,
  type Breadcrumb,
  type Frame,
  type RequestInfo,
} from "@inspect/core";
import type { WireEvent } from "./protocol.js";

export function boundedString(value: unknown, max: number, fallback = ""): string {
  if (typeof value !== "string") return fallback;
  return scrubKnownSecrets(value).slice(0, max);
}

/** Extra belt-and-braces for free text from an untrusted relay: also mask opaque high-entropy tokens. */
export function scrubFreeText(value: unknown, max: number): string;
export function scrubFreeText(value: unknown, max: number, fallback: string): string;
export function scrubFreeText(value: unknown, max: number, fallback = ""): string {
  if (typeof value !== "string") return fallback;
  const known = scrubKnownSecrets(value);
  const scrubbed = known.replace(/[A-Za-z0-9_+/=.~-]{24,}/g, (tok) => (looksHighEntropy(tok) ? maskSecret(tok) : tok));
  return scrubbed.slice(0, max);
}

/** Redact URL credentials/query params and scrub secret-shaped substrings from the path too. */
export function safeUrl(value: unknown, max = 1000): string {
  const cleaned = scrubKnownSecrets(redactUrl(String(value ?? "")));
  // Also mask opaque high-entropy path segments (e.g. /reset/<64 hex chars>).
  const masked = cleaned.replace(/\/([A-Za-z0-9_+/=.~-]{24,})/g, (m, seg: string) =>
    looksHighEntropy(seg) ? `/${maskSecret(seg)}` : m,
  );
  return masked.slice(0, max);
}

export function sanitizeBreadcrumb(raw: unknown, navId: number): Breadcrumb | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = boundedString(r.id, 120);
  if (!id) return null;
  const ts = typeof r.ts === "string" && /^\d{4}-\d{2}-\d{2}T/.test(r.ts) ? r.ts : new Date().toISOString();
  switch (r.type) {
    case "navigation":
      return { id, ts, type: "navigation", url: safeUrl(r.url), navId };
    case "click": {
      const label = scrubFreeText(r.label, 80);
      return { id, ts, type: "click", selector: scrubFreeText(r.selector, 120, "unknown"), ...(label ? { label } : {}), navId };
    }
    case "submit":
      return { id, ts, type: "submit", selector: scrubFreeText(r.selector, 120, "unknown"), navId };
    case "request": {
      const status = typeof r.status === "number" && Number.isFinite(r.status) ? Math.trunc(r.status) : undefined;
      return {
        id,
        ts,
        type: "request",
        method: (boundedString(r.method, 10) || "GET").toUpperCase(),
        url: safeUrl(r.url),
        ...(status !== undefined ? { status } : {}),
        navId,
      };
    }
    case "route": {
      const from = boundedString(r.from, 1000);
      return { id, ts, type: "route", ...(from ? { from: safeUrl(from) } : {}), to: safeUrl(r.to), navId };
    }
    default:
      return null;
  }
}

export function redactFrames(frames: WireEvent["frames"]): Frame[] | undefined {
  if (!Array.isArray(frames)) return undefined;
  const out: Frame[] = [];
  for (const f of frames.slice(0, 20)) {
    if (!f || typeof f !== "object") continue;
    const frame: Frame = {};
    if (typeof f.fn === "string" && f.fn) frame.fn = scrubFreeText(f.fn, 200);
    if (typeof f.file === "string" && f.file) frame.file = safeUrl(f.file, 500);
    if (typeof f.line === "number" && Number.isFinite(f.line)) frame.line = Math.max(0, Math.trunc(f.line));
    if (typeof f.column === "number" && Number.isFinite(f.column)) frame.column = Math.max(0, Math.trunc(f.column));
    if (f.mapped === true) frame.mapped = true;
    if (f.original && typeof f.original.file === "string") {
      frame.original = {
        file: safeUrl(f.original.file, 500),
        line: typeof f.original.line === "number" && Number.isFinite(f.original.line) ? Math.trunc(f.original.line) : 0,
        ...(typeof f.original.column === "number" && Number.isFinite(f.original.column) ? { column: Math.trunc(f.original.column) } : {}),
      };
    }
    if (frame.file || frame.fn) out.push(frame);
  }
  return out.length ? out : undefined;
}

const RESOURCE_TYPES: NonNullable<RequestInfo["resourceType"]>[] = ["fetch", "xhr", "script", "stylesheet", "image", "font", "document", "other"];

export function sanitizeRequest(r: RequestInfo): RequestInfo {
  const resourceType = RESOURCE_TYPES.includes(r.resourceType as NonNullable<RequestInfo["resourceType"]>) ? r.resourceType : undefined;
  return {
    method: String(r.method || "GET").toUpperCase().slice(0, 10),
    url: safeUrl(r.url, 2000),
    status: typeof r.status === "number" && Number.isFinite(r.status) ? Math.trunc(r.status) : undefined,
    statusText: r.statusText ? scrubFreeText(String(r.statusText), 80) : undefined,
    durationMs: typeof r.durationMs === "number" && Number.isFinite(r.durationMs) ? Math.max(0, Math.round(r.durationMs)) : undefined,
    resourceType,
    failure: r.failure ? scrubFreeText(String(r.failure), 200) : undefined,
    contentType: r.contentType ? scrubFreeText(String(r.contentType), 120) : undefined,
    requestBodyPreview: redactBodyPreview(r.requestBodyPreview, 2000),
    responseBodyPreview: redactBodyPreview(r.responseBodyPreview, 2000),
    sameOrigin: r.sameOrigin !== false,
  };
}
