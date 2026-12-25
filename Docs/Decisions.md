# Decisions and Open Questions

Status labels: **Accepted** = build this; **Exploratory** = sketched, not part of the committed build until the maintainer promotes it.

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
`packages/core` (pure TS), `packages/mcp-server` (Node), `packages/extension` (Chromium MV3, TS compiled to JS, React/TypeScript popup and options, bundled locally — see D-022; no remote assets). Tests: vitest. MCP: official `@modelcontextprotocol/sdk`. Rationale: one language, shared core between extension and server; Node 24.21 + pnpm 12 already installed; Chrome and Edge installed locally.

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

### D-022 — React from day one for the extension UI (accepted 25 Dec 2026)
The popup and options page use React, TypeScript and local CSS, built into the extension via esbuild. This supersedes the plain-HTML/TypeScript UI portion of D-010; the pure TypeScript core, Node.js daemon/MCP server and Chromium MV3 architecture remain unchanged. Keep capture hooks, relay, transport, redaction and security rules independent of React. Use typed runtime messages and component boundaries; no remote scripts, fonts, eval or CDN assets. Test UI behavior, disconnect and error states, and masked findings. Do not introduce Node/Go duplication for v0; reconsider Go only for a measured distribution or performance need.

### D-023 — Controlled Break mode (accepted follow-on; 25 Dec 2026)
Add deliberate, repeatable failure simulation for authorized isolated development fixtures, separate from live passive capture. Start with localhost synthetic cases and fixed scenarios; no real mutations, arbitrary exploit attempts or expanded production access. Break is after existing live-loop and v0 safety gates. See Break-Mode.md and Tech-Stack-and-Engineering-Plan.md.

### D-024 — Allowlist edits travel over the authenticated bridge, user entries only (accepted 25 Dec 2026)
The options page is the user-facing way to add or remove origins in `~/.inspect/allowlist.json` (D-016). The service worker sends `allowlist.get`/`allowlist.set` to the daemon over the token-authenticated loopback WebSocket as `role:"extension"`; the daemon validates every entry with the same parser used when loading `allowlist.json`, writes the user list atomically (0600) and returns the view. Built-in loopback defaults stay fixed. The `role:"mcp"` connection and all MCP tools have no allowlist write path, and web pages cannot reach the bridge. With the daemon offline the options page shows the allowlist as unavailable rather than silently editing a disconnected copy.

### D-025 — One capture session per tab and origin (accepted 25 Dec 2026)
A tab that navigates to a different origin starts a separate session (`<browserInstanceId>:<tabId>:<originHash6>`) instead of appending the new site's events and findings to the previous site's session. Returning to an origin resumes that origin's session for the tab. The popup only shows data whose session origin matches the tab's current origin, while still allowing existing data to be viewed and cleared after capture is turned off for the same site. Rationale: copy/clear and MCP summaries must stay scoped to one site; mixing two origins in one session made findings from site A appear under site B.

### D-026 — Navigation numbering survives service-worker restarts (accepted 25 Dec 2026)
MV3 may stop the service worker at any time while the daemon keeps the session. The worker therefore stores the last page-load id and navigation number per session in `chrome.storage.session` (memory-only, cleared on browser exit or extension reload, removed when the tab closes). Without it a restarted worker numbered navigations from 1 again, and `get_errors` hid new errors as belonging to an old page load. No URLs, errors or findings are stored there; the popup's local mirror still starts empty after a worker restart.

### D-027 — Code files stay at or under 500 lines (accepted 25 Dec 2026)
Hand-written source, test and style files are split by responsibility so each stays readable and editable. Entry points keep their names and re-export or wire the modules: `core/src/security.ts` → `security/`, `mcp-server/src/tools.ts` → `tools/`, `extension/src/background.ts` → `background/`, `extension/src/page-hook.ts` → `page-hook/`, `extension/tests/e2e.mjs` → `e2e/`. `.oxlintrc.json` enforces the limit (`max-lines`) and undefined names (`no-undef`) for TS/JS; CSS is checked by hand. Generated files (`pnpm-lock.yaml`, `dist/`) are exempt.

