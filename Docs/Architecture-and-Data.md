# Architecture and Data

## System shape

```
┌────────────────────────── Browser (Chromium) ──────────────────────────┐
│  Web page                                                               │
│   ├─ MAIN-world content script (document_start)                          │
│   │    hooks console, window.onerror, unhandledrejection, fetch/XHR,     │
│   │    CSP violations; records breadcrumbs; captures responses/headers   │
│   └─ Isolated-world relay + service worker                               │
│        runs @inspect/core observed rules & redaction, queues events,     │
│        reconnects, forwards to bridge                                    │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ WebSocket, 127.0.0.1:43190, token handshake
┌───────────────────────────────▼─────────────────────────────────────────┐
│  Inspect daemon (detached Node 24 process, one per ~/.inspect + port)    │
│   ├─ Bridge server (loopback WS, protocol v1)                            │
│   ├─ Store (in-memory ring buffers, sessions, groups, findings)          │
│   ├─ @inspect/core (normalise, group, rank, correlate, rules, format)    │
│   ├─ Probe runner (allowlist, GET/HEAD, rate limit) — Phase 4            │
│   └─ One MCP Server (tools) per authenticated proxy connection           │
└───────────────────────────────▲─────────────────────────────────────────┘
                                │ loopback WS, token, role:"mcp" (JSON-RPC relay)
        ┌───────────────────────┼────────────────────────┐
        │                       │                        │
┌───────┴─────────┐   ┌─────────┴────────┐   ┌───────────┴──────────┐
│ inspect-mcp     │   │ inspect-mcp      │   │ inspect-mcp replay   │
│ stdio proxy     │   │ stdio proxy      │   │ (fake extension)     │
│ (OpenCode dir 1)│   │ (OpenCode dir N) │   │                      │
└───────┬─────────┘   └─────────┬────────┘   └──────────────────────┘
        │ MCP stdio             │ MCP stdio
        └───────────┬───────────┘
              OpenCode agent (one local MCP server per open directory)
                                │
                    fallback: Copy report → paste in chat
```

OpenCode 2.6.6 starts a local MCP server per open directory and does not pool servers that negotiate `2025-11-25`, so the process OpenCode launches is a thin proxy; the first proxy ensures a single detached daemon exists (D-021). Design choices: see `Decisions.md` (D-010 … D-021).

## Packages

| Package | Runtime | Responsibility |
| --- | --- | --- |
| `packages/core` (`@inspect/core`) | Browser + Node (pure) | Types, redaction, normalisation, fingerprint, grouping, ranking, hints, observed security rules, report formatter, probe result interpretation. No globals, no I/O. |
| `packages/mcp-server` (`@inspect/mcp-server`) | Node 24 (stdio proxy + detached daemon) | Store, bridge, MCP tools, probe runner (network I/O lives only here), replay injector, daemon launcher |
| `packages/extension` | Chromium MV3, TypeScript, React UI | Page hooks, breadcrumbs, observed-rule runner, bridge client, React side panel/settings, badge |
| `fixtures/broken-app` | Node http server + static page | Planted errors, failed requests, fake exposures, fallback `events.jsonl` |

Dependency direction: extension → core; mcp-server → core. Core depends on nothing runtime-wise (small pure helpers inlined). This keeps the grouping/redaction logic single-sourced.

## Data flow (error)

1. Page script calls `console.error(...)` / throws / a fetch returns 500.
2. MAIN-world hook serialises a `RawErrorEvent` (kind, message, stack, request meta, page URL, timestamp, `navId`, breadcrumb ids). Stack/message are captured raw *in the page only for transport*; sensitive request parts are masked in the page before sending (Authorization/Cookie headers never leave the page; bodies truncated & redacted).
3. Isolated relay/service worker wraps it in an `EventBatch` and sends over WS.
4. Server store passes events through core normaliser → `ErrorEvent`, then group/fingerprint update, correlation against breadcrumbs and nearby network events, security observed rules on any attached response/header/body text.
5. `wait_for_errors` waiters resolve; store updated; MCP tool responses render the triaged report on demand from the store (report is always derived, never stale).

## Data model

Timestamps ISO-8601 UTC strings. IDs: `sessionId` = `<browserInstanceId>:<tabId>:<originHash6>` (browserInstanceId random per extension install/session; tabId from `chrome.tabs`; short hash of the http(s) origin — one session per tab and origin, D-025); event `id` = monotonic seq within session (`<sessionId>#<seq>`).

