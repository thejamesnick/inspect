// Wraps XMLHttpRequest: request breadcrumbs, failures, non-2xx responses and response scanning.

import { redactBodyPreview, redactUrl } from "@inspect/core";
import type { HookContext } from "./context.js";
import { pickSafeHeadersFromXhr, safeXhrText, shouldScanResponse } from "./response.js";

export function hookXhr(ctx: HookContext): void {
  const { absUrl, addBreadcrumb, emitEvent, nowIso, pathOf, post, sameOrigin } = ctx;

  // ---- XMLHttpRequest ----

  const XHR = XMLHttpRequest.prototype;
  const origOpen = XHR.open;
  const origSend = XHR.send;
  XHR.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]): void {
    try {
      (this as unknown as { __inspect?: { method: string; url: string; started: number; ts: string } }).__inspect = {
        method: String(method || "GET").toUpperCase(),
        url: absUrl(String(url)),
        started: 0,
        ts: "",
      };
    } catch {
      // ignore
    }
    return (origOpen as (...a: unknown[]) => void).apply(this, [method, url, ...rest]);
  } as typeof XHR.open;

  XHR.send = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null): void {
    try {
      const meta = (this as unknown as { __inspect?: { method: string; url: string; started: number; ts: string } }).__inspect;
      if (meta && ctx.active) {
        meta.started = performance.now();
        meta.ts = nowIso();
        const redacted = redactUrl(meta.url);
        addBreadcrumb({ type: "request", method: meta.method, url: redacted });
        let reqBody: string | undefined;
        if (typeof body === "string") reqBody = body;
        else if (body instanceof URLSearchParams) reqBody = body.toString();
        else if (typeof FormData !== "undefined" && body instanceof FormData) reqBody = "[FormData]";
        // eslint-disable-next-line typescript/no-this-alias -- native XHR method needs `this` inside the loadend listener
        const xhr = this;
        xhr.addEventListener("loadend", () => {
          try {
            if (!ctx.active) return;
            const durationMs = Math.round(performance.now() - meta.started);
            const status = xhr.status;
            const contentType = xhr.getResponseHeader("content-type") || undefined;
            const safeHeaders = pickSafeHeadersFromXhr(xhr);
            const same = sameOrigin(meta.url);
            if (status === 0 || status >= 400) {
              const text = status !== 0 ? safeXhrText(xhr) : undefined;
              emitEvent({
                ts: meta.ts,
                category: "network",
                level: "error",
                message: status === 0 ? `${meta.method} ${pathOf(meta.url)} failed` : `${meta.method} ${pathOf(meta.url)} → ${status}`,
                request: {
                  method: meta.method,
                  url: redacted,
                  status: status || undefined,
                  statusText: xhr.statusText || undefined,
                  durationMs,
                  resourceType: "xhr",
                  failure: status === 0 ? "network" : undefined,
                  contentType,
                  requestBodyPreview: redactBodyPreview(reqBody, 2048),
                  responseBodyPreview: redactBodyPreview(text, 2048),
                  sameOrigin: same,
                },
              });
            }
            if (status !== 0 && shouldScanResponse(meta.url, status, contentType)) {
              const text = safeXhrText(xhr);
              if (text && text.length <= 5 * 1024 * 1024) {
                post({
                  kind: "scan-response",
                  url: redacted,
                  method: meta.method,
                  status,
                  headers: safeHeaders,
                  bodyText: text.slice(0, 64 * 1024),
                  contentType,
                  ts: meta.ts,
                });
              }
            }
          } catch {
            // ignore
          }
        });
      }
    } catch {
      // ignore
    }
    return origSend.apply(this, arguments as unknown as Parameters<typeof origSend>);
  };
}
