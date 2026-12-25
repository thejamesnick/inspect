// User-action breadcrumbs: clicks, submits and SPA route changes.

import { redactUrl } from "@inspect/core";
import type { HookContext } from "./context.js";
import { labelFor, selectorFor } from "./dom.js";

export function hookActions(ctx: HookContext): void {
  const { addBreadcrumb, pageUrl, post } = ctx;

  // ---- clicks and submits (passive, capture phase) ----

  window.addEventListener(
    "click",
    (e: MouseEvent) => {
      try {
        if (!ctx.active) return;
        const t = e.target as Element | null;
        if (!t || t.nodeType !== 1) return;
        const el = (t.closest("button, a, [role=button], input[type=submit], input[type=button], summary") as Element | null) ?? t;
        addBreadcrumb({ type: "click", selector: selectorFor(el), label: labelFor(el) });
      } catch {
        // ignore
      }
    },
    true,
  );

  window.addEventListener(
    "submit",
    (e: Event) => {
      try {
        if (!ctx.active) return;
        const t = e.target as Element | null;
        if (!t || t.nodeType !== 1) return;
        addBreadcrumb({ type: "submit", selector: selectorFor(t) });
      } catch {
        // ignore
      }
    },
    true,
  );

  // ---- SPA route changes ----

  let lastRoute = location.href;
  function routeChanged(): void {
    try {
      if (!ctx.active) return;
      const to = location.href;
      if (to === lastRoute) return;
      const from = lastRoute;
      lastRoute = to;
      addBreadcrumb({ type: "route", from: redactUrl(from), to: redactUrl(to) });
      post({ kind: "route", url: pageUrl() });
    } catch {
      // ignore
    }
  }

  for (const method of ["pushState", "replaceState"] as const) {
    const orig = history[method];
    history[method] = function (this: History, ...args: Parameters<History["pushState"]>): void {
      const result = orig.apply(this, args);
      try {
        routeChanged();
      } catch {
        // ignore
      }
      return result;
    } as History[typeof method];
  }
  window.addEventListener("popstate", () => routeChanged());
  window.addEventListener("hashchange", () => routeChanged());
}
