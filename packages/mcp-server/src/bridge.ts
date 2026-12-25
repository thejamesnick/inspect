// Loopback WebSocket bridge for the Inspect daemon. Protocol v1.
// Serves three authenticated client roles:
//   - "extension" (default): browser capture + replay injector
//   - "mcp": stdio MCP proxy relay (JSON-RPC over the same loopback socket)
// See Docs/Architecture-and-Data.md and Docs/Decisions.md (D-021).

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import type { Breadcrumb, ErrorEvent, SecurityFinding, Session } from "@inspect/core";
import { loadAllowlist, saveUserAllowlist } from "./allowlist.js";
import type { Store } from "./store.js";

export function inspectHome(): string {
  return process.env.INSPECT_HOME || join(homedir(), ".inspect");
}

export interface BridgeConfig {
  port: number;
  token: string;
  file: string;
}

export interface BridgeFileConfig extends BridgeConfig {
  pid?: number;
  startedAt?: string;
}

function envPort(): number | undefined {
  const n = Number(process.env.INSPECT_BRIDGE_PORT);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

function ensureHome(): string {
  const home = inspectHome();
  if (!existsSync(home)) mkdirSync(home, { recursive: true, mode: 0o700 });
  try {
    chmodSync(home, 0o700);
  } catch {
    // best effort on platforms without chmod
  }
  return home;
}

function writeJson0600(file: string, data: unknown, flag: "w" | "wx" = "w"): void {
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag });
  try {
    chmodSync(file, 0o600);
  } catch {
    // best effort on platforms without chmod
  }
}

interface ParsedBridgeFile {
  port?: number;
  token?: string;
  pid?: number;
  startedAt?: string;
}

/** Read the persisted bridge config without creating or modifying anything. Returns null if missing/corrupt. */
export function readBridgeConfig(portOverride?: number): BridgeFileConfig | null {
  const file = join(inspectHome(), "bridge.json");
  if (!existsSync(file)) return null;
  let parsed: ParsedBridgeFile;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8")) as ParsedBridgeFile;
  } catch {
    return null;
  }
  if (typeof parsed.token !== "string" || parsed.token.length < 24) return null;
  const port = portOverride ?? envPort() ?? (Number.isInteger(parsed.port) && parsed.port! > 0 ? parsed.port! : 43190);
  return {
    port,
    token: parsed.token,
    file,
    ...(typeof parsed.pid === "number" ? { pid: parsed.pid } : {}),
    ...(typeof parsed.startedAt === "string" ? { startedAt: parsed.startedAt } : {}),
  };
}

/**
 * Load the persisted token or create one atomically. Safe under a startup race between
 * several stdio proxies and daemons sharing one INSPECT_HOME: the first exclusive create
 * wins and everyone else re-reads the same token.
 *
 * Never writes `pid`/`startedAt` — only the daemon that actually bound the port does that
 * (via `writeBridgeMeta`), so losers cannot leave a stale pid behind.
 */
export function loadOrCreateBridgeConfig(portOverride?: number): BridgeConfig {
  const home = ensureHome();
  const file = join(home, "bridge.json");
  const reset = process.env.INSPECT_RESET_TOKEN === "1";

  const read = (): ParsedBridgeFile | null => {
    if (!existsSync(file)) return null;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as ParsedBridgeFile;
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  };

  const existing = read();
  const tokenOk = typeof existing?.token === "string" && existing.token.length >= 24;
  if (tokenOk && !reset) {
    const port = portOverride ?? envPort() ?? existing?.port ?? 43190;
    if (existing?.port === port) return { port, token: existing!.token!, file };
    // Port changed (INSPECT_BRIDGE_PORT): keep the token, update the port.
    writeJson0600(file, { port, token: existing!.token });
    return { port, token: existing!.token!, file };
  }

  // Missing, corrupt or reset: create exclusively so concurrent starters converge on one token.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const got = reset ? null : read();
    if (got && typeof got.token === "string" && got.token.length >= 24) {
      const port = portOverride ?? envPort() ?? got.port ?? 43190;
      if (got.port !== port) writeJson0600(file, { port, token: got.token });
      return { port, token: got.token, file };
    }
    const token = randomBytes(24).toString("hex");
    if (reset) {
      const port = portOverride ?? envPort() ?? existing?.port ?? 43190;
      writeJson0600(file, { port, token });
      delete process.env.INSPECT_RESET_TOKEN;
      return { port, token, file };
    }
    const port = portOverride ?? envPort() ?? 43190;
    try {
      writeJson0600(file, { port, token }, "wx");
      return { port, token, file };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      // Someone else created it first; loop and re-read.
    }
  }
  // Last resort: re-read; if still unusable, fail clearly.
  const final = read();
  if (final && typeof final.token === "string" && final.token.length >= 24) {
    const port = portOverride ?? envPort() ?? final.port ?? 43190;
    return { port, token: final.token, file };
  }
  throw new Error(`Could not create or read bridge config at ${file}`);
}

