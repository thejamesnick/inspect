// Thin stdio <-> daemon MCP proxy. This is what OpenCode launches (once per open directory).
// It holds no store and binds no port: it ensures one shared daemon exists, authenticates to it
// over the loopback bridge with role:"mcp", and relays MCP JSON-RPC messages verbatim.
// See Docs/Decisions.md D-021 and Docs/Architecture-and-Data.md.

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { readBridgeConfig } from "./bridge.js";

const DEFAULT_DAEMON_ENTRY = fileURLToPath(new URL("./index.js", import.meta.url));
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function debug(msg: string): void {
  if (process.env.INSPECT_DEBUG === "1") process.stderr.write(`[inspect-proxy] ${msg}\n`);
}

function connectOnce(port: number, token: string, timeoutMs = 900): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      ws.off("message", onMsg);
      ws.off("error", onErr);
      ws.off("close", onClose);
    };
    const succeed = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(ws);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        ws.terminate();
      } catch {
        // ignore
      }
      reject(err);
    };
    const timer = setTimeout(() => fail(new Error("timed out waiting for inspect daemon")), timeoutMs);
    const onMsg = (data: WebSocket.RawData) => {
      let msg: { type?: string; code?: string };
      try {
        msg = JSON.parse(String(data)) as { type?: string; code?: string };
      } catch {
        return;
      }
      if (msg.type === "mcp-ready") succeed();
      else if (msg.type === "error") fail(new Error(`daemon rejected proxy hello: ${String(msg.code ?? "ERROR")}`));
    };
    const onErr = (err: Error) => fail(err instanceof Error ? err : new Error(String(err)));
    const onClose = () => fail(new Error("daemon closed during handshake"));
    ws.on("message", onMsg);
    ws.on("error", onErr);
    ws.on("close", onClose);
    ws.once("open", () => {
      try {
        ws.send(
          JSON.stringify({
            v: 1,
            type: "hello",
            token,
            role: "mcp",
            extensionVersion: "0.1.0-proxy",
            browser: { name: "OpenCodeProxy", version: "1" },
            instanceId: "mcp-proxy",
          }),
        );
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
}

/** Spawn a detached daemon. Safe to call from several proxies at once (daemon startup is race-safe). */
export function spawnDaemon(portOverride?: number): void {
  const entry = process.env.INSPECT_DAEMON_ENTRY || DEFAULT_DAEMON_ENTRY;
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (portOverride !== undefined) env.INSPECT_BRIDGE_PORT = String(portOverride);
  try {
    const child = spawn(process.execPath, [entry, "daemon"], { detached: true, stdio: "ignore", env });
    child.on("error", () => {
      // surfaced by ensureDaemon timeout with a clearer message
    });
    child.unref();
  } catch {
    // surfaced by ensureDaemon timeout
  }
}

export interface DaemonConnection {
  ws: WebSocket;
  port: number;
}

/**
 * Connect to the running daemon, spawning one detached if nobody is listening yet.
 * Retries until `timeoutMs` so concurrent OpenCode directory servers converge on one daemon.
 * The resolved socket is already authenticated (mcp-ready received).
 */
export async function ensureDaemon(opts: { timeoutMs?: number; portOverride?: number; spawnIfMissing?: boolean } = {}): Promise<DaemonConnection> {
  const timeoutMs = opts.timeoutMs ?? 8000;
  const deadline = Date.now() + timeoutMs;
  let spawned = false;
  let lastErr: Error | undefined;
  while (Date.now() < deadline) {
    const cfg = readBridgeConfig(opts.portOverride);
    if (cfg) {
      const remaining = Math.max(300, Math.min(900, deadline - Date.now()));
      try {
        const ws = await connectOnce(cfg.port, cfg.token, remaining);
        return { ws, port: cfg.port };
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
      }
    }
    if (!spawned && opts.spawnIfMissing !== false) {
      spawned = true;
      spawnDaemon(opts.portOverride);
    }
    await sleep(100);
  }
  const port = opts.portOverride ?? (Number(process.env.INSPECT_BRIDGE_PORT) || 43190);
  throw new Error(
    `could not reach or start the Inspect daemon on 127.0.0.1:${port}${lastErr ? ` (${lastErr.message})` : ""}. ` +
      `Run "inspect-mcp daemon status" or free the port.`,
  );
}

/**
 * Default entrypoint mode: relay MCP stdio <-> daemon over loopback WebSocket.
 * stdout is reserved for JSON-RPC; diagnostics go to stderr.
 */
export async function runStdioProxy(): Promise<void> {
  let conn: DaemonConnection;
  try {
    conn = await ensureDaemon();
  } catch (err) {
    process.stderr.write(`inspect mcp: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
    return;
  }
  const { ws, port } = conn;
  debug(`connected to inspect daemon on 127.0.0.1:${port}`);

  let finished = false;
  const finish = (code: number) => {
    if (finished) return;
    finished = true;
    try {
      ws.close(1000, "proxy closing");
    } catch {
      // ignore
    }
    process.exit(code);
  };

  const sendRpc = (message: unknown): void => {
    if (ws.readyState !== 1) return;
    try {
      ws.send(JSON.stringify({ v: 1, type: "mcp", message }));
    } catch {
      // dropped; the daemon socket close path will end the proxy
    }
  };

  ws.on("message", (data) => {
    let msg: { type?: string; message?: unknown };
    try {
      msg = JSON.parse(String(data)) as { type?: string; message?: unknown };
    } catch {
      return;
    }
    if (msg.type === "mcp" && msg.message !== undefined) {
      process.stdout.write(`${JSON.stringify(msg.message)}\n`);
    }
  });
  ws.on("close", () => {
    debug("daemon connection closed");
    finish(1);
  });
  ws.on("error", () => {
    // close event follows
  });

  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buf += chunk;
    let idx: number;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, "");
      buf = buf.slice(idx + 1);
      if (!line.trim()) continue;
      try {
        sendRpc(JSON.parse(line));
      } catch {
        // Ignore malformed stdin lines; MCP clients send newline-delimited JSON.
      }
    }
  });
  process.stdin.on("end", () => finish(0));
  process.stdin.on("error", () => finish(0));
  process.stdout.on("error", () => finish(0));
  process.on("SIGINT", () => finish(0));
  process.on("SIGTERM", () => finish(0));
}
