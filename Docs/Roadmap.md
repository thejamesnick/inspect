# Roadmap

Ordered to get a working MCP loop as fast as possible, while documenting the full product (errors + exposure) up front. Detailed tasks live in `TODO.md`; this file explains the phases and the exit proof for each.

## Phase 0 — Scaffold and fixture app

Workspace, tooling, and a localhost fixture app that deliberately produces the errors, failed requests and (fake, non-functional) exposed values we need to prove everything else.

**Exit proof:** fixture app runs on localhost, produces each planted event, and `events.jsonl` replay file exists.

## Phase 1 — Core engine (`@inspect/core`)

Pure TypeScript: redaction, normalisation, fingerprint/grouping/ranking, breadcrumbs/correlation, heuristic hints, observed exposure rules (secret patterns, headers, cookies, CORS config, sensitive fields, mixed content, verbose errors, source maps), report formatter.

**Exit proof:** golden tests for every rule and the formatter; redaction invariant test proves no raw fixture secret appears in any serialised output.

## Phase 2 — MCP server, bridge and agent loop (the "MCP ASAP" milestone)

Node stdio MCP server holding the store, listening on a loopback WebSocket bridge, exposing the tool set in `MCP-Contract.md`. Replay injector feeds fixture events through the same store. Wired into OpenCode; the agent runs a real investigation on the fixture with only MCP tools.

**Exit proof:** `opencode mcp list` shows `inspect` connected; recorded agent transcript where the agent ranks the planted errors correctly, identifies the failing request → exception relation, reports each planted exposure with masked evidence, and never receives a raw secret value. `wait_for_errors` wakes on injected events.

## Phase 3 — Extension capture

Chromium MV3 extension: capture errors, rejections, console, network, CSP, breadcrumbs; pair with bridge; badge counts; side panel with toggle, Clear, Copy; options with token + site enablement + allowlist view.

**Exit proof:** real fixture page in Chrome → extension → bridge → MCP → same agent result as replay. Traffic inspected in a test contains no unmasked secret values.

## Phase 4 — Active exposure probes

Allowlisted, safe-method probes: security headers, CORS canary, credential-stripped GET/HEAD comparison, common exposure paths, source-map accessibility. Findings flow through the same report and MCP tools.

**Exit proof:** positive and negative fixture tests per probe; refusal tests for non-allowlisted origins, non-idempotent methods, cross-origin redirects and rate limits; agent can run probes on the allowlisted fixture origin and report findings, and is refused on a non-allowlisted origin.

## Phase 5 — Source maps and hardening

Source-map resolution for stack frames; noise tuning on a real dev app; manual QA checklist; usage docs; threat-model review; decide on optional persistence and Firefox.

**Exit proof:** minified fixture error resolves to original source location; QA checklist signed with evidence; docs match behaviour.

## Phase 6 — Break mode (follow-on after v0)

Controlled simulated failures using disposable authorized development fixtures, with explicit scope, preview, stop/reset, sanitized results, and regression verification. See [Break-Mode.md](Break-Mode.md).

**Exit proof:** reproducible synthetic failure, successful fix and baseline test; target refusal, cleanup and redaction evidence. No production mutation or arbitrary attack runner.

## Later (not committed)

- Snapshot/report persistence across server restarts.
- Multiple concurrent MCP server instances / daemon with shared store.
- Framework-aware enrichments (React error boundaries, Next.js hydration hints).
- Exportable report file / shareable link (local only).
- Firefox port.
