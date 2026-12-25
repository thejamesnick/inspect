# Product Requirements

## Problem

Debugging a web app in the browser produces raw console output: repeated errors, minified stacks, noisy warnings, failed requests with no obvious relationship to the exception that follows. Working out what to tackle first — and explaining it to a coding agent — is manual and lossy. The same view is the place where client-side exposure becomes visible: keys in bundles, endpoints answering without auth, unsafe headers and cookies. Nothing currently turns either into an agent-readable form from the browser the user is actually using.

## User

A developer on their own machine, debugging apps they own in a Chromium browser (Chrome/Edge/Brave/Arc), with any MCP coding agent (Claude Code, Codex, OpenCode). Not a multi-user product.

## Goals

1. Capture browser-side errors accurately from the user's real browser tab: exceptions, rejections, console errors/warnings, failed HTTP requests, CSP violations, plus lightweight breadcrumbs of what the user did.
2. Arrange them deterministically: deduplicate, count, rank by severity, filter noise, correlate failures to their triggering action and nearby requests, point to source location.
3. Expose that arrangement to the agent over MCP as the primary interface — with a copyable markdown report that always works without MCP.
4. Detect client-side exposure and insecure endpoint configuration in the same session: secrets in delivered content, unsafe transport/headers/cookies/CORS, unauthenticated access, verbose errors, source-map leakage, sensitive fields in responses.
5. Keep raw secrets and user data out of reports, logs and MCP traffic.

## Non-goals (v0)

- General-purpose pentesting, fuzzing, brute forcing, exploitation, data mutation, auth bypass beyond a credential-stripped GET/HEAD comparison on allowlisted origins.
- Scanning or probing any origin not explicitly allowlisted.
- Cloud storage, accounts, remote sync, team sharing, telemetry.
- Automatic code fixes; the agent edits code, Inspect provides evidence.
- Firefox/Safari support in v0 (Chromium MV3 only; revisit after v0).
- Node/backend process inspection, native app inspection, mobile.
- Full session replay, screenshots, DOM snapshots, keystroke capture.
- Historical persistence across restarts (v0 store is memory-only).

## Pillar A — Errors

| ID | Requirement | Acceptance |
| --- | --- | --- |
| E1 | Capture uncaught exceptions and unhandled promise rejections with message + parsed stack frames | Fixture exceptions appear with correct message, file and line |
| E2 | Capture `console.error` and `console.warn` | Fixture calls appear, level preserved |
| E3 | Capture failed network requests (network error, 4xx, 5xx) with method, URL, status, duration, resource type, redacted previews | Fixture failing requests appear with status and safe body preview |
| E4 | Capture CSP violations | Fixture CSP violation appears as an error event |
| E5 | Group identical errors by fingerprint; keep count, first/last seen, bounded sample occurrences | 47 identical TypeErrors become 1 group with count 47 |
| E6 | Rank groups: severity, then correlation, then count, then recency | Golden ranking test passes |
| E7 | Classify noise (extension scripts, browser internals, known benign) without deleting it; hidden by default, retrievable on request | Noise flag + `include_noise` behaviour tested |
| E8 | Attach breadcrumbs: last navigation, clicks, submits, request starts within a window before each error; enable correlation like "network 500 immediately preceded exception" | Fixture action → 500 → exception produces `related` link |
| E9 | Provide a short heuristic hint per group where a known pattern applies (401/403 auth, 429 rate limit, CORS blocked, TypeError undefined access, hydration mismatch, chunk load failure …). Hints are labelled heuristic and never claim a confirmed cause | Hint table golden test |
| E10 | Copyable report with the arranged errors (and exposures if any), capped in length, stable ordering | Copy equals formatter output for the same session snapshot |
| E11 | (After v0 core) Resolve source-mapped locations when a source map is reachable, falling back to generated location | Minified fixture maps back to original source line |

## Pillar B — Exposure (security checks)

