// Replay injector: feeds a recorded JSONL capture through the same loopback bridge
// path the extension uses. Findings are computed here with @inspect/core rules from
// recorded HTTP responses / text, so raw fixture secrets never go over the wire.
//
// Usage: inspect-mcp replay <file.jsonl> [--port N] [--no-scan]
// See fixtures/broken-app/events.jsonl.

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import WebSocket from "ws";
import {
  scanResponse,
  scanText,
  scanTransport,
  isLoopbackUrl,
  type Breadcrumb,
  type ErrorEvent,
  type SecurityFinding,
  type Session,
} from "@inspect/core";
import { inspectHome } from "./bridge.js";
import { ensureDaemon } from "./proxy.js";

export const REPLAY_SALT = "inspect-replay-salt-v1";

export type ReplayRecord =
  | { kind: "session"; session: Partial<Session> & { id: string } }
  | { kind: "breadcrumb"; breadcrumb: Breadcrumb }
  | { kind: "event"; event: Partial<ErrorEvent> & { category: ErrorEvent["category"]; message: string } }
  | { kind: "delay"; ms: number }
  | {
      kind: "response";
      url: string;
      method?: string;
      status?: number;
      headers?: Record<string, string | string[]>;
      bodyText?: string;
      /** Path (relative to the replay file) of a recorded body to scan. */
      bodyFile?: string;
      contentType?: string;
      ts: string;
      navId?: number;
    }
  | {
      kind: "text";
      url: string;
      bodyText?: string;
      bodyFile?: string;
      location?: SecurityFinding["where"]["location"];
      field?: string;
      requestMethod?: string;
      ts: string;
    }
  | { kind: "transport"; pageUrl: string; requestUrl: string; ts: string };

export interface ParsedReplay {
  sessionId?: string;
  session?: Partial<Session> & { id: string };
  breadcrumbs: Breadcrumb[];
  errors: ErrorEvent[];
  findings: SecurityFinding[];
  delays: Array<{ afterIndex: number; ms: number }>;
  recordCount: number;
}

/** Parse a JSONL replay file into bridge payloads. Findings are scanned with core rules. */
export function parseReplay(text: string, opts: { salt?: string; scan?: boolean; baseDir?: string } = {}): ParsedReplay {
  const salt = opts.salt ?? REPLAY_SALT;
  const scan = opts.scan !== false;
  const baseDir = opts.baseDir ?? process.cwd();
  const readBody = (inline: string | undefined, file: string | undefined): string | undefined => {
    if (inline !== undefined) return inline;
    if (file === undefined) return undefined;
    try {
      return readFileSync(resolve(baseDir, file), "utf8");
    } catch {
      throw new Error(`replay bodyFile not found: ${file}`);
    }
  };
  const out: ParsedReplay = { breadcrumbs: [], errors: [], findings: [], delays: [], recordCount: 0 };
  const seenFindingIds = new Set<string>();
  let sessionId = "";
  let sessionUrl = "";
  const addFindings = (findings: SecurityFinding[]) => {
    for (const f of findings) {
      if (seenFindingIds.has(f.id)) continue;
      seenFindingIds.add(f.id);
      out.findings.push(f);
    }
  };
  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) continue;
    let rec: ReplayRecord;
    try {
      rec = JSON.parse(line) as ReplayRecord;
    } catch {
      throw new Error(`invalid JSON line in replay file: ${line.slice(0, 60)}`);
    }
    out.recordCount += 1;
    switch (rec.kind) {
      case "session": {
        out.session = rec.session;
        sessionId = rec.session.id;
        sessionUrl = rec.session.url ?? "";
        break;
      }
      case "breadcrumb": {
        out.breadcrumbs.push(rec.breadcrumb);
        if (rec.breadcrumb.type === "navigation" && !sessionUrl) sessionUrl = rec.breadcrumb.url;
        break;
      }
      case "event": {
        const ev = rec.event;
        sessionId = sessionId || ev.sessionId || out.session?.id || "replay:1";
        const idx = out.errors.length + 1;
        out.errors.push({
          id: `${sessionId}#r${idx}`,
          sessionId,
          seq: idx,
          ts: ev.ts ?? new Date().toISOString(),
          navId: ev.navId ?? 1,
          category: ev.category,
          level: ev.level ?? "error",
          message: ev.message,
          frames: ev.frames,
          source: ev.source,
          request: ev.request ? { ...ev.request, url: ev.request.url } : undefined,
          pageUrl: ev.pageUrl ?? sessionUrl ?? "about:blank",
          breadcrumbIds: ev.breadcrumbIds ?? [],
        });
        break;
      }
      case "delay": {
        out.delays.push({ afterIndex: out.recordCount, ms: Math.max(0, Math.min(Number(rec.ms) || 0, 10000)) });
        break;
      }
      case "response": {
        if (!scan) break;
        const origin = safeOrigin(rec.url);
        sessionId = sessionId || out.session?.id || "replay:1";
        addFindings(
          scanResponse({
            sessionId,
            url: rec.url,
            method: rec.method,
            status: rec.status,
            headers: rec.headers,
            bodyText: readBody(rec.bodyText, rec.bodyFile),
            contentType: rec.contentType,
            isLoopback: isLoopbackUrl(rec.url),
            ts: rec.ts,
            salt,
          }).map((f) => ({ ...f, where: { ...f.where, origin, ...(rec.navId !== undefined ? {} : {}) } })),
        );
        break;
      }
      case "text": {
        if (!scan) break;
        sessionId = sessionId || out.session?.id || "replay:1";
        const origin = safeOrigin(rec.url);
        addFindings(
          scanText(readBody(rec.bodyText, rec.bodyFile) ?? "", {
            sessionId,
            url: rec.url,
            origin,
            location: rec.location ?? "script",
            field: rec.field,
            requestMethod: rec.requestMethod,
            isLoopback: isLoopbackUrl(rec.url),
            ts: rec.ts,
            salt,
          }),
        );
        break;
      }
      case "transport": {
        if (!scan) break;
        sessionId = sessionId || out.session?.id || "replay:1";
        addFindings(scanTransport({ sessionId, pageUrl: rec.pageUrl, requestUrl: rec.requestUrl, ts: rec.ts, salt }));
        break;
      }
      default:
        // Unknown record kind: ignore for forward compatibility.
        break;
    }
  }
  out.sessionId = sessionId || undefined;
  return out;
}

