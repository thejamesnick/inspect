# Inspect — Tech Stack and Engineering Plan

**Decision date:** 25 December 2026. **Status:** approved build direction; implementation evidence is tracked separately in TODO.md and fixtures/proofs/. Preserve the existing tested core and MCP daemon. This is the engineering entry point, not a claim that unbuilt features work.

## 1. Product and release scope

Inspect connects a developer's opted-in browser session to a coding agent. It captures, arranges and redacts evidence of browser failures and potential client exposure, then exposes it via local MCP and a copyable report. The agent owns code changes; the developer verifies the result. Inspect is not a cloud AI product or automated vulnerability exploitation tool.

- First milestone: real Chromium extension → authenticated local bridge → grouped errors and masked available security findings → OpenCode → reproduce and verify a fix. React side panel/settings ship from day one.
- Full v0: complete passive checks, approved read-only active checks, security and portability gates in the existing roadmap. Do not describe the full v0 as ready until those gates pass.
- Follow-on: Break mode for controlled, isolated development failure testing, specified in [Break-Mode.md](Break-Mode.md). Do not delay the first live loop to build it.
- Out of scope: general-purpose intrusion/testing of third parties, production mutation, hosted telemetry, cloud model API within Inspect, accounts, remote syncing and full session recording.

## 2. Selected stack and why

| Layer | Decision | Why / current status |
| --- | --- | --- |
| Target | Chromium Manifest V3; Chrome first, Edge second | Existing browser usage; background/service-worker and content-script separation |
| Side panel and settings | React, TypeScript, Tailwind compiled at build time (D-028); semantic accessible controls; no external component framework initially | Reusable components, predictable state, future richer error/finding UI; React dependencies and entry points to add |
| Browser capture | TypeScript, web-platform APIs, MAIN-world hooks and isolated relay | Capture the actual failure, not a separate browser simulation |
| Background | TypeScript MV3 service worker | Sole browser-side owner of session IDs, connection and capture permissions |
| Core | Pure strict TypeScript, ES2022; package @inspect/core | One tested implementation in browser and server; no DOM, Node or React globals |
| Daemon and proxy | Node.js 24, TypeScript, ESM; package @inspect/mcp-server | Preserve working stdio MCP and shared store; reuse the core |
| Local transport | ws, authenticated WebSocket on 127.0.0.1:43190; role-aware framing and schema validation | Low latency; one daemon, many stdio proxies |
| MCP | Existing official @modelcontextprotocol/sdk, Zod schemas | Stable contract; OpenCode first, other clients only after testing |
| Storage | Bounded in-memory session store; chrome.storage.local for settings only; protected local pairing metadata | Minimal retention; no database, cookies/credentials in captured reports or cross-project implicit exposure |
| Build | pnpm workspaces (current manifest 12.11.2), TypeScript compiler and esbuild; checked-in lockfile | Reproducible local install and CSP-compatible static packages |
| Quality | Vitest, Playwright persistent Chromium context, TypeScript strict checks; add lint/format scripts | Unit, contract, UI and real-browser evidence; no test skipped silently |
| Packaging | Unpacked extension + local CLI initially; documented clean installation | Prove usability on a clean profile/second compatible machine before distribution |

Versions already declared by package.json and pnpm-lock.yaml are the source of truth. Pick compatible, pinned React/React DOM/type packages when implementing; do not introduce unrelated upgrades or external/CDN assets. No database or external model needed. No Go rewrite for v0: a Go daemon/standalone executable is a future candidate only if reproducible profiling, binary distribution or operational constraints justify it. If chosen, preserve the transport/schema and golden test corpus across languages.

## 3. Components and flow

Data path:
opted-in site event → bounded sanitization in page → isolated relay (untrusted input) → validated service-worker messages → authenticated loopback daemon → deterministic core/grouping → explicit session report → MCP tooling or React UI/copy.

- packages/core: the shared deterministic domain layer (schemas/types, redaction, normalizer, grouping/ranking, security rules, report); no UI dependencies.
- packages/extension: existing page-hook.ts, relay.ts, background.ts and lib; add manifest/build entry and React side panel/settings entries and shared components, typed messages and tests. UI reads sanitized view state from the background worker; never connect to a webpage's JS context directly.
- packages/mcp-server: preserve daemon/store/bridge and stdio proxy design (D-021). Keep MCP tool schemas and session behavior tested; extend only for a demonstrated need.
- fixtures/broken-app and fixtures/proofs: synthetic cases, replay, live browser evidence, negative/security expectations. No real captures committed.

Design clean interfaces between these packages rather than rebuilding existing logic. Keep UI and background independent; do not assume React stays mounted, or place connection state solely in a panel that closes. Keep service-worker suspension/restart, duplicate events, bounded retry/backoff, navigation IDs, reconnect and offline states explicit.

## 4. Engineering decisions and acceptance gates