| ID | Requirement | Acceptance |
| --- | --- | --- |
| S1 | Detect secret-shaped values in delivered content: HTML, inline scripts, loaded JS, source maps, captured request/response headers and bodies, request URLs, and common client storage written to. Classify publishable identifiers (e.g. Stripe `pk_`, Firebase config) vs secret-shaped (`sk_live_`, private keys, AWS access key IDs, GitHub/Slack/OpenAI-style tokens, service-role keys, JWTs with sensitive claims) | Pattern table tests pass; publishable identifiers are not reported as secrets |
| S2 | Never emit raw secret values. Store hash + masked preview (prefix/suffix or bullets + last 4) + location | Redaction invariant test scans every output for fixture raw value; must be absent |
| S3 | Observed transport/header/cookie/CORS checks: plain HTTP on non-localhost, mixed content, missing HSTS/CSP/X-Content-Type-Options/frame protections/Referrer-Policy/Permissions-Policy (scoped so dev/localhost is not spammed), wildcard/reflected CORS with credentials, cookie missing Secure/HttpOnly/SameSite | Rule tests with positive/negative fixtures |
| S4 | Observed content checks: verbose stack traces in response bodies, exposed source maps in production, sensitive JSON fields (`password_hash`, `secret`, `token`, internal ids), `.env`-style content served | Rule tests |
| S5 | Active probes, allowlist-gated: (a) HEAD/GET security-header check, (b) CORS canary `Origin` reflection, (c) credential-stripped GET/HEAD comparison against a previously observed authenticated request ("does this endpoint answer without auth?"), (d) fixed common exposure path list, (e) source-map accessibility | Every probe has positive + negative fixture test; non-allowlisted origin refused; non-idempotent methods never sent |
| S6 | Findings carry rule id, category, severity, confidence, mode (`observed`/`probed`), where, masked evidence, evidence hash, description, remediation, allowlist origin when probed | Schema tests |
| S7 | Findings dedupe/group like errors (same rule + same location + same evidence hash) and rank by severity | Golden ranking test |
| S8 | Agent can request findings and, only for allowlisted origins, run probes via MCP | MCP contract test + fixture proof |
| S9 | User can run the same checks from the extension UI and see the findings with masked evidence | Manual checklist + e2e |

## MVP scope

In: fixture app; core engine (redaction, errors E1–E10, exposure S1–S4, S6–S7); MCP server + bridge + all read tools + `run_probes` for the allowlist-gated pack; extension capture for the fixture; copy report; agent-loop proof.

After MVP: source maps (E11), noise tuning on real sites, probe refinements, optional persistence, Firefox evaluation.

## Follow-on feature: controlled Break mode

Developers may select bounded failure scenarios for their own isolated development/test fixture, with explicit scope, preview, stop/reset, sanitized reports and repeatable regression checks. This is after v0; no production mutation, unauthorized probing or unrestricted attack tooling. See Break-Mode.md.

## Success criteria

1. **Blind agent test:** given only MCP tools on the fixture, an agent identifies each planted error's file/line, the failing request that caused it, and each planted exposure — no hints from the user.
2. **Redaction proof:** no raw fixture secret appears in MCP outputs, copy report, server logs or bridge frames; automated test enforces this.
3. **Loop latency:** after reload the agent's `wait_for_errors` returns updated groups within 1 s of the event reaching the bridge.
4. **Signal over noise:** on the fixture (and a real dev app), the top ranked group is the actionable blocker rather than a warning or third-party noise.
5. **Safety proof:** probe attempts against non-allowlisted origins and non-idempotent methods are refused by tests; only loopback connections exist.

## Constraints

- Runs locally on macOS with Node 24 + pnpm already installed; Chrome and Edge installed; no paid services.
- Inspect itself must be usable without the extension for testing (replay injector) and without MCP (copy report).
- Extension asks for broad host access (`http://*/*`, `https://*/*`) only because capture must run at `document_start` before page scripts; all processing stays local. See `Security-and-Privacy.md`.