```ts
type Session = {
  id: string;
  title: string;
  url: string;
  startedAt: string;
  updatedAt: string;
  navCount: number;
  userAgent: string;
  captureEnabled: boolean;
  extensionVersion: string;
  bridgeConnected: boolean;
};

type Frame = { fn?: string; file?: string; line?: number; column?: number; mapped?: boolean; original?: { file: string; line: number; column?: number } };

type RequestInfo = {
  method: string;
  url: string;                 // redacted (credentials & sensitive query params masked)
  status?: number;             // absent when network failed
  statusText?: string;
  durationMs?: number;
  resourceType?: "fetch" | "xhr" | "script" | "stylesheet" | "image" | "font" | "document" | "other";
  failure?: "network" | "timeout" | "aborted" | "cors" | "csp" | string;
  contentType?: string;
  requestBodyPreview?: string; // ≤ 2 KB, redacted
  responseBodyPreview?: string;// ≤ 2 KB, redacted
  responseHeaders?: Record<string,string>;  // safe allowlist only
  setCookieFlags?: string[];               // parsed flags only, never cookie values
  cors?: { allowOrigin?: string; allowCredentials?: boolean };
  sameOrigin: boolean;
};

type Breadcrumb =
  | { id: string; ts: string; type: "navigation"; url: string; navId: number }
  | { id: string; ts: string; type: "click"; selector: string; label?: string /* ≤ 80 chars, redacted */; navId: number }
  | { id: string; ts: string; type: "submit"; selector: string; navId: number }
  | { id: string; ts: string; type: "request"; method: string; url: string; status?: number; navId: number }
  | { id: string; ts: string; type: "route"; from?: string; to: string; navId: number };

type ErrorCategory = "exception" | "rejection" | "console" | "network" | "csp";

type ErrorEvent = {
  id: string; sessionId: string; seq: number; ts: string; navId: number;
  category: ErrorCategory;
  level: "error" | "warning" | "info";
  message: string;                  // ≤ 2 KB
  frames?: Frame[];                 // ≤ 20
  source?: { url: string; line?: number; column?: number };
  request?: RequestInfo;
  pageUrl: string;
  breadcrumbIds: string[];
};

type Severity = "critical" | "high" | "medium" | "low" | "info";

type ErrorGroup = {
  id: string;                       // fingerprint, 12 hex
  sessionId: string;
  fingerprint: string;
  category: ErrorCategory;
  severity: Severity;               // computed, never critical for plain errors
  title: string;                    // normalised message, ≤ 160 chars
  message: string;                  // representative full message
  count: number;
  firstSeen: string; lastSeen: string;
  primaryLocation?: { file: string; line?: number; column?: number; mapped: boolean };
  request?: Pick<RequestInfo, "method"|"url"|"status"|"failure"|"durationMs">;
  sampleEventIds: string[];         // ≤ 3
  occurrenceEventIds: string[];     // ≤ 300
  relatedGroupIds: string[];        // correlated by breadcrumbs/time
  noise: boolean;
  noiseReason?: string;
  hint?: string;                    // labelled heuristic text
  navIds: number[];
};
```

Security types are defined in `Security-Checks.md`; report shapes in `Error-Report-Format.md`.

## Store

In-memory inside the Inspect daemon process (shared by every OpenCode workspace proxy).

- Sessions: max 20, evict least-recently-updated idle session when full.
- Per session: events ring buffer 500, breadcrumbs 200, findings 200; group occurrences ≤ 300 (count keeps incrementing beyond).
- Subscribers: `wait_for_errors` registers a waiter resolved on any store mutation for the session (or all), with timeout.
- Clear: `clear_errors`/extension Clear empties error events & groups (and findings unless `scope:"errors"`) for the session, keeps session alive, bumps `clearedAt`; waiter semantics defined in `MCP-Contract.md`.
- No disk persistence in v0. Stopping the daemon drops everything. `~/.inspect/bridge.json` holds `{port, token, pid, startedAt}` (mode 0600); `pid`/`startedAt` are written only by the daemon that successfully bound the port.

## Bridge protocol v1 (extension / replay / MCP proxy ↔ daemon)

WebSocket on `127.0.0.1:43190` (override `INSPECT_BRIDGE_PORT`). Token from `~/.inspect/bridge.json` (persisted, reused across restarts; `INSPECT_RESET_TOKEN=1` regenerates). Server rejects: missing/wrong token, non-JSON, unknown `v`, any `Origin` header that is a web origin (`http(s)://` page cannot connect).

