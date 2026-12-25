# Decisions and Open Questions

Status labels: **Accepted** = build this; **Exploratory** = sketched, not part of the committed build until Nick promotes it.

## Accepted — product

### D-001 — MCP is the primary interface; copyable report is the fallback
The arrangement engine is transport-agnostic. MCP server is built before the extension UI polish. Copy report stays a first-class feature because it needs no running agent and is the easiest way to debug the formatter.

### D-002 — Two pillars from day one, two delivery speeds
Errors and exposure checks are both part of Inspect and share capture, redaction, store and report. Error loop lands first on real data; passive exposure rules land with the same engine; active probes land immediately after, behind allowlist enforcement.

### D-003 — Different severities exist for exposures vs errors
Errors use high/medium/low (+ hidden noise). Security findings use critical/high/medium/low/info, confidence, and mode (`observed`/`probed`). One report formatter renders both sections with distinct headings.

### D-004 — Never expose raw secrets
Raw captured values of detected secrets are discarded at rule time; only a mask, a salted SHA-256 fingerprint, value length and location are kept. Redaction runs before storage, not only at output.

### D-005 — Inspect is read-only toward the inspected app
No state-changing requests, no non-idempotent replays, no fuzzing/exploitation. Active probes: GET/HEAD only, allowlist only, rate-limited, no cross-origin redirect following.

### D-019 — Fix verification is evidence-based (locked 25 Dec 2026)
The error list is live, not a manual checklist. After a reload/navigation, groups not re-observed are reported as `resolved since reload` with counts; groups still firing remain. `clear_errors` is a round reset only (it never counts as proof a fix worked). `get_errors` includes a `delta` block: `{ sinceNav, resolved: [{id,title,severity}], remaining, newGroups }`. Reported in the markdown as `2 of 3 groups resolved since last reload · 1 remaining: [1] …`.

## Accepted — engineering defaults (locked 25 Dec 2026)

### D-010 — Tech stack: TypeScript pnpm workspace on Node 24
`packages/core` (pure TS), `packages/mcp-server` (Node), `packages/extension` (Chromium MV3, TS compiled to JS, plain HTML/CSS/TS popup — no framework, no remote assets). Tests: vitest. MCP: official `@modelcontextprotocol/sdk`. Rationale: one language, shared core between extension and server; Node 24.21 + pnpm 12 already installed; Chrome and Edge installed locally.

### D-011 — ~~One process: stdio MCP server that also hosts the loopback bridge~~
Superseded by D-021 on 25 Dec 2026. Kept for history: the original plan was one stdio process holding both the bridge and the store, with port-in-use as a documented limitation.

### D-012 — Extension target: Chromium MV3, test Chrome first then Edge
Works in Chromium browsers. Capture via a MAIN-world content script at `document_start` (wrapping console/error handlers/fetch/XHR) + an isolated-world relay + service worker forwarding to the bridge. Not DevTools-extension-only, so capture works whether or not DevTools is open.

### D-013 — Bridge pairing with a token persisted in `~/.inspect/bridge.json`
Server generates a random token on first run (file mode 0600, dir 0700), reuses it across restarts. The extension options page accepts the token once (paste) and stores it in `chrome.storage.local`. Web pages cannot complete the handshake (no token) and the server rejects web `Origin` headers.

### D-014 — Memory-only store in v0 with bounded buffers
20 sessions, 500 raw error events/session, 300 occurrences/group, 200 breadcrumbs/session, 200 findings/session, 8 KB body preview cap, 16 KB stack cap. Clearing on server stop is acceptable for v0. Snapshot-to-disk is post-MVP.

### D-015 — Error fingerprint = kind + normalised message + primary frame + request signature
Details in `Capture-and-Triage.md`. Same message from different files stays separate; identical events from the same place collapse.

### D-016 — Active probes: allowlist defaults to loopback only
Default allowlist: `http://localhost:*`, `http://127.0.0.1:*`, `http://[::1]:*`. Dev/staging origins must be added explicitly by the user in `~/.inspect/allowlist.json` or extension options. The agent cannot add entries. Agent may call `run_probes` itself for allowlisted origins (rate-limited, findings marked `probed`); user can also click "Run checks".