1. Local-first, opt-in per owned dev site. Capture does not default to all websites. Honor browser permissions; no cloud, telemetry or remote assets.
2. Never trust page-originated data. Validate messages/size/origin/tab/frame and authorize sender/session at each boundary. Identify forged or stale events; do not render as HTML or execute instructions embedded in captured text.
3. Redact before crossing trust boundaries and again before agent/UI/report output. Never serialize credentials or form/keystroke values. Mask evidence and limit previews; never put raw values in logs, tests, screenshots or clipboard. Use fictional fixture data.
4. Authenticate the loopback server. Reject unexpected web origins, wrong tokens, wrong roles, oversized/malformed input; token is never sent to page or added to logs. Restrict permissions and verify offline/port conflict/cleanup behavior.
5. Explicit session selection for agent requests whenever more than one development session exists. The current most-recent-session fallback and shared daemon are not isolation guarantees; prove cross-project/tab separation, correct routing, scoped clear and unauthorized cross-session rejection before normal multi-project use. Do not claim unverified enforcement.
6. Stable bounded event identity, deterministic ranking and correlation. Show count, action and related request; label heuristic root-cause hints separately from confirmed evidence. Track dropped/truncated events and reconnect status.
7. Read-only towards the inspected app; passive by default. Active checks remain GET/HEAD, explicitly allowlisted, same-origin, rate-limited, with positive/negative tests. Break mode uses separate isolated synthetic testing, never arbitrary live mutations or a bypass of these restrictions.
8. Measure, do not assume performance: existing acceptance target for wait_for_errors is ≤1 s after arrival at bridge; measure live end-to-end delay, browser overhead, memory/backpressure and dropped events before setting further targets.
9. Verification means repeat the exact trigger on the same fixture/build and prove expected outcome and absence of regression. Reload, cleared logs or an error absent in a new session alone do not prove repair.
10. Privacy boundary: Inspect itself has no telemetry or cloud backend; a hosted coding agent can transmit sanitized tool context to its provider. Use only synthetic or expressly approved sanitized content. No sensitive data in public proof.

## 5. Build order (continue, do not rewrite)

- [ ] Confirm existing working tree and preserve concurrent changes. Read AGENTS.md and the supporting contracts; establish baseline build/typecheck/tests, identify actual failures and record results.
- [ ] Phase 3a — finish manifest/static build, React side panel/settings with typed messages, capture toggle and connection states; no remote assets. Pair to existing daemon; verify clean unpacked install.
- [ ] Phase 3b — complete capture, event identity, redaction and reconnect; verify one repeatable fixture path to MCP; no raw secrets cross the bridge.
- [ ] Phase 3c — real Chrome fixture run, agent diagnosis, small verified fix, regression test; repeat trigger; capture safe before/after evidence. Verify session isolation and independent clean setup; add Edge/second environment evidence.
- [ ] Complete passive rule coverage and Phase 4 approved active checks; verify all false-positive/negative, allowlist, no mutation and failure modes. Phase 5 harden source maps, performance and release docs.
- [ ] Follow-on Phase 6 Break mode prototype/benchmark in a disposable localhost fixture only after the existing live workflow and safety gates are proven.

Existing recorded baseline: 35 core tests and 24 server tests, plus replay-based MCP/OpenCode proof. No fresh run in this documentation pass. The extension has partial hook/relay/background source; the React UI, complete build and live proof are not yet verified.

## 6. Developer workflow and evidence

Before each ticket: define intended behavior, acceptance tests and failure boundaries. Implement the smallest change; review generated code and dependencies. Run pnpm build, pnpm typecheck, pnpm test and lint once configured; dependency audit when network is authorized/available. Record commands, results and skipped tests. Verify the real extension/MCP entry point, not only isolated tests. Preserve no-secret-output invariant and check the diff for scope and privacy. Record in fixtures/proofs/ and only then update TODO.

First implementation milestone to hand to OpenCode: Phase 3a/3b on the current code. Once proven, complete Phase 3c. Use [AI-Assisted-Shipping-and-Proof-of-Work.md](AI-Assisted-Shipping-and-Proof-of-Work.md) for benchmark and LinkedIn proof requirements. No publishing until results have been verified and sanitized.

## 7. Supporting contracts

[Decisions.md](Decisions.md) records approved choices; [Architecture-and-Data.md](Architecture-and-Data.md) defines data flow; [Security-and-Privacy.md](Security-and-Privacy.md) defines boundaries; [MCP-Contract.md](MCP-Contract.md) defines tools; [UX-and-Workflows.md](UX-and-Workflows.md) defines UI; [Testing-and-Release.md](Testing-and-Release.md) sets release tests; [../TODO.md](../TODO.md) tracks execution. If a change contradicts any contract, resolve and document it before implementing.

## Next UI refinement

Tailwind CSS is approved for the next iteration after the current live-browser milestone, not for the current sprint. See [Next-UI-Iteration.md](Next-UI-Iteration.md). Keep the initial CSS bundle local and behavior intact.
