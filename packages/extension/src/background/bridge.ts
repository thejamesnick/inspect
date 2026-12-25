// Bridge WebSocket client: connect/pair/reconnect, offline outbox, and allowlist requests (D-024).

import { DEFAULT_ALLOWLIST_ENTRIES, DEFAULT_BRIDGE_PORT, EXTENSION_VERSION, type AllowlistView } from "../lib/protocol.js";
import type { ConnectionView, WsState } from "../lib/ui-types.js";
import { browserInfoFromUA } from "../lib/util.js";
import { refreshAllBadges } from "./badge.js";
import { broadcastState } from "./state.js";
import { getInstanceId, getPort, getToken } from "./storage.js";

const outbox: Array<Record<string, unknown>> = [];

let ws: WebSocket | null = null;
let wsState: WsState = "unpaired";
let wsLastError: string | undefined;
let serverVersion: string | undefined;
let reconnectAttempt = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
/** Incremented whenever a new connection attempt supersedes older async attempts. */
let connectAttempt = 0;

let allowlistCache: AllowlistView | null = null;
let allowlistSeq = 0;
const allowlistWaiters = new Map<number, (res: { ok: boolean; error?: string; view?: AllowlistView }) => void>();

function setWsState(state: WsState, error?: string): void {
  if (wsState === state && wsLastError === error) return;
  wsState = state;
  wsLastError = error;
  broadcastState();
}

export function connectionView(): ConnectionView {
  return { state: wsState, lastError: wsLastError ?? null, serverVersion: serverVersion ?? null, port: 0 };
}

export function wsSend(msg: Record<string, unknown>): boolean {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify({ v: 1, ...msg }));
    return true;
  } catch {
    return false;
  }
}

export function sendFrame(frame: Record<string, unknown>): void {
  if (wsSend(frame)) return;
  outbox.push(frame);
  if (outbox.length > 500) outbox.splice(0, outbox.length - 500);
}

function flushOutbox(): void {
  while (outbox.length && ws && ws.readyState === WebSocket.OPEN) {
    const frame = outbox.shift()!;
    if (!wsSend(frame)) {
      outbox.unshift(frame);
      break;
    }
  }
}

function scheduleReconnect(): void {
  if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
  const delay = Math.min(15000, 1000 * Math.pow(2, Math.min(reconnectAttempt, 4)));
  reconnectAttempt++;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    void ensureConnected();
  }, delay);
}