/** Record the running daemon's identity in bridge.json (mode 0600). Called only after a successful bind. */
export function writeBridgeMeta(port: number, token: string, pid: number = process.pid): void {
  const home = ensureHome();
  const file = join(home, "bridge.json");
  const tmp = `${file}.${process.pid}.tmp`;
  writeJson0600(tmp, { port, token, pid, startedAt: new Date().toISOString() });
  try {
    renameSync(tmp, file);
  } catch {
    writeJson0600(file, { port, token, pid, startedAt: new Date().toISOString() });
  }
  try {
    chmodSync(file, 0o600);
  } catch {
    // best effort
  }
}

export type BridgeState = "listening" | "port-in-use" | "disabled";

/** Server-side view of one authenticated `role:"mcp"` proxy connection. */
export interface McpConn {
  send(message: unknown): void;
  close(): void;
  onRpc?: (message: unknown) => void;
  onClose?: () => void;
}

interface ConnState {
  authed: boolean;
  role?: "extension" | "mcp";
  helloDeadline?: NodeJS.Timeout;
  mcp?: McpConn;
}

function tokenMatches(expected: string, given: string): boolean {
  if (typeof given !== "string" || !given) return false;
  const a = createHash("sha256").update(expected).digest();
  const b = createHash("sha256").update(given).digest();
  return a.length === b.length && timingSafeEqual(a, b);
}

export class Bridge {
  state: BridgeState = "disabled";
  extensionConnected = false;
  everAuthenticated = false;
  extensionInfo: { version?: string; browser?: string; instanceId?: string } | undefined;
  private wss: WebSocketServer | undefined;
  private sockets = new Set<WebSocket>();
  private extensionSockets = new Set<WebSocket>();
  private mcpSockets = new Set<WebSocket>();

  constructor(
    private readonly store: Store,
    readonly port: number,
    private readonly token: string,
    private readonly opts: { onMcpConnection?: (conn: McpConn) => void } = {},
  ) {}

  get mcpClientCount(): number {
    return this.mcpSockets.size;
  }

  start(): Promise<BridgeState> {
    return new Promise((resolve) => {
      let settled = false;
      const done = (s: BridgeState) => {
        if (settled) return;
        settled = true;
        this.state = s;
        if (s === "listening") {
          try {
            writeBridgeMeta(this.port, this.token);
          } catch {
            // bridge.json may be unwritable; serving still works with the in-memory token
          }
        }
        resolve(s);
      };
      try {
        const wss = new WebSocketServer({ host: "127.0.0.1", port: this.port, maxPayload: 256 * 1024 });
        this.wss = wss;
        wss.on("listening", () => done("listening"));
        wss.on("error", (err: NodeJS.ErrnoException) => {
          if (err.code === "EADDRINUSE") this.state = "port-in-use";
          else this.state = "disabled";
          done(this.state);
        });
        wss.on("connection", (ws, req) => this.onConnection(ws, req.headers.origin));
      } catch {
        done("disabled");
      }
    });
  }

  private onConnection(ws: WebSocket, origin: string | undefined): void {
    if (origin && /^https?:\/\//i.test(origin)) {
      ws.close(1008, "web origins are not allowed");
      return;
    }
    const st: ConnState = { authed: false };
    this.sockets.add(ws);
    st.helloDeadline = setTimeout(() => {
      if (!st.authed) ws.close(1008, "hello timeout");
    }, 2000);
    ws.on("message", (data) => this.onMessage(ws, st, data.toString()));
    ws.on("close", () => {
      if (st.helloDeadline) clearTimeout(st.helloDeadline);
      this.sockets.delete(ws);
      this.extensionSockets.delete(ws);
      this.mcpSockets.delete(ws);
      const wasMcp = st.role === "mcp";
      st.authed = false;
      st.role = undefined;
      this.extensionConnected = this.extensionSockets.size > 0;
      if (wasMcp) {
        const conn = st.mcp;
        st.mcp = undefined;
        try {
          conn?.onClose?.();
        } catch {
          // ignore
        }
      }
    });
    ws.on("error", () => {
      /* closed by close handler */
    });
  }

  private send(ws: WebSocket, msg: Record<string, unknown>): void {
    try {
      if (ws.readyState === 1) ws.send(JSON.stringify({ v: 1, ...msg }));
    } catch {
      // ignore send failures
    }
  }

  private onMessage(ws: WebSocket, st: ConnState, text: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return; // ignore malformed JSON
    }
    if (!msg || typeof msg !== "object" || msg.v !== 1 || typeof msg.type !== "string") return;

