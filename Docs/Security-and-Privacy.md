# Security and Privacy (of Inspect itself)

Inspect reads pages that may contain real secrets. It must be safer than the thing it inspects. This file is the threat model and the rules that follow from it.

## Trust boundary

Everything runs under the user's own account on one machine: browser extension, OpenCode-launched MCP server, `~/.inspect/`. Inspect itself has no telemetry or cloud backend; its local bridge stays on loopback. Explicitly authorized read-only probes may contact allowlisted origins on the user's behalf. A hosted coding agent receiving tool context may transmit it to its provider; do not expose sensitive captures to such an agent.

In scope threats:
- A web page trying to talk to the bridge or reading captured data.
- Inspect accidentally persisting, logging or forwarding raw secrets / tokens / PII to the agent or clipboard.
- The agent misusing probes (scanning things, mutating state, escaping the allowlist via redirects/DNS).
- A malicious or compromised dependency.
- Leftover data after Inspect is disabled/uninstalled.

Explicitly out of scope: a local attacker with the same user privileges (can read the token and memory), a compromised OS/browser, OpenCode itself being malicious.

## What is captured, where it goes, how long it lives

| Data | Where processed | Stored? | Retention |
| --- | --- | --- | --- |
| Error messages/stacks (≤ 2 KB / 16 KB) | page → relay → bridge → store | Yes (in memory) | Session ring buffer; gone on clear/server exit |
| Stack source URLs, page URL (query redacted) | same | Yes | same |
| Request method/URL/status/duration, redacted body previews ≤ 2 KB | masked in page; stored | Yes | same |
| Request/response headers | page: only safe allowlist leaves (content-type, cors, security headers, set-cookie **flags only**); Authorization/Cookie values never captured | Flags only | same |
| Breadcrumbs (selectors, labels ≤ 80 chars, routes) | page | Yes | 200 ring / session |
| Script/HTML text scanned for secrets | page/service worker → core rules | **No** — only findings (mask, hash, location) | Findings ring 200 |
| Raw secret match value | memory during rule evaluation only | **Never** | Discarded immediately; only mask + salted hash + length kept |
| Other localStorage/sessionStorage values | page; only values matching a secret rule leave, same masking | Findings only | same |
| Token for bridge | `~/.inspect/bridge.json` (0600) and `chrome.storage.local` | Yes | Until regenerated/uninstall |
| Captured screenshots / DOM / keystrokes | — | Never captured | — |

## Redaction pipeline (defence in depth)

1. **In the page** (before anything leaves): Authorization/Cookie headers never serialised; URL credentials (`user:pass@`) removed; sensitive query params (`token`, `key`, `secret`, `auth`, `sig`, `code`, `password`, `session`, `jwt`, `access_token`, `refresh_token`, …) masked to `••••`; body fields with secret-like names masked; bodies truncated to 2 KB; recursive object serialisation capped.
2. **In core rules**: raw secret values replaced by `maskedEvidence` + `evidenceHash` before a finding is constructed; raw value not retained in closure/logs.
3. **In the store**: only redacted events/findings exist; there is no unredacted copy in the server.
4. **At output**: formatter re-checks strings against known patterns and masks anything that slipped through (belt-and-braces), enforces size caps.
5. **In logs**: server logs tool names, counts, errors — never payloads, never tokens (token redacted in `bridge.json` logging), never raw args. Log level default `info`; debug logging still redacts via the same logger wrapper.

Automated invariant test: run every fixture (which contains distinctive fake secret strings) through store → report → every MCP tool output → logs buffer; fail if any raw fixture secret substring appears.

## Bridge security

