// MAIN-world page hook (document_start, only on sites where capture is enabled).
// Wraps console.error/warn, window error events, unhandledrejection, fetch, XHR,
// history navigation, click/submit listeners, CSP violations and storage writes.
// Everything posted to the isolated relay is already redacted in the page:
// Authorization/Cookie headers are never serialised, URL credentials and sensitive
// query params are masked, bodies are truncated and redacted, and raw secret-shaped
// values are scrubbed. See Docs/Capture-and-Triage.md and Docs/Security-and-Privacy.md.
// Each hook lives in ./page-hook/; installation order below is significant.

import { createHookContext } from "./page-hook/context.js";
import { hookActions } from "./page-hook/actions.js";
import { hookErrors } from "./page-hook/errors.js";
import { hookFetch } from "./page-hook/fetch.js";
import { hookStorage } from "./page-hook/storage.js";
import { hookXhr } from "./page-hook/xhr.js";

const W = window as unknown as { __inspectPageHook?: boolean };

if (!W.__inspectPageHook) {
  W.__inspectPageHook = true;
  install();
}

function install(): void {
  const ctx = createHookContext();

  // Announce the page load before any page script runs.
  ctx.post({ kind: "page-load", url: ctx.pageUrl(), title: document.title || "", userAgent: navigator.userAgent, ts: ctx.nowIso() });

  hookErrors(ctx);
  hookActions(ctx);
  hookFetch(ctx);
  hookXhr(ctx);
  hookStorage(ctx);

  // ---- relay → page control messages (control is scoped to this installed hook) ----

  window.addEventListener("message", (e: MessageEvent) => {
    if (e.source !== window) return;
    const d = e.data as { __inspect?: boolean; dir?: string; kind?: string } | null;
    if (!d || d.__inspect !== true || d.dir !== "to-page") return;
    if (d.kind === "stop") ctx.active = false;
    else if (d.kind === "start") ctx.active = true;
  });
}
