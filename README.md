# Inspect 🔎

**See what your app is really doing — and tell your agent.**

Inspect is a personal developer tool made of two parts that work as one:

1. A **Chromium browser extension** that captures what the DevTools console and network tabs would show you — uncaught errors, failed requests, warnings, page actions — and also what is **leaking to the client**: secrets in bundles, unsafe headers, overly open CORS, endpoints that answer without auth.
2. A **local MCP server** that arranges all of that into a prioritised, deduplicated, redacted report so a coding agent (OpenCode) can read the real errors over MCP and know what to fix first. A copyable markdown report is always available as a fallback.

**Status:** Phase 0/1 in progress — 25 December 2026. Docs locked; workspace and fixture app being built. Decisions are locked in `Docs/Decisions.md` (all defaults accepted).

## Why build it

- When something breaks in the browser, the truth is in the DevTools console — a wall of repeated errors, stacks, warnings, failed requests and third-party noise. Figuring out *which* one actually matters is manual work.
- An agent can't see your logged-in browser session, and pasting raw console output makes it guess. A clean report of what actually failed, where, how often and what happened just before gives it the evidence to go straight to the right file.
- The same browser view tells us whether the client is being exposed: API keys baked into bundles, permissive CORS, cookie/header misconfigurations, endpoints that return data without credentials.
- Existing browser tools the agent has can only see a browser *it* controls. Inspect captures from the browser *you* are actually in.

## The loop we want

**Fixing a bug**

1. Something breaks in your browser. You tell the agent: "check Inspect."
2. The agent calls `get_errors` → gets the arranged report: `[1] HIGH TypeError: Cannot read properties of undefined (reading 'total') — src/components/CartSummary.tsx:42 — 47×` and `[2] HIGH POST /api/cart/apply-coupon 500`.
3. The agent opens the file, reads the failing request and breadcrumbs, fixes the cause.
4. You reload. The agent calls `wait_for_errors` / `get_errors` again and sees only what is still broken.

**Reviewing exposure**

1. You tell the agent: "check Inspect for leaks before I ship."
2. The agent calls `get_security_findings` → gets masked findings: `CRITICAL secret.stripe-live-key in public/app.js:1 (sk_live_••••••••4f2a)`, `MEDIUM cors.wildcard-credentials on /api/cart`.
3. On explicitly allowlisted dev origins the agent may call `run_probes` for active checks (missing headers, unauthenticated GET replay, common exposure paths). It never runs against anything not allowlisted.

## Two pillars, one pipeline

```
capture → normalise → redact → arrange (group, rank, correlate, rules) → expose (MCP + copyable report)
```

| Pillar | Question it answers | Default |
| --- | --- | --- |
| **Errors** | What is breaking right now, where, how often, and what did the user do just before? | Captured locally, no active requests |
| **Exposure** | Are we shipping secrets to the client, or exposing endpoints, headers, cookies and data insecurely? | Passive rules on observed data; active probes only on allowlisted origins, safe methods, rate-limited |

Both pillars share the same event store, the same redaction layer and the same report formatter.

## MVP (v0) — what "done" means

1. A fixture page on localhost that deliberately produces known errors, failed requests and fake (non-real, expired-format) test secrets/insecure config.
2. `@inspect/core`: redaction, error grouping/ranking, report formatter, observed security rules — all pure, golden-tested.
3. MCP server over stdio with its loopback bridge and in-memory store, proven with a real agent loop against replayed fixture events **before** the extension exists.
4. Chromium MV3 extension that captures real errors from the fixture page, pushes them to the bridge, and shows count / copy / clear.
5. Agent, through MCP only, correctly identifies each planted error and each planted exposure on the fixture, without ever receiving an unmasked secret value.
6. Copyable markdown report contains both sections and matches the MCP data.

Active probes are part of the product definition but land right after the MCP loop works (see [Roadmap](Docs/Roadmap.md)).

## Non-goals (v0)

- Not a pentest suite, fuzzer, brute-forcer or exploit tool. No payloads that modify data, no credential attacks, no scanning origins that are not allowlisted.
- Not a cloud service, account system, dashboard or telemetry pipeline. Everything stays on this machine.
- Not an AI fixer. Inspect supplies evidence and heuristics; the agent diagnoses and edits code.
- Not a full session recorder: no screenshots, no DOM snapshots, no keystroke capture, no response bodies beyond small redacted previews.
- Not tied to one framework; it hooks web platform primitives.

## Engineering principles

1. **Local only.** No accounts, no network egress, no telemetry. Extension ↔ server over loopback only. Data lives in memory on this machine.
2. **Evidence, not verdicts.** Grouping and ranking are deterministic. Hints, remediation text and confidence are labelled as heuristics. Security findings state how they were observed (`observed` vs `probed`).
3. **Never expose raw secrets.** Values are masked (`sk_live_••••4f2a`) and fingerprinted with a hash. The raw value is never stored in a report, never sent over MCP, never logged.
4. **Passive by default; active only by explicit allowlist.** Probes use GET/HEAD only on allowlisted origins, never follow redirects cross-origin, never replay non-idempotent requests, and are rate-limited.
5. **MCP first, copy always works.** The arrangement engine is transport-agnostic. MCP is the primary interface; the clipboard report is the fallback and the debugging window.
6. **Read-only towards the inspected app.** Inspect never changes app state.
7. **Smallest working loop first.** Prove capture → MCP → agent fix on fixtures before polishing UI.

## Start here

| File | Purpose |
| --- | --- |
| [Docs/Product-Requirements.md](Docs/Product-Requirements.md) | Problem, users, scope, requirements and success criteria |
| [Docs/Architecture-and-Data.md](Docs/Architecture-and-Data.md) | Components, packages, data flow, store, bridge protocol, limits |
| [Docs/Capture-and-Triage.md](Docs/Capture-and-Triage.md) | What is captured, how errors are normalised, grouped, ranked, correlated, filtered |
| [Docs/Security-Checks.md](Docs/Security-Checks.md) | Secret exposure and endpoint/transport checks: rules, probes, allowlist, limits |
| [Docs/API-Workbench.md](Docs/API-Workbench.md) | *Exploratory, not committed* — request history/replay/send/save idea for later |
| [Docs/MCP-Contract.md](Docs/MCP-Contract.md) | MCP server tools, inputs, outputs, errors, OpenCode wiring |
| [Docs/Error-Report-Format.md](Docs/Error-Report-Format.md) | Canonical JSON schema and copyable markdown format |
| [Docs/UX-and-Workflows.md](Docs/UX-and-Workflows.md) | Extension surfaces, pairing, copy/clear, agent workflows |
| [Docs/Security-and-Privacy.md](Docs/Security-and-Privacy.md) | Threat model for Inspect itself, redaction rules, permissions, retention |
| [Docs/Testing-and-Release.md](Docs/Testing-and-Release.md) | Fixtures, golden tests, MCP contract tests, agent-loop proof, release gates |
| [Docs/Decisions.md](Docs/Decisions.md) | Decision log and open questions to confirm |
| [Docs/Roadmap.md](Docs/Roadmap.md) | Phases and milestones |
| [TODO.md](TODO.md) | Ordered build actions |
| [AGENTS.md](AGENTS.md) | Rules for every coding agent working in this repo |

## First proof

Replay fixture errors into the MCP server, wire it into OpenCode, and have an agent — using only Inspect tools — rank the planted errors correctly, point at the right fixture source lines, and report the planted secret exposure with the value still masked. Then do the same from the real extension on the same fixture page.
