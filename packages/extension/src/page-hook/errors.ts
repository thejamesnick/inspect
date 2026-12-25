// console.error/warn, uncaught exceptions, failed subresources, unhandled rejections and CSP violations.

import { parseStack, redactUrl, safeSerializeArg, type Frame, type RequestInfo as InspectRequestInfo } from "@inspect/core";
import type { HookContext } from "./context.js";

export function hookErrors(ctx: HookContext): void {
  const { emitEvent, sameOrigin } = ctx;

  // ---- console.error / console.warn ----

  for (const level of ["error", "warn"] as const) {
    const orig = console[level];
    console[level] = function (this: Console, ...args: unknown[]): void {
      try {
        if (ctx.active) {
          let frames: Frame[] | undefined;
          let source: { url: string; line?: number; column?: number } | undefined;
          const errArg = args.find((a) => a instanceof Error) as Error | undefined;
          if (errArg) {
            frames = parseStack(errArg.stack);
            const f = frames?.[0];
            if (f?.file) source = { url: f.file, line: f.line, column: f.column };
          }
          const message = args
            .map((a) => {
              if (a instanceof Error) return `${a.name}: ${a.message}`;
              if (typeof Element !== "undefined" && a instanceof Element) {
                const cls = (a.getAttribute("class") || "").trim().split(/\s+/).filter(Boolean)[0];
                return `${a.tagName.toLowerCase()}${a.id ? `#${a.id}` : ""}${cls ? `.${cls}` : ""}`;
              }
              return safeSerializeArg(a, 600);
            })
            .join(" ");
          emitEvent({ category: "console", level: level === "warn" ? "warning" : "error", message, frames, source });
        }
      } catch {
        // never break console
      }
      return orig.apply(this, args);
    };
  }

  // ---- uncaught exceptions and failed subresources ----

  window.addEventListener(
    "error",
    (e: globalThis.ErrorEvent) => {
      try {
        if (!ctx.active) return;
        if (e.target instanceof Element) {
          const target = e.target;
          const tag = target.tagName.toLowerCase();
          const url =
            (target as HTMLImageElement).src ||
            (target as HTMLScriptElement).src ||
            (target as HTMLLinkElement).href ||
            (target as HTMLIFrameElement).src ||
            "";
          if (!url) return;
          const resourceType: InspectRequestInfo["resourceType"] =
            tag === "img" ? "image" : tag === "script" ? "script" : tag === "link" ? "stylesheet" : tag === "iframe" ? "document" : "other";
          const redacted = redactUrl(url);
          emitEvent({
            category: "network",
            level: "error",
            message: `Failed to load ${tag} ${redacted}`,
            request: { method: "GET", url: redacted, resourceType, failure: "network", sameOrigin: sameOrigin(url) },
          });
          return;
        }
        const err = e.error as unknown;
        const message = e.message || (err instanceof Error ? `${err.name}: ${err.message}` : "Script error.");
        const frames = err instanceof Error ? parseStack(err.stack) : undefined;
        const source = e.filename ? { url: redactUrl(e.filename), line: e.lineno, column: e.colno } : undefined;
        emitEvent({ category: "exception", level: "error", message, frames, source });
      } catch {
        // ignore
      }
    },
    true,
  );

  // ---- unhandled promise rejections ----

  window.addEventListener("unhandledrejection", (e: PromiseRejectionEvent) => {
    try {
      if (!ctx.active) return;
      const reason = e.reason as unknown;
      let message: string;
      let frames: Frame[] | undefined;
      let source: { url: string; line?: number; column?: number } | undefined;
      if (reason instanceof Error) {
        message = `Uncaught (in promise) ${reason.name}: ${reason.message}`;
        frames = parseStack(reason.stack);
        const f = frames?.[0];
        if (f?.file) source = { url: f.file, line: f.line, column: f.column };
      } else {
        message = `Uncaught (in promise) ${safeSerializeArg(reason, 1000)}`;
      }
      emitEvent({ category: "rejection", level: "error", message, frames, source });
    } catch {
      // ignore
    }
  });

  // ---- CSP violations ----

  document.addEventListener("securitypolicyviolation", (e: SecurityPolicyViolationEvent) => {
    try {
      if (!ctx.active) return;
      const directive = e.effectiveDirective || e.violatedDirective || "unknown";
      const blocked = e.blockedURI || "";
      const message = `CSP violation: ${directive} blocked ${blocked}`;
      emitEvent({
        category: "csp",
        level: "error",
        message,
        source: e.sourceFile ? { url: e.sourceFile, line: e.lineNumber, column: e.columnNumber } : undefined,
      });
    } catch {
      // ignore
    }
  });
}