function safeOrigin(rawUrl: string): string {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return "";
  }
}

export interface ReplayConnectionOptions {
  port?: number;
  token?: string;
  /** Override bridge config loading (tests). */
  configFile?: string;
}

interface BridgeConfigLike {
  port: number;
  token: string;
}

export function readBridgeConfigForReplay(opts: ReplayConnectionOptions = {}): BridgeConfigLike {
  if (opts.token) return { port: opts.port ?? 43190, token: opts.token };
  const file = opts.configFile ?? `${inspectHome()}/bridge.json`;
  if (!existsSync(file)) {
    throw new Error(`No bridge config at ${file}. Start the Inspect MCP server once (it creates ~/.inspect/bridge.json), then retry.`);
  }
  let parsed: { port?: number; token?: string };
  try {
    parsed = JSON.parse(readFileSync(file, "utf8")) as { port?: number; token?: string };
  } catch {
    throw new Error(`Bridge config at ${file} is not valid JSON.`);
  }
  if (!parsed.token) throw new Error(`Bridge config at ${file} has no token. Restart the Inspect MCP server.`);
  return { port: opts.port ?? (Number(process.env.INSPECT_BRIDGE_PORT) || parsed.port || 43190), token: parsed.token };
}

/** Send replay payloads through the loopback bridge as if they came from the extension. */
export async function replayOverBridge(
  replay: ParsedReplay,
  opts: ReplayConnectionOptions & { onProgress?: (msg: string) => void } = {},
): Promise<{ sessionId: string; events: number; breadcrumbs: number; findings: number }> {
  const cfg = readBridgeConfigForReplay(opts);
  if (!replay.sessionId) throw new Error("Replay file has no session or events; nothing to replay.");
  const sessionId = replay.sessionId;
  const ws = new WebSocket(`ws://127.0.0.1:${cfg.port}`);
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`Timed out connecting to bridge at 127.0.0.1:${cfg.port}. Is the Inspect MCP server running?`)), 5000);
    ws.once("open", () => {
      clearTimeout(t);
      resolve();
    });
    ws.once("error", (err) => {
      clearTimeout(t);
      reject(new Error(`Could not connect to bridge at 127.0.0.1:${cfg.port}: ${err.message}. Is the Inspect MCP server running?`));
    });
  });

  const inbox: Array<Record<string, unknown>> = [];
  let welcomeResolve: ((m: Record<string, unknown>) => void) | undefined;
  ws.on("message", (data) => {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(String(data)) as Record<string, unknown>;
    } catch {
      return;
    }
    inbox.push(msg);
    if (msg.type === "welcome" || msg.type === "error") welcomeResolve?.(msg);
  });

  const send = (msg: Record<string, unknown>) => {
    ws.send(JSON.stringify({ v: 1, ...msg }));
  };

  // hello + await welcome/error
  const welcome = new Promise<Record<string, unknown>>((resolve) => {
    welcomeResolve = resolve;
    send({
      type: "hello",
      token: cfg.token,
      extensionVersion: "0.1.0-replay",
      browser: { name: "ReplayInjector", version: "1" },
      instanceId: "replay",
    });
  });
  const helloReply = await Promise.race([
    welcome,
    new Promise<Record<string, unknown>>((resolve) => setTimeout(() => resolve({ type: "error", code: "TIMEOUT", message: "no welcome from bridge" }), 3000)),
  ]);
  if (helloReply.type !== "welcome") {
    ws.close();
    throw new Error(`Bridge rejected replay hello: ${String(helloReply.code ?? "ERROR")} ${String(helloReply.message ?? "")}`.trim());
  }

  let events = 0;
  let breadcrumbs = 0;
  let findings = 0;

  if (replay.session) {
    send({ type: "session", session: { startedAt: new Date().toISOString(), captureEnabled: true, ...replay.session, id: sessionId } });
    const ack = await waitForAck(ws, inbox, (m) => m.type === "ack" && m.kind === "session");
    if (!ack) throw new Error("Bridge did not acknowledge session");
  }

  // Breadcrumbs first so events referencing them resolve.
  if (replay.breadcrumbs.length) {
    const res = await sendBatch(ws, inbox, sessionId, { breadcrumbs: replay.breadcrumbs });
    if (!res) throw new Error("Bridge did not acknowledge breadcrumbs");
    breadcrumbs += replay.breadcrumbs.length;
  }
  if (replay.errors.length) {
    const res = await sendBatch(ws, inbox, sessionId, { errors: replay.errors });
    if (!res) throw new Error("Bridge did not acknowledge events");
    events += replay.errors.length;
  }
  if (replay.findings.length) {
    const res = await sendBatch(ws, inbox, sessionId, { findings: replay.findings });
    if (!res) throw new Error("Bridge did not acknowledge findings");
    findings += replay.findings.length;
  }
  opts.onProgress?.(`replayed session ${sessionId}: ${events} events, ${breadcrumbs} breadcrumbs, ${findings} findings`);
  ws.close();
  await new Promise<void>((resolve) => {
    ws.once("close", () => resolve());
    setTimeout(resolve, 500);
  });
  return { sessionId, events, breadcrumbs, findings };
}

