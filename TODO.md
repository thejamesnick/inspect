# Inspect — next actions (in order)

MCP loop first. Security exposure checks are a first-class pillar but active probes come after the error loop works on real captured data.

## Required for every item
- [ ] Follow `AGENTS.md`: executable evidence before ticking, no raw secrets in output/logs/tests, docs updated when behaviour changes.

## 0. Confirm decisions and scaffold
- [x] Confirm the open questions in `Docs/Decisions.md` (browser to test on first, default allowlist, pairing UX). — Q1–Q6 locked; D-019, D-021 added 25 Dec 2026.
- [x] `git init`, `.gitignore` (node_modules, dist, `.inspect`, captures, `.DS_Store`). — repo initialised; `.gitignore` present.
- [ ] pnpm workspace: `packages/core`, `packages/mcp-server`, `packages/extension`, `fixtures/broken-app`. TypeScript strict, vitest, lint/format scripts at root. — core + mcp-server done (`pnpm build`/`test` pass); extension package and `pnpm lint` added (0 errors, 1 warning; enforces the 500-line limit, D-027); a format script is still missing.
- [x] `fixtures/broken-app`: static localhost app with planted errors, failed requests, and deliberately fake exposure patterns plus insecure headers/CORS. Served by `node fixtures/broken-app/server.mjs` on 5188. — files under `fixtures/broken-app/`; fake values listed in `FAKE_VALUES.md`; responses checked with `curl` (see `fixtures/proofs/replay-agent-loop.md`).
- [x] `fixtures/broken-app/events.jsonl`: replay capture of the same events for browser-free MCP tests. — plus `events-after-reload.jsonl` (nav 2 delta); 10 events / 4 breadcrumbs / 6 findings; replay CLI output verified in `packages/mcp-server/tests/stdio.test.ts` and `fixtures/proofs/replay-agent-loop.md`.

## 1. `@inspect/core` — pure engine
- [x] Types for sessions, raw events, error groups, security findings, reports. — `packages/core/src/types.ts`.
- [x] Redaction: header allow/deny lists, query-param masks, body-field masks, URL credential stripping, truncated previews; tests proving raw fixture values never appear in output. — `redact.ts` + `tests/redact.test.ts`; redaction invariant also in MCP contract tests.
- [x] Error normaliser: stack parser, message trimming, request signature builder. — `normalize.ts` + tests.
- [x] Fingerprint + grouping + occurrence counting + severity rubric + noise classification + ranking + heuristic hints. — `triage.ts` + `tests/triage-report.test.ts`; store symmetrizes `relatedGroupIds` for display (D-019 story view).
- [ ] Security rules pack v0 (observed): secret patterns with publishable-vs-secret classification and masked evidence, sensitive response fields, header checks, cookie flags, CORS config, mixed content, verbose errors, source-map exposure. — partial: 6 rules implemented and tested (`secret.stripe-live-secret`, `secret.generic-assignment`, `disclosure.sensitive-json-field`, `disclosure.git-or-env-served`, `disclosure.verbose-stacktrace`, `headers.dangerous-cors`); security-header/cookie/sourcemap/mixed-content rules still to do.
- [x] Report formatter: markdown for copy, structured JSON for MCP, length caps. — `report.ts` + golden tests; `formatErrorsMarkdown`, `formatFindingsMarkdown`, `formatCopyReport`.

## 2. MCP server + bridge (MCP ASAP)
- [x] `@inspect/mcp-server` over stdio using `@modelcontextprotocol/sdk`; verify supported protocol revision and whether OpenCode needs `protocol: "legacy"` or the 2026-07-28 path. — SDK 1.32.3 negotiates `2025-11-25`; `opencode mcp list` → `inspect connected`; no `legacy` needed. OpenCode spawns one local server per open directory and ignores `pool: true` for `2025-11-25` → shared daemon/proxy design (D-021).
- [x] In-memory store with bounded buffers and subscriber notifications for `wait_for_errors`. — `store.ts`; limits 20/500/200/200/300; waiter tests in `contract.test.ts`.
- [x] Loopback WebSocket bridge `127.0.0.1:43190` with persisted token in `~/.inspect/bridge.json` (mode 0600); reject missing/wrong token, reject browser-origin web pages; clear error when port is taken. — `bridge.ts`; token/auth/web-origin tests in `contract.test.ts` and `stdio.test.ts`; daemon exit 2 when the port is held by an unknown process.
- [x] MCP tools v0: `status`, `list_sessions`, `get_errors`, `get_error`, `wait_for_errors`, `clear_errors`, `get_security_findings`, `get_breadcrumbs`. — `tools.ts`; tool-list snapshot + per-tool tests.
- [x] Replay injector (`inspect-mcp replay <file.jsonl>`) that feeds fixture events through the same path as bridge events. — `replay.ts`; `stdio.test.ts` CLI test + proof transcript.
- [x] MCP contract tests with the SDK client: schemas, caps, unknown session errors, wait timeout, redaction invariant. — `packages/mcp-server/tests/{contract,stdio}.test.ts` (24 tests) + SDK unknown-arg rejection test.
- [x] Wire into OpenCode (`opencode mcp add inspect ... --global`), confirm `opencode mcp list` shows connected, and run the agent-loop proof on replayed fixtures. Record transcript evidence. — `fixtures/proofs/replay-agent-loop.md` (baseline, get_error detail, findings masked, reload delta, live `wait_for_errors` wake across OpenCode tools). Probe-refusal part of the full MVP gate still pending phase 4; live Chrome run pending section 3.

