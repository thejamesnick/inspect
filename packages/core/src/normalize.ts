// Normalisation, stack parsing and fingerprinting. See Docs/Capture-and-Triage.md.

import { shortHash } from "./hash.js";
import type { ErrorEvent, Frame, RequestInfo } from "./types.js";

const INTERNAL_FRAME_RE = /(?:__inspect|inspect[-_]hook|inspect-extension:|inspect\/packages\/extension)/i;

/** Strip query string and hash from a file URL. */
export function stripQuery(file: string): string {
  const i = file.search(/[?#]/);
  return i === -1 ? file : file.slice(0, i);
}

export function firstNonInternalFrame(frames: Frame[] | undefined): Frame | undefined {
  if (!frames) return undefined;
  for (const f of frames) {
    if (f.file && INTERNAL_FRAME_RE.test(f.file)) continue;
    if (f.fn && INTERNAL_FRAME_RE.test(f.fn)) continue;
    if (!f.file && !f.fn) continue;
    return f;
  }
  return undefined;
}

/** Parse a V8 / Firefox / Safari-style stack into frames. Bounded to 20 non-internal frames. */
export function parseStack(stack: string | undefined | null): Frame[] {
  if (!stack) return [];
  const out: Frame[] = [];
  for (const rawLine of String(stack).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let m: RegExpExecArray | null;
    // "at fn (url:line:col)" or "at url:line:col" (V8)
    if (/^at\s/.test(line)) {
      const rest = line.replace(/^at\s+/, "").replace(/\s+$/, "");
      let fn: string | undefined;
      let loc = rest;
      const paren = /^(.*?)\s+\((.+)\)$/.exec(rest);
      if (paren) {
        fn = paren[1]!.replace(/^(?:async|new)\s+/, "").trim() || undefined;
        loc = paren[2]!;
      } else {
        loc = rest.replace(/^(?:async|new)\s+/, "");
      }
      m = /^(.+?):(\d+):(\d+)$/.exec(loc);
      if (m) {
        out.push({
          fn,
          file: m[1],
          line: Number(m[2]),
          column: Number(m[3]),
        });
      } else if (/^(?:eval|native|<anonymous>)/.test(loc)) {
        // skip unhelpful frames
      }
    } else {
      // Firefox/Safari: "fn@url:line:col" or "@url:line:col"
      m = /^([^@\s]*)@(.+?):(\d+):(\d+)$/.exec(line);
      if (m) {
        out.push({
          fn: m[1] || undefined,
          file: m[2],
          line: Number(m[3]),
          column: Number(m[4]),
        });
      }
    }
  }
  const cleaned = out.filter((f) => f.file && !INTERNAL_FRAME_RE.test(f.file) && !(f.fn && INTERNAL_FRAME_RE.test(f.fn)));
  return cleaned.slice(0, 20);
}

/** Collapse whitespace and cap length (store cap 2 KB). */
export function normalizeMessage(message: string, maxChars = 2000): string {
  const collapsed = String(message ?? "").replace(/\s+/g, " ").trim();
  return collapsed.length > maxChars ? `${collapsed.slice(0, maxChars)}…` : collapsed;
}

/** Make a one-line title for reports (newlines removed so page text cannot forge report sections). */
export function titleFromMessage(message: string, maxChars = 160): string {
  const t = normalizeMessage(message, 10000).replace(/[`#]/g, (c) => (c === "#" ? "\\#" : "\\`"));
  return t.length > maxChars ? `${t.slice(0, maxChars - 1)}…` : t;
}

/** Replace volatile parts of a message for fingerprinting only. Never used for display. */
export function normalizeVolatile(message: string): string {
  return message
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<ts>")
    .replace(/\b0x[0-9a-f]+\b/gi, "<addr>")
    .replace(/\b[0-9a-f]{8,}\b/gi, "<hex>")
    .replace(/\b[A-Za-z0-9_-]{24,}\b/g, (m) => (/\d/.test(m) ? "<tok>" : m))
    .replace(/\b\d{3,}\b/g, "<n>");
}

const PATH_SEG_ID_RE = /^(?:\d+|[0-9a-f]{8,}|[0-9a-f]{8}-[0-9a-f-]{27,}|(?=[A-Za-z0-9_-]{16,}$)(?=.*\d)[A-Za-z0-9_-]{16,})$/i;

/** Normalise a URL path into a route template: /api/items/123 → /api/items/:id. */
export function normalizePath(rawUrl: string): string {
  let pathname: string;
  try {
    pathname = new URL(rawUrl, "http://placeholder.invalid").pathname;
  } catch {
    pathname = rawUrl.split(/[?#]/)[0] ?? rawUrl;
  }
  const segs = pathname.split("/").map((seg) => (seg && PATH_SEG_ID_RE.test(seg) ? ":id" : seg));
  return segs.join("/") || "/";
}

export function requestSignature(req: Pick<RequestInfo, "method" | "url" | "status" | "failure">): string {
  const method = (req.method || "GET").toUpperCase();
  const status = req.status !== undefined ? String(req.status) : req.failure || "failed";
  return `${method} ${normalizePath(req.url)} ${status}`;
}

function frameKey(f: Frame | undefined): string {
  if (!f) return "";
  const file = f.file ? stripQuery(f.file) : "";
  return `${file}:${f.fn ?? ""}:${f.line ?? ""}`;
}

/** Stable 12-hex fingerprint. See Docs/Capture-and-Triage.md. */
export function fingerprintEvent(ev: Pick<ErrorEvent, "category" | "message" | "frames" | "source" | "request">): string {
  const primary = firstNonInternalFrame(ev.frames) ?? (ev.source ? { file: ev.source.url, line: ev.source.line, column: ev.source.column } : undefined);
  const key = [
    ev.category,
    normalizeVolatile(normalizeMessage(ev.message, 300)),
    frameKey(primary),
    ev.request ? requestSignature(ev.request) : "",
  ].join("|");
  return shortHash(key, 12);
}

/** Display-friendly source path: keep origin for cross-origin, path only for same-origin. */
export function displayLocation(file: string, pageUrl?: string): string {
  try {
    const f = new URL(file);
    if (pageUrl) {
      const p = new URL(pageUrl);
      if (p.origin === f.origin) return f.pathname;
    }
    return `${f.origin}${f.pathname}`;
  } catch {
    return file;
  }
}
