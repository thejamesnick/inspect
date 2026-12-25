// Wraps window.fetch: request breadcrumbs, failures, non-2xx responses and response scanning.

import { redactBodyPreview, redactUrl, type RequestInfo as InspectRequestInfo } from "@inspect/core";
import type { HookContext } from "./context.js";
import { pickSafeHeaders, shouldScanResponse } from "./response.js";

export function hookFetch(ctx: HookContext): void {
  const { absUrl, addBreadcrumb, emitEvent, nowIso, pathOf, post, sameOrigin } = ctx;

  // ---- fetch ----

  const origFetch = window.fetch;
  if (typeof origFetch === "function") {
    const wrappedFetch = function (this: Window, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const started = performance.now();
      const ts = nowIso();
      let url = "";
      let method = "GET";
      let reqBody: string | undefined;
      try {
        if (typeof input === "string") url = absUrl(input);
        else if (input instanceof URL) url = input.href;
        else if (typeof Request !== "undefined" && input instanceof Request) {
          url = absUrl(input.url);
          method = input.method || "GET";
        }
        if (init?.method) method = init.method;
        if (init?.body !== undefined && init?.body !== null) {
          if (typeof init.body === "string") reqBody = init.body;
          else if (init.body instanceof URLSearchParams) reqBody = init.body.toString();
          else if (typeof FormData !== "undefined" && init.body instanceof FormData) reqBody = "[FormData]";
          else reqBody = "[body]";
        }
      } catch {
        // ignore
      }
      method = String(method || "GET").toUpperCase();
      const redacted = redactUrl(url);
      if (url && ctx.active) addBreadcrumb({ type: "request", method, url: redacted });

      const callOrig = origFetch as (this: Window, input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
      const promise = callOrig.call(this, input, init);
      promise
        .then((res) => {
          try {
            if (!ctx.active) return;
            const durationMs = Math.round(performance.now() - started);
            const status = res.status;
            const contentType = res.headers.get("content-type") || undefined;
            const safeHeaders = pickSafeHeaders(res.headers);
            const same = sameOrigin(url);
            if (status >= 400) {
              const base: InspectRequestInfo = {
                method,
                url: redacted,
                status,
                statusText: res.statusText,
                durationMs,
                resourceType: "fetch",
                contentType,
                requestBodyPreview: redactBodyPreview(reqBody, 2048),
                sameOrigin: same,
              };
              res
                .clone()
                .text()
                .then((text) => {
                  try {
                    emitEvent({
                      ts,
                      category: "network",
                      level: "error",
                      message: `${method} ${pathOf(url)} → ${status}`,
                      request: { ...base, responseBodyPreview: redactBodyPreview(text, 2048) },
                    });
                  } catch {
                    // ignore
                  }
                })
                .catch(() => {
                  emitEvent({ ts, category: "network", level: "error", message: `${method} ${pathOf(url)} → ${status}`, request: base });
                });
            }
            if (shouldScanResponse(url, status, contentType)) {
              res
                .clone()
                .text()
                .then((text) => {
                  try {
                    if (ctx.active && text && text.length <= 5 * 1024 * 1024) {
                      post({
                        kind: "scan-response",
                        url: redacted,
                        method,
                        status,
                        headers: safeHeaders,
                        bodyText: text.slice(0, 64 * 1024),
                        contentType,
                        ts,
                      });
                    }
                  } catch {
                    // ignore
                  }
                })
                .catch(() => {});
            }
          } catch {
            // ignore
          }
        })
        .catch((err: unknown) => {
          try {
            if (!ctx.active) return;
            const durationMs = Math.round(performance.now() - started);
            const reason = err instanceof Error ? err.message : String(err);
            emitEvent({
              ts,
              category: "network",
              level: "error",
              message: `${method} ${pathOf(url)} failed: ${reason}`,
              request: {
                method,
                url: redacted,
                durationMs,
                resourceType: "fetch",
                failure: "network",
                requestBodyPreview: redactBodyPreview(reqBody, 2048),
                sameOrigin: sameOrigin(url),
              },
            });
          } catch {
            // ignore
          }
        });
      return promise;
    };
    window.fetch = wrappedFetch as typeof window.fetch;
  }
}