## 3. Extension capture (Chromium MV3)
- [x] MV3 skeleton: manifest (http/https only), service worker, MAIN-world `document_start` script, isolated bridge script, React/TypeScript popup and options (D-022; local bundles, typed messaging, UI behavior tests). — loads unpacked in Chrome 159 and Edge 155; `fixtures/proofs/live-extension-loop.md`.
- [x] Capture: `console.error/warn`, `window` error event, `unhandledrejection`, `fetch` + XHR failures and non-2xx responses (with redacted previews), navigation, breadcrumbs (clicks, submits, navigations, request starts), CSP violations. — each observed through MCP from a real page; `fixtures/proofs/live-extension-loop.md`.
- [x] Client-side ring buffer + reconnect/backoff; forward to bridge; badge counts (unique/total); panel toggle capture, Clear, Copy. — live browser test plus `tests/bridge-queue.test.ts` (500-frame queue, 1/2/4/8/15 s retries, stop on rejected token) and memory limits in `tests/mirror.test.ts`.
- [x] Pairing: paste token from `~/.inspect/bridge.json` once; stored in `chrome.storage.local`; disconnect state shown clearly. — wrong token, correct token, daemon outage and worker restart covered; `fixtures/proofs/live-extension-loop.md`.
- [x] E2E on `fixtures/broken-app` in Chrome plus one other Chromium browser: real page → extension → bridge → MCP → agent sees and fixes planted bugs. — scripted path in Chrome and Edge; Claude Code found and fixed the planted crash from live capture in Chrome for Testing (`tests/agent-loop.mjs`, `fixtures/proofs/live-extension-loop.md`). Not every planted bug was given to the agent, and Codex/OpenCode have not run the live loop.
- [x] UI refinement: popup with optional per-tab sidebar, Tailwind, bundled fonts, light and dark (D-028, D-029). — `fixtures/proofs/ui-refresh.md`; use by hand in a normal browser window still to do.
- [x] Verify extension never sends raw secret values over the bridge (capture payload inspected in a test). — every extension→daemon frame scanned for all fixture values plus 11 canaries; found and fixed form/fragment/malformed-JSON/free-text URL leaks; `fixtures/proofs/live-extension-loop.md`. Known limits in `Docs/Security-and-Privacy.md`.

## 4. Exposure checks wired end to end
- [ ] Extension runs `@inspect/core` observed rules on captured scripts/HTML/headers/URLs/responses and forwards findings (masked) or forwards the observations needed.
- [ ] `run_probes` engine: allowlist store (`~/.inspect/allowlist.json`, defaults `http://localhost:*`, `http://127.0.0.1:*`, `http://[::1]:*` only), explicit origin confirmation, GET/HEAD only, same-origin redirects only, ≤ 10 requests/min/origin, global cap per call.
- [ ] Probe pack v0: security headers via HEAD, CORS canary `Origin` (expected-to-fail vs reflected), credential-stripped GET/HEAD comparison, common exposure paths (fixed short list), source-map accessibility check.
- [ ] Findings carry rule id, severity, confidence, mode, where, masked evidence, evidence hash, remediation; golden + fixture server tests for every probe's positive/negative case.
- [ ] Negative tests: non-allowlisted origin refused; POST route never replayed; cross-origin redirect not followed; rate limit enforced.

## 5. Source maps, polish, hardening
- [ ] Source-map resolution for error frames (fetch map in page context, parse, cache, map `file:line:col`; fall back to generated location if blocked).
- [ ] Noise-filter tuning against real sites; document defaults and how to disable.
- [ ] Copy report final pass: stable ordering, length cap, both sections, timestamp and session URL header.
- [ ] Manual QA checklist in `Docs/Testing-and-Release.md`; record evidence. — README setup and usage guide written (D-030); manual QA still to do.
- [ ] Review threat model against implementation; update `Docs/Decisions.md`.

## 6. Break mode (follow-on; do not block first live loop)
- [ ] Implement bounded controlled failure tests in a disposable localhost fixture, with explicit scope, preview, stop/reset and safety checks. See Docs/Break-Mode.md.
- [ ] Record simulated scenario IDs and sanitized results; separate Break UI and read-only agent reports.
- [ ] Prove refusal outside authorized test targets, no real data mutation, cleanup, reproducibility and before/after regression verification.

**Current status (25 Dec 2026):** sections 1–3 verified except the open items above; the UI redesign is done (47 core, 32 server, 30 extension tests; 17-step browser test in Chrome, Chrome for Testing and Edge; live agent loop). Next: use it by hand in a normal browser window, then remaining observed rules and probes (section 4).
