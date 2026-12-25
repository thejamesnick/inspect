// Inspect daemon: the one process per machine (~/.inspect + port) that owns the loopback
// bridge, the in-memory store, and one MCP Server per authenticated stdio proxy.
// See Docs/Decisions.md D-021 and Docs/Architecture-and-Data.md.
//
// CLI:
//   inspect-mcp daemon            run the daemon (normally spawned detached by a proxy)
//   inspect-mcp daemon status     print {running, reachable, port, pid} as JSON (never the token)
//   inspect-mcp daemon stop       SIGTERM the daemon recorded in bridge.json after verifying it

import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import WebSocket from "ws";
import { Bridge, loadOrCreateBridgeConfig, readBridgeConfig, type McpConn } from "./bridge.js";
import { Store } from "./store.js";
import { createInspectServer, SERVER_VERSION } from "./tools.js";

function debug(msg: string): void {
  if (process.env.INSPECT_DEBUG === "1") process.stderr.write(`[inspect-daemon] ${msg}\n`);
}

/** Adapts a bridge `role:"mcp"` connection to the MCP SDK Transport interface. */
class ConnTransport implements Transport {
  private handler: ((message: JSONRPCMessage, extra?: unknown) => void) | undefined;
  private queue: unknown[] = [];
  private closed = false;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  sessionId?: string;

  constructor(private readonly conn: McpConn) {
    conn.onRpc = (message) => {
      if (this.handler) {
        try {
          this.handler(message as JSONRPCMessage);
        } catch (err) {
          this.onerror?.(err instanceof Error ? err : new Error(String(err)));
        }
      } else if (this.queue.length < 100) {
        this.queue.push(message);
      }
    };
    conn.onClose = () => {
      if (this.closed) return;
      this.closed = true;
      this.onclose?.();
    };
  }

  get onmessage(): ((message: JSONRPCMessage, extra?: unknown) => void) | undefined {
    return this.handler;
  }

  set onmessage(fn: ((message: JSONRPCMessage, extra?: unknown) => void) | undefined) {
    this.handler = fn;
    if (fn) {
      const pending = this.queue;
      this.queue = [];
      for (const m of pending) {
        try {
          fn(m as JSONRPCMessage);
        } catch (err) {
          this.onerror?.(err instanceof Error ? err : new Error(String(err)));
        }
      }
    }
  }

  async start(): Promise<void> {
    // Bridge already authenticated and delivered the connection.
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if (this.closed) return;
    this.conn.send(message);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.conn.close();
  }
}

/**
 * Check whether an Inspect daemon is listening on `port` and accepts `token`.
 * Connects as a `role:"mcp"` proxy, waits for `mcp-ready`, then disconnects.
 */
export function probeDaemon(port: number, token: string, timeoutMs = 900): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.terminate();
      } catch {
        // ignore
      }
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    ws.once("open", () => {
      try {
        ws.send(
          JSON.stringify({
            v: 1,
            type: "hello",
            token,
            role: "mcp",
            extensionVersion: "0.1.0-probe",
            browser: { name: "InspectProbe", version: "1" },
            instanceId: "probe",
          }),
        );
      } catch {
        finish(false);
      }
    });
    ws.on("message", (data) => {
      try {
        const msg = JSON.parse(String(data)) as { type?: string };
        if (msg.type === "mcp-ready") finish(true);
        else if (msg.type === "error") finish(false);
      } catch {
        // ignore malformed
      }
    });
    ws.once("error", () => finish(false));
    ws.once("close", () => finish(false));
  });
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Run the daemon in the current process. Exits the process with a code when it cannot listen. */
export async function runDaemon(): Promise<void> {
  const cfg = loadOrCreateBridgeConfig();
  const store = new Store();
  let bridge: Bridge;
  bridge = new Bridge(store, cfg.port, cfg.token, {
    onMcpConnection: (conn) => {
      const transport = new ConnTransport(conn);
      const server = createInspectServer({ store, bridge, probes: false, sourceMaps: false, version: SERVER_VERSION });
      server.server.onclose = () => {
        try {
          void transport.close();
        } catch {
          // ignore
        }
      };
      server.connect(transport).catch((err) => {
        debug(`mcp connection failed: ${err instanceof Error ? err.message : String(err)}`);
        try {
          void transport.close();
        } catch {
          // ignore
        }
      });
    },
  });

  const state = await bridge.start();
  if (state !== "listening") {
    // Another Inspect daemon may have won the startup race; if so, we are not needed.
    if (await probeDaemon(cfg.port, cfg.token)) {
      debug(`daemon already running on 127.0.0.1:${cfg.port}; exiting`);
      process.exit(0);
    }
    process.stderr.write(
      `inspect daemon: could not bind 127.0.0.1:${cfg.port} (${state}); the port is in use by another process. Set INSPECT_BRIDGE_PORT to a free port or stop the other process.\n`,
    );
    process.exit(2);
  }
  debug(`daemon listening on 127.0.0.1:${cfg.port} pid ${process.pid}`);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await Promise.race([bridge.stop(), sleep(1500)]);
    } catch {
      // ignore
    }
  };
  process.on("SIGTERM", () => {
    void shutdown().finally(() => process.exit(0));
  });
  process.on("SIGINT", () => {
    void shutdown().finally(() => process.exit(0));
  });
}

export async function runDaemonStatusCli(): Promise<number> {
  const cfg = readBridgeConfig();
  if (!cfg) {
    process.stdout.write(`${JSON.stringify({ running: false, reachable: false, port: null, pid: null })}\n`);
    return 0;
  }
  const reachable = await probeDaemon(cfg.port, cfg.token);
  const alive = cfg.pid !== undefined ? isPidAlive(cfg.pid) : false;
  process.stdout.write(
    `${JSON.stringify({ running: alive && reachable, reachable, port: cfg.port, pid: cfg.pid ?? null })}\n`,
  );
  return 0;
}

export async function runDaemonStopCli(): Promise<number> {
  const cfg = readBridgeConfig();
  if (!cfg) {
    process.stdout.write("inspect daemon: not running (no bridge.json)\n");
    return 0;
  }
  const reachable = await probeDaemon(cfg.port, cfg.token);
  if (!reachable) {
    process.stdout.write(`inspect daemon: not reachable on 127.0.0.1:${cfg.port}; nothing to stop\n`);
    return 0;
  }
  if (cfg.pid === undefined || !isPidAlive(cfg.pid)) {
    process.stderr.write(
      `inspect daemon: reachable on 127.0.0.1:${cfg.port} but bridge.json has no live pid; refusing to signal anything else\n`,
    );
    return 1;
  }
  try {
    process.kill(cfg.pid, "SIGTERM");
  } catch (err) {
    process.stderr.write(`inspect daemon: could not signal pid ${cfg.pid}: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    await sleep(100);
    if (!isPidAlive(cfg.pid) || !(await probeDaemon(cfg.port, cfg.token, 300))) {
      process.stdout.write(`inspect daemon: stopped (pid ${cfg.pid})\n`);
      return 0;
    }
  }
  process.stderr.write(`inspect daemon: pid ${cfg.pid} did not stop within 4s\n`);
  return 1;
}
