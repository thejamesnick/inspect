// Storage writes: only values matching a secret rule are passed to the relay for masking.

import { isLoopbackUrl, redactUrl, scanText } from "@inspect/core";
import type { HookContext } from "./context.js";

export function hookStorage(ctx: HookContext): void {
  const { post } = ctx;

  // ---- storage writes: only values matching a secret rule leave the page ----

  try {
    const proto = Storage.prototype;
    const origSetItem = proto.setItem;
    proto.setItem = function (this: Storage, key: string, value: string): void {
      try {
        if (ctx.active && typeof value === "string" && value.length <= 64 * 1024) {
          const which = this === window.localStorage ? "localStorage" : this === window.sessionStorage ? "sessionStorage" : "localStorage";
          const probe = scanText(value, {
            sessionId: "",
            url: redactUrl(location.origin + location.pathname),
            origin: location.origin,
            location: "storage",
            field: `${which}.${String(key)}`,
            isLoopback: isLoopbackUrl(location.href),
            ts: new Date().toISOString(),
          });
          if (probe.length > 0) {
            post({ kind: "scan-storage", key: String(key), value, storage: which, ts: new Date().toISOString() });
          }
        }
      } catch {
        // ignore
      }
      return origSetItem.call(this, key, value);
    };
  } catch {
    // Storage may be unavailable in sandboxed frames.
  }
}