    if (msg.type === "hello") {
      if (st.authed) return; // one hello per connection
      if (!tokenMatches(this.token, String(msg.token ?? ""))) {
        this.send(ws, { type: "error", code: "AUTH_FAILED", message: "invalid token" });
        ws.close(1008, "invalid token");
        return;
      }
      st.authed = true;
      if (st.helloDeadline) clearTimeout(st.helloDeadline);

      if (msg.role === "mcp") {
        // Internal proxy/probe connections do not count as a paired extension.
        st.role = "mcp";
        this.mcpSockets.add(ws);
        const conn: McpConn = {
          send: (message) => this.send(ws, { type: "mcp", message }),
          close: () => {
            try {
              ws.close(1000, "mcp connection closed");
            } catch {
              // ignore
            }
          },
        };
        st.mcp = conn;
        this.send(ws, { type: "mcp-ready", serverVersion: "0.1.0", protocol: 1 });
        try {
          this.opts.onMcpConnection?.(conn);
        } catch {
          try {
            ws.close(1011, "mcp handler failed");
          } catch {
            // ignore
          }
        }
        return;
      }

      st.role = "extension";
      this.everAuthenticated = true;
      this.extensionSockets.add(ws);
      const browser = msg.browser as { name?: string; version?: string } | undefined;
      this.extensionInfo = {
        version: typeof msg.extensionVersion === "string" ? msg.extensionVersion : undefined,
        browser: browser ? `${browser.name ?? "?"} ${browser.version ?? ""}`.trim() : undefined,
        instanceId: typeof msg.instanceId === "string" ? msg.instanceId : undefined,
      };
      this.extensionConnected = true;
      this.send(ws, { type: "welcome", serverVersion: "0.1.0", protocol: 1, capture: true });
      return;
    }

    if (!st.authed) return;

    if (st.role === "mcp") {
      if (msg.type === "mcp" && msg.message !== undefined) {
        try {
          st.mcp?.onRpc?.(msg.message);
        } catch {
          // handler errors are the daemon's concern; never echo payloads
        }
      }
      return;
    }

    if (msg.type === "session" && msg.session && typeof msg.session === "object") {
      const s = msg.session as Partial<Session> & { id?: string };
      if (typeof s.id === "string" && s.id) {
        const stSession = this.store.upsertSession({ ...s, id: s.id, bridgeConnected: true });
        this.send(ws, { type: "ack", sessionId: stSession.session.id, kind: "session" });
      }
      return;
    }

    if (msg.type === "events" && typeof msg.sessionId === "string") {
      const sessionId = msg.sessionId;
      // Ensure the session exists even if no `session` message arrived first.
      if (!this.store.getSession(sessionId)) this.store.upsertSession({ id: sessionId, bridgeConnected: true });
      const ev = msg.events;
      let payload: { errors?: ErrorEvent[]; breadcrumbs?: Breadcrumb[]; findings?: SecurityFinding[]; sessionPatch?: Partial<Session> };
      if (Array.isArray(ev)) payload = { errors: ev as ErrorEvent[] };
      else if (ev && typeof ev === "object") payload = ev as typeof payload;
      else payload = {};
      const res = this.store.ingest(sessionId, payload);
      this.send(ws, { type: "ack", sessionId, seq: res.seq });
      return;
    }

    if (msg.type === "clear" && typeof msg.sessionId === "string") {
      const scope = msg.scope === "errors" || msg.scope === "findings" ? msg.scope : "all";
      this.store.clear(msg.sessionId, scope);
      this.send(ws, { type: "ack", sessionId: msg.sessionId, kind: "clear" });
      return;
    }

    // Allowlist view/edit for the authenticated extension options page (D-024).
    // Only the extension role reaches this point; role:"mcp" returned earlier.
    if (msg.type === "allowlist.get" || msg.type === "allowlist.set") {
      if (typeof msg.requestId !== "number" || !Number.isFinite(msg.requestId)) return;
      const requestId = msg.requestId;
      try {
        const allowlist = msg.type === "allowlist.set" ? saveUserAllowlist(msg.entries) : { ok: true as const, allowlist: loadAllowlist() };
        if (!allowlist.ok) {
          this.send(ws, { type: "allowlist", requestId, ok: false, error: allowlist.error });
          return;
        }
        this.send(ws, {
          type: "allowlist",
          requestId,
          ok: true,
          entries: allowlist.allowlist.userEntries,
          defaults: allowlist.allowlist.defaults,
          effective: allowlist.allowlist.entries,
        });
      } catch {
        this.send(ws, { type: "allowlist", requestId, ok: false, error: "allowlist request failed" });
      }
      return;
    }

    if (msg.type === "pong") return;
  }

  async stop(): Promise<void> {
    for (const ws of Array.from(this.sockets)) {
      try {
        ws.close(1001, "server stopping");
      } catch {
        // ignore
      }
    }
    this.sockets.clear();
    this.extensionSockets.clear();
    this.mcpSockets.clear();
    this.extensionConnected = false;
    const wss = this.wss;
    this.wss = undefined;
    if (wss) {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
    this.state = "disabled";
  }
}