### D-028 — Side panel, Tailwind and local fonts (accepted 25 Dec 2026)
**Side panel instead of popup** (opening behaviour superseded by D-029)**.** The maintainer asked for a sidebar that stays on the tab it was opened on. The toolbar icon opens `panel.html` for that tab and a second click closes it; other tabs show nothing until the icon is clicked there. The panel is disabled globally and enabled per tab (`chrome.sidePanel`, new `sidePanel` permission, no new host access or install warning). A visible panel always shows the active tab, because Edge can reuse the first tab's page when the panel is opened on a second one. Edge can also leave the panel hidden after a tab switch until the icon is clicked again.

**Content.** All errors and findings are listed (up to 50 rows each; counts and Copy all cover everything), each with the steps that led to it. One item can be copied on its own ("Copy this error"), using the same masked data and formatter as the full report. The "Run checks" button is gone until probes exist (Phase 4); the worker still refuses `inspect:run-checks` and allowlist enforcement is unchanged. Phase 4 must add the button back with its allowlist gate. Connection text says "Inspect is running", not "Connected to agent", because the extension cannot tell whether an agent is attached. Wording names no single agent.

**Styling.** Tailwind 4.3.5 is a pinned build-time dependency producing one static `ui.css`; no runtime, CDN or CSP change. Inter 5.3.2 and JetBrains Mono 5.3.1 (Fontsource packages, SIL OFL 1.1, Latin subset, 89 KB together) ship in `dist/fonts` with their licences. The build fails if the CSS references anything but those files. Supersedes the "local CSS" part of D-022.

### D-029 — Popup by default, sidebar on request (accepted 25 Dec 2026)
After trying D-028, the maintainer asked for the popup back as the default. The toolbar icon opens `popup.html`; its "Open as sidebar" button opens the same view as a side panel on that tab only, and "Close sidebar" switches it off for that tab. The choice is made each time and is not remembered. Both pages share one bundle and one view. The settings page has the same Inspect header bar, kept in view while scrolling.

### D-030 — `pnpm pair`, and preparing for open source (accepted 25 Dec 2026)
(`pnpm token` was the first name, but pnpm reserves it.) Finding the token inside a JSON file was the hardest part of setup. `inspect-mcp token` (`pnpm pair`) starts the daemon if needed and pipes the token to the system clipboard. It never prints it or puts it in a process argument; if no clipboard program works it names the file instead. Trade-off: clipboard history tools can keep a copy, as they could with a manual copy.

The project is being prepared for open source. The README is now a setup and usage guide; product scope stays in `Product-Requirements.md`. `LICENSE` is MIT. `zod` moved to 4.x to clear GHSA-mrhx-c7xc-m3w5.

## Exploratory (not committed)

### D-020 — API Workbench sketch lives in `Docs/API-Workbench.md`
Observe/replay/send/save API requests from extension + MCP (a lightweight Postman alternative riding the real browser session). Not in the roadmap, TODO, or MCP contract until the maintainer explicitly promotes it. Guardrails already sketched there (allowlist, `allowMutation` for POST/PUT/PATCH/DELETE, env-file templating) must be kept if promoted.

## Resolved questions (defaults locked 25 Dec 2026)

| # | Question | Resolution |
| --- | --- | --- |
| Q1 | Primary browser | Chromium MV3; test Chrome first, then Edge |
| Q2 | Capture scope | Opt-in per site (D-018) |
| Q3 | Error surface | Localhost dev servers + deployed sites owned by the user; header/CSP checks relaxed on loopback unless "strict localhost" enabled |
| Q4 | MCP wiring | Global OpenCode config (`--global`), server name `inspect` |
| Q5 | Pairing UX | Paste token from `~/.inspect/bridge.json` once (D-013) |
| Q6 | Agent-initiated probes | Allowed on allowlisted origins, rate-limited; findings marked `probed` (D-016) |

## Superseded

- **D-011** (one process hosting stdio MCP + bridge) → replaced by **D-021** (shared daemon + stdio proxies) after OpenCode was observed spawning one local MCP server per open directory.