### D-017 — Tool naming: no `inspect_` prefix in the MCP server
Tools are named `status`, `get_errors`, … OpenCode exposes them as `inspect_status`, `inspect_get_errors` (and groups them under `tools.inspect.*` in Code Mode). Server name is `inspect`.

### D-018 — Capture is opt-in per site (locked 25 Dec 2026)
The extension only injects hooks on sites the user has enabled (toolbar icon click once per site, remembered in `chrome.storage.local`). Errors/breadcrumbs/exchanges are only captured on enabled sites; everything stays local.

### D-021 — Shared local daemon + thin stdio MCP proxies (locked 25 Dec 2026; supersedes D-011)
Observed in OpenCode 2.6.6: a local MCP server is launched **once per open directory** (5 processes for 5 open directories), and `pool: true` is ignored because the server negotiates MCP revision `2025-11-25` (the latest revision in `@modelcontextprotocol/sdk` 1.32.3), while pooling requires `2026-07-28`. With one process per directory, only one could bind the bridge port and the others served an empty store, so tool calls in a workspace often saw no sessions.

Fix: split ownership from the stdio frontends.
- **Daemon** (`inspect-mcp daemon`): one detached process per `~/.inspect`/port. Owns the loopback bridge (`127.0.0.1:43190`), the in-memory store, and one MCP `Server` instance per connected proxy. Binds the port, writes `bridge.json` with its own `pid` only after a successful bind, exits quietly if another Inspect daemon already owns the port. Stops on `inspect-mcp daemon stop` (SIGTERM) or reboot. No idle exit in v0.
- **Stdio proxy** (default `inspect-mcp`): what OpenCode launches per directory. Ensures a daemon exists (spawns it detached if needed, racing safely with other proxies), pairs with it over the same loopback WebSocket using the token from `bridge.json` with `role: "mcp"`, and relays MCP JSON-RPC between stdio and the daemon. The proxy holds no store and does not bind a port; if the daemon socket closes the proxy exits so OpenCode sees a disconnect instead of hanging.
- **Replay CLI** (`inspect-mcp replay …`): ensures the daemon is up, then injects through the bridge as before.

Consequences: all workspaces and the extension share one store while the daemon lives; the memory-only store now survives OpenCode restarts but is still lost when the daemon stops (`clear_errors`, not `status`, is the place to reset rounds). No new ports or unauthenticated channels: proxy↔daemon uses the same token-authenticated loopback WS. `protocol: "legacy"` is not needed — `opencode mcp list` showed `inspect connected` with the SDK's native `2025-11-25` negotiation.

## Exploratory (not committed)

### D-020 — API Workbench sketch lives in `Docs/API-Workbench.md`
Observe/replay/send/save API requests from extension + MCP (a lightweight Postman alternative riding the real browser session). Not in the roadmap, TODO, or MCP contract until Nick explicitly promotes it. Guardrails already sketched there (allowlist, `allowMutation` for POST/PUT/PATCH/DELETE, env-file templating) must be kept if promoted.

## Resolved questions (defaults locked 25 Dec 2026)

| # | Question | Resolution |
| --- | --- | --- |
| Q1 | Primary browser | Chromium MV3; test Chrome first, then Edge |
| Q2 | Capture scope | Opt-in per site (D-018) |
| Q3 | Error surface | Localhost dev servers + deployed sites owned by Nick; header/CSP checks relaxed on loopback unless "strict localhost" enabled |
| Q4 | MCP wiring | Global OpenCode config (`--global`), server name `inspect` |
| Q5 | Pairing UX | Paste token from `~/.inspect/bridge.json` once (D-013) |
| Q6 | Agent-initiated probes | Allowed on allowlisted origins, rate-limited; findings marked `probed` (D-016) |

## Superseded

- **D-011** (one process hosting stdio MCP + bridge) → replaced by **D-021** (shared daemon + stdio proxies) after OpenCode was observed spawning one local MCP server per open directory.