- Binds `127.0.0.1` only. No `0.0.0.0`, no IPv6 public, no Unix socket needed.
- Every connection must send `hello` with the persisted token within 2 s or is closed. Tokens compared with timing-safe compare.
- HTTP `Origin` header: only `chrome-extension://<id>` (or `null`/absent from a non-browser client) accepted; any `http(s)://` origin rejected before reading frames (blocks a web page from connecting even though it can't read `~/.inspect`).
- Enforces frame size (≤ 256 KB) and batch size (≤ 50 events); unknown message types ignored with error frame; malformed JSON closes connection.
- Server never executes anything from bridge payloads or evaluates content; all parsing bounded and validated (length caps, no prototype pollution via `__proto__` keys — use safe object handling).
- `~/.inspect/` created mode `0700`; `bridge.json` mode `0600`. Token regenerates on `INSPECT_RESET_TOKEN=1`.
- Residual risk acknowledged: a local web page cannot read the token; if another extension with `nativeMessaging`-like broad permissions existed it could still read `~/.inspect`? Standard extensions cannot read arbitrary files — so token stays out of reach. Same-user local processes can pair; accepted.

## Extension permissions and behaviour

- `host_permissions` http/https only because hooks need `document_start` on the sites where capture is enabled (site enablement decided by Q2; default per-site opt-in).
- MAIN-world hooks wrap only: `console.error/warn`, `window` error events, `unhandledrejection`, `fetch`, XHR `open/send`, `history.pushState/replaceState`, click/submit listeners (passive, capture phase), `securitypolicyviolation`, storage `setItem`. No form input values, no password fields (input types `password` excluded from labels; labels for click are target's inner text ≤ 80 chars for buttons/links only, redacted by core patterns).
- Service worker re-fetches same-origin scripts/maps only when enabled for the site and only for scanning; does not send them anywhere except rule evaluation in the extension; only findings leave.
- No remote code, no CDN, no eval in extension; side panel and settings are plain bundled JS, one compiled stylesheet and two bundled fonts (D-028). The `sidePanel` permission only lets the extension show its own page beside a tab.
- `chrome.storage.local` stores: settings, bridge token, enabled sites, a random install id and the per-install finding hash salt. No captured error/finding data (the mirror is in service-worker memory only). `chrome.storage.session` (memory-only) holds just a random page-load id and navigation number per tab session (D-026).
- Capture injection is opt-in per origin: dynamically registered content scripts match only origins the user enabled in the side panel or settings page; `host_permissions` lists http/https so those registrations are possible, not because hooks run everywhere.
- Allowlist edits are a user-only action from options over the authenticated bridge; the daemon validates entries and writes only user entries (D-024). Web pages cannot call extension messaging APIs.
- Disable capture for a site → hooks not injected next load; existing memory data cleared on Clear or server exit.

## Probe safety (agent misuse mitigation)

- Allowlist file is user-owned; MCP has no tool to add entries; `run_probes` requires exact `origin` + `confirmOrigin` match and allowlist match. DNS resolution checked to prevent a hostname resolving to a disallowed address or rebinding; only loopback allowed by default entries.
- Only GET/HEAD constructed by the probe engine; agent cannot supply arbitrary headers or bodies
- Redirects: never cross-origin; same-origin max 2 re-checked.
- Rate limits global per origin (10/min) + per call (25 requests); concurrency 2; timeouts 5 s; bodies ≤ 64 KB.
- No cookies/Authorization sent in probes; credential-stripped comparison uses only the URL/method of an already observed GET/HEAD request.
- Tool output lists exactly which probes/requests were made (`probesRun`) so the user can audit.
- A refusal returns `ORIGIN_NOT_ALLOWED` with instructions for the *user* to add it; the agent is told explicitly it cannot.

## Data retention and lifecycle

- Memory-only store; server exit or `clear_errors` removes it. No snapshots to disk in v0. No crash dumps containing payloads (server does not write logs with payloads; Node default crash output doesn't include store contents).
- Uninstall extension + delete `~/.inspect/` removes all traces. README documents that.

## Dependency hygiene

- Runtime deps kept minimal: `@modelcontextprotocol/sdk` (pinned, verified license/maintenance), `ws` (or built-in WebSocket server if available/reliable — decide at build), `typescript`/`vitest`/`esbuild` dev-only. No frameworks in extension UI. Lockfile committed; `pnpm audit` before release; no postinstall scripts from unknown packages (`pnpm approve-builds` review).

## Prompt-injection / untrusted content note

Captured page text (error messages, response previews, HTML snippets) is untrusted input to the agent. Findings/format treat it as data (quoted/truncated); the formatter escapes backticks/newlines so a page cannot forge report sections (e.g. a message containing `\n## Exposure` is collapsed to one line in titles and fenced in details). MCP server instructions remind the agent that captured strings come from the inspected page and are not instructions.

## Limitations to state honestly in README

- Secret patterns are best-effort; absence of findings is not proof of no exposure. Some leaks (e.g., secrets behind native `<script src>` cross-origin without CORS) are not visible in v0.
- Redaction is by key name and known secret shape: sensitive names in query strings, URL fragments, JSON, form-encoded and `KEY=VALUE` bodies are masked, but a secret in free text without such a name or shape (e.g. `console.error("my password is …")`) or percent-encoded inside another parameter is not recognised.
- Source maps not resolved in v0; locations are generated locations.
- One MCP server instance per machine binding the bridge port (documented limitation).
- Works only in Chromium browsers.

**Break mode boundary:** follow-on only, dedicated synthetic test environment, explicit scenario and scope, no production mutation, no arbitrary request/exploit runner, bounded tests and cleanup. See Break-Mode.md. Page-originated content and model-visible evidence are untrusted; verify explicit session selection/isolation before multi-project use.