export async function ensureConnected(): Promise<void> {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  if (wsState === "rejected") return;

  const attempt = ++connectAttempt;
  let token = "";
  let port = DEFAULT_BRIDGE_PORT;
  let instanceId = "";
  try {
    token = await getToken();
    if (attempt !== connectAttempt) return;
    if (!token) {
      setWsState("unpaired");
      return;
    }
    port = await getPort();
    instanceId = await getInstanceId();
  } catch {
    if (attempt !== connectAttempt) return;
    setWsState("unpaired");
    return;
  }
  if (attempt !== connectAttempt) return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

  setWsState("connecting");
  let sock: WebSocket;
  try {
    sock = new WebSocket(`ws://127.0.0.1:${port}`);
  } catch {
    setWsState("offline", "Agent bridge offline — open your coding agent to start Inspect");
    scheduleReconnect();
    return;
  }
  ws = sock;
  sock.onopen = () => {
    if (ws !== sock) {
      try {
        sock.close();
      } catch {
        // ignore
      }
      return;
    }
    try {
      sock.send(
        JSON.stringify({
          v: 1,
          type: "hello",
          token,
          role: "extension",
          extensionVersion: EXTENSION_VERSION,
          browser: browserInfoFromUA(navigator.userAgent),
          instanceId,
        }),
      );
    } catch {
      // close follows
    }
  };
  sock.onmessage = (ev: MessageEvent) => {
    if (ws !== sock) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "welcome") {
      serverVersion = typeof msg.serverVersion === "string" ? msg.serverVersion : undefined;
      reconnectAttempt = 0;
      setWsState("connected");
      flushOutbox();
      void requestAllowlist();
      void refreshAllBadges();
    } else if (msg.type === "ping") {
      wsSend({ type: "pong" });
    } else if (msg.type === "error") {
      if (msg.code === "AUTH_FAILED") {
        allowlistCache = null;
        setWsState("rejected", "Token rejected — run pnpm pair in the Inspect folder to copy the current one");
        try {
          sock.close();
        } catch {
          // ignore
        }
      }
    } else if (msg.type === "allowlist" && typeof msg.requestId === "number") {
      const waiter = allowlistWaiters.get(msg.requestId);
      if (!waiter) return;
      allowlistWaiters.delete(msg.requestId);
      if (msg.ok === true) {
        const view: AllowlistView = {
          entries: Array.isArray(msg.entries) ? msg.entries.filter((x): x is string => typeof x === "string").slice(0, 100) : [],
          defaults: Array.isArray(msg.defaults) ? msg.defaults.filter((x): x is string => typeof x === "string").slice(0, 10) : [...DEFAULT_ALLOWLIST_ENTRIES],
          effective: Array.isArray(msg.effective) ? msg.effective.filter((x): x is string => typeof x === "string").slice(0, 120) : [...DEFAULT_ALLOWLIST_ENTRIES],
        };
        allowlistCache = view;
        waiter({ ok: true, view });
      } else {
        waiter({ ok: false, error: typeof msg.error === "string" ? msg.error.slice(0, 200) : "allowlist update failed" });
      }
    }
  };
  sock.onclose = () => {
    if (ws !== sock) return;
    ws = null;
    allowlistCache = null;
    if (wsState === "rejected" || wsState === "unpaired") return;
    setWsState("offline", "Agent bridge offline — open your coding agent to start Inspect");
    scheduleReconnect();
  };
  sock.onerror = () => {
    // close event follows
  };
}

export function requestAllowlist(): Promise<{ ok: boolean; error?: string; view?: AllowlistView }> {
  return new Promise((resolve) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      resolve({ ok: false, error: "Agent bridge offline" });
      return;
    }
    const requestId = ++allowlistSeq;
    const timer = setTimeout(() => {
      allowlistWaiters.delete(requestId);
      resolve({ ok: false, error: "Timed out waiting for the Inspect daemon" });
    }, 2000);
    allowlistWaiters.set(requestId, (res) => {
      clearTimeout(timer);
      resolve(res);
    });
    if (!wsSend({ type: "allowlist.get", requestId })) {
      clearTimeout(timer);
      allowlistWaiters.delete(requestId);
      resolve({ ok: false, error: "Agent bridge offline" });
    }
  });
}

export function setAllowlist(entries: string[]): Promise<{ ok: boolean; error?: string; view?: AllowlistView }> {
  return new Promise((resolve) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      resolve({ ok: false, error: "Agent bridge offline — open your coding agent to start Inspect" });
      return;
    }
    const requestId = ++allowlistSeq;
    const timer = setTimeout(() => {
      allowlistWaiters.delete(requestId);
      resolve({ ok: false, error: "Timed out waiting for the Inspect daemon" });
    }, 2500);
    allowlistWaiters.set(requestId, (res) => {
      clearTimeout(timer);
      resolve(res);
    });
    if (!wsSend({ type: "allowlist.set", requestId, entries })) {
      clearTimeout(timer);
      allowlistWaiters.delete(requestId);
      resolve({ ok: false, error: "Agent bridge offline" });
    }
  });
}

export function resetConnection(): void {
  connectAttempt++;
  const old = ws;
  ws = null;
  try {
    old?.close();
  } catch {
    // ignore
  }
  if (reconnectTimer !== undefined) {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }
  reconnectAttempt = 0;
  serverVersion = undefined;
  allowlistCache = null;
  wsLastError = undefined;
  wsState = "offline";
  for (const [, waiter] of allowlistWaiters) waiter({ ok: false, error: "Connection reset" });
  allowlistWaiters.clear();
  void ensureConnected();
}

export async function resolveAllowlist(force = false): Promise<AllowlistView | null> {
  let allow = force ? null : allowlistCache;
  if (!allow && wsState === "connected") allow = (await requestAllowlist()).view ?? allowlistCache;
  return allow;
}