function waitForAck(ws: WebSocket, inbox: Array<Record<string, unknown>>, match: (m: Record<string, unknown>) => boolean, timeoutMs = 4000): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const check = () => {
      const idx = inbox.findIndex(match);
      if (idx >= 0) {
        const [m] = inbox.splice(idx, 1);
        cleanup();
        resolve(m ?? null);
        return true;
      }
      return false;
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve(null);
    }, timeoutMs);
    const onMsg = () => check();
    const cleanup = () => {
      clearTimeout(timer);
      ws.off("message", onMsg);
    };
    if (check()) return;
    ws.on("message", onMsg);
    ws.once("close", () => {
      cleanup();
      resolve(null);
    });
  });
}

async function sendBatch(
  ws: WebSocket,
  inbox: Array<Record<string, unknown>>,
  sessionId: string,
  payload: { errors?: ErrorEvent[]; breadcrumbs?: Breadcrumb[]; findings?: SecurityFinding[] },
): Promise<Record<string, unknown> | null> {
  const p = waitForAck(ws, inbox, (m) => m.type === "ack" && (m.sessionId === sessionId || m.kind === undefined));
  ws.send(JSON.stringify({ v: 1, type: "events", sessionId, events: payload }));
  return p;
}

/** CLI entry: `inspect-mcp replay <file.jsonl>`. Prints only safe summary lines. */
export async function runReplayCli(argv: string[]): Promise<number> {
  const args = argv.filter((a) => !a.startsWith("--"));
  const flags = new Set(argv.filter((a) => a.startsWith("--")));
  const portFlag = argv.find((a) => a.startsWith("--port="));
  const file = args[0];
  if (!file) {
    process.stderr.write("Usage: inspect-mcp replay <file.jsonl> [--port=N] [--no-scan]\n");
    return 2;
  }
  if (!existsSync(file)) {
    process.stderr.write(`Replay file not found: ${file}\n`);
    return 2;
  }
  const text = readFileSync(file, "utf8");
  const replay = parseReplay(text, { scan: !flags.has("--no-scan"), baseDir: dirname(resolve(file)) });
  const port = portFlag ? Number(portFlag.split("=")[1]) : undefined;
  try {
    if (port === undefined) {
      // Make sure the shared daemon is up (spawns it if needed), then inject through its bridge.
      const conn = await ensureDaemon();
      await new Promise<void>((resolve) => {
        const done = () => resolve();
        conn.ws.once("close", done);
        conn.ws.close();
        setTimeout(done, 250);
      });
    }
    const res = await replayOverBridge(replay, { port, onProgress: (m) => process.stdout.write(`${m}\n`) });
    return res.sessionId ? 0 : 1;
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}
