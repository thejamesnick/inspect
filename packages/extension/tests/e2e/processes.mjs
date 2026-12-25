// Local processes for the E2E: browser lookup, fixture server, Inspect daemon and a recording WebSocket proxy.

import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { WebSocketServer, WebSocket as WsWebSocket } from "ws";
import { DAEMON_ENTRY, FIXTURE_ENTRY, sleep } from "./support.mjs";

export function freePort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("no port"));
        return;
      }
      const port = addr.port;
      srv.close(() => resolvePort(port));
    });
  });
}

export function findChrome() {
  if (process.env.INSPECT_E2E_CHROME) return process.env.INSPECT_E2E_CHROME;
  const branded = {
    chrome: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    edge: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  };
  const wanted = process.env.INSPECT_E2E_BROWSER;
  if (wanted) {
    if (!branded[wanted] || !existsSync(branded[wanted])) throw new Error("INSPECT_E2E_BROWSER must be chrome or edge, and installed");
    return branded[wanted];
  }
  const candidates = [];
  const cache = join(homedir(), "Library/Caches/ms-playwright");
  if (existsSync(cache)) {
    for (const dir of readdirSync(cache).filter((n) => n.startsWith("chromium-")).sort().reverse()) {
      candidates.push(
        join(cache, dir, "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
        join(cache, dir, "chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
        join(cache, dir, "chrome-mac/Chromium.app/Contents/MacOS/Chromium"),
        join(cache, dir, "chrome-linux64/chrome"),
        join(cache, dir, "chrome-linux/chrome"),
      );
    }
  }
  try {
    candidates.push(chromium.executablePath());
  } catch {
    // ignore missing default
  }
  const found = candidates.find((p) => p && existsSync(p));
  if (!found) throw new Error("No Chrome for Testing / Chromium binary found; set INSPECT_E2E_CHROME");
  return found;
}

export function startFixture(port, logs, entry = FIXTURE_ENTRY) {
  const proc = spawn(process.execPath, [entry], {
    env: { ...process.env, PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout.on("data", (d) => logs.push(String(d)));
  proc.stderr.on("data", (d) => logs.push(String(d)));
  return proc;
}

export function spawnDaemon(home, port, logs) {
  const proc = spawn(process.execPath, [DAEMON_ENTRY, "daemon"], {
    env: { ...process.env, INSPECT_HOME: home, INSPECT_BRIDGE_PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout.on("data", (d) => logs.push(String(d)));
  proc.stderr.on("data", (d) => logs.push(String(d)));
  return proc;
}

export async function stopProc(proc) {
  if (!proc || proc.exitCode !== null) return;
  const done = new Promise((res) => proc.once("exit", res));
  try {
    proc.kill("SIGTERM");
  } catch {
    return;
  }
  await Promise.race([done, sleep(2500)]);
  if (proc.exitCode === null) {
    try {
      proc.kill("SIGKILL");
    } catch {
      // ignore
    }
  }
}

/** Terminates WebSockets at the app layer and records every client→daemon frame in memory. */
export function startWsProxy(targetPort) {
  return new Promise((resolveProxy, reject) => {
    const frames = [];
    const upstreams = new Set();
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    wss.once("error", reject);
    wss.once("listening", () => {
      const addr = wss.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolveProxy({
        port,
        frames,
        close: () =>
          new Promise((res) => {
            for (const c of wss.clients) {
              try {
                c.terminate();
              } catch {
                // ignore
              }
            }
            for (const u of upstreams) {
              try {
                u.terminate();
              } catch {
                // ignore
              }
            }
            wss.close(() => res());
          }),
      });
    });
    wss.on("connection", (client) => {
      let upOpen = false;
      let upstreamClosed = false;
      let clientClosed = false;
      const queue = [];
      const upstream = new WsWebSocket(`ws://127.0.0.1:${targetPort}`);
      upstreams.add(upstream);
      client.on("error", () => {});
      upstream.on("error", () => {
        upOpen = false;
        if (!clientClosed) {
          try {
            client.close(1011, "upstream error");
          } catch {
            // ignore
          }
        }
      });
      client.on("message", (data, isBinary) => {
        // Every extension→daemon frame is text JSON; record exactly what was transmitted.
        frames.push(Buffer.isBuffer(data) ? data.toString("utf8") : String(data));
        if (upOpen && upstream.readyState === WsWebSocket.OPEN) upstream.send(data, { binary: isBinary });
        else queue.push([data, isBinary]);
      });
      upstream.on("open", () => {
        upOpen = true;
        for (const [d, b] of queue.splice(0)) upstream.send(d, { binary: b });
      });
      upstream.on("message", (data, isBinary) => {
        if (client.readyState === WsWebSocket.OPEN) client.send(data, { binary: isBinary });
      });
      client.on("close", () => {
        clientClosed = true;
        upstreams.delete(upstream);
        if (!upstreamClosed) {
          try {
            upstream.close();
          } catch {
            // ignore
          }
        }
      });
      upstream.on("close", () => {
        upstreamClosed = true;
        upstreams.delete(upstream);
        if (!clientClosed && client.readyState === WsWebSocket.OPEN) {
          try {
            client.close(1011, "upstream closed");
          } catch {
            // ignore
          }
        }
      });
    });
  });
}