Client → server:
- `{v:1, type:"hello", token, role?: "extension"|"mcp", extensionVersion, browser:{name, version}, instanceId}` — `role` defaults to `"extension"` (extension and replay). `role:"mcp"` is the internal relay used by stdio proxies; it does not count as the extension connection.
- `{v:1, type:"session", session: Session}`
- `{v:1, type:"events", sessionId, events: ErrorEvent[] | {errors: ErrorEvent[], breadcrumbs: Breadcrumb[], findings: SecurityFinding[], sessionPatch?: Partial<Session>}}` — extension sends already-redacted events; server re-validates length caps and redaction invariants.
- `{v:1, type:"clear", sessionId, scope:"all"|"errors"|"findings"}`
- `{v:1, type:"pong"}`
- `{v:1, type:"allowlist.get", requestId}` — only on `role:"extension"` connections; asks the daemon for the current allowlist view (D-024).
- `{v:1, type:"allowlist.set", requestId, entries: string[]}` — only on `role:"extension"` connections; replaces the **user entries** in `~/.inspect/allowlist.json` (the daemon validates every entry with the same parser as `allowlist.json` and writes atomically, mode 0600). Built-in loopback defaults are fixed and can never be removed. Invalid entries are rejected without echoing them.
- `{v:1, type:"mcp", message: <JSON-RPC message>}` — only for `role:"mcp"` connections; relayed to/from the MCP `Server` instance owned by the daemon for that connection.

Server → client:
- `{v:1, type:"welcome", serverVersion, protocol:1, capture: true}`
- `{v:1, type:"mcp-ready"}` — reply to an `role:"mcp"` hello instead of `welcome`.
- `{v:1, type:"ack", sessionId, seq}`  (seq = last stored event seq)
- `{v:1, type:"clear", sessionId, scope}`
- `{v:1, type:"allowlist", requestId, ok: true, entries, defaults, effective}` — reply to `allowlist.get`/`allowlist.set` on success (`entries` = user entries, `effective` = defaults + user entries).
- `{v:1, type:"allowlist", requestId, ok: false, error}` — reply on failure (never includes the submitted entries).
- `{v:1, type:"ping"}`
- `{v:1, type:"error", code, message}`
- `{v:1, type:"mcp", message: <JSON-RPC message>}` — only on `role:"mcp"` connections.

Rules: batches ≤ 50 events / ≤ 256 KB; frames over limit dropped with error; unknown fields ignored; server never echoes raw payloads in error messages. Extension queues up to 500 events in memory while bridge is down and flushes on reconnect (bounded, oldest dropped). Allowlist edits are a user action from the extension options page only; the agent-facing MCP role has no allowlist write message or tool.

## Lifecycle and failure modes

- **OpenCode launches `inspect-mcp`** (stdio proxy) via `type:"local"` config once per open directory. The proxy tries `bridge.json` → token hello as `role:"mcp"`. If no daemon answers, it spawns `inspect-mcp daemon` detached (stdio ignored) and retries for a few seconds. If it still cannot connect, it exits non-zero with a stderr error.
- **Daemon startup race** → several proxies may spawn daemons at once. Token creation is exclusive-create so all processes converge on the same token; only the daemon that binds the port rewrites `bridge.json` with its pid. Losers see `EADDRINUSE`, verify that the listener is an Inspect daemon, and exit 0. If the port is held by something else, the daemon exits 2 and proxies report that the port is in use by an unknown process.
- **Daemon stops / is killed** → its sockets close, proxies exit so OpenCode shows the server as disconnected; the extension reconnects with backoff (1s → 15s max) and shows "Inspect isn’t running" in the panel; store is lost. OpenCode reloads/restarts the proxy, which starts a fresh daemon.
- **`inspect-mcp token`** (`pnpm pair`) starts the daemon if needed and copies the token to the clipboard; it never prints it (D-030).
- **`inspect-mcp daemon status`** reports `{running, reachable, port, pid}` (never the token). **`inspect-mcp daemon stop`** sends SIGTERM to the pid from `bridge.json` and waits for the port to close.
- **No extension connected** → `status` explains it; replay injector still works for tests.
- **Multiple OpenCode directories** → each stdio proxy relays to the same daemon, so every workspace and the extension see one shared store.
- **One daemon per `INSPECT_HOME` + port** → a second daemon for the same home never binds; separate homes/ports (tests) can run independently.
- **Page navigation** → same session, `navId++`; breadcrumbs and events tagged; report shows latest `url` plus nav count.
- **Extension disabled for site** → no hooks active; existing session data stays until cleared.

## Probe runner (Node only, Phase 4)

Lives in `mcp-server` because it needs network I/O. Inputs: origin + probe ids + session context (observed requests). Enforces allowlist, safe methods, rate limits, redirect policy, and returns `SecurityFinding[]` (mode `probed`). Details and limits in `Security-Checks.md`.

## Loopback-only enforcement

- All sockets bind `127.0.0.1` (and `::1` only if needed), never `0.0.0.0`.
- Probe HTTP client has no proxy support; requests only to allowlisted origins; DNS-rebinding guard rejects origins resolving to loopback aliases other than allowlisted hostnames.
- No other network calls exist in the codebase; CI/test grep for `fetch(`/`http` imports outside allowed modules is part of review.
