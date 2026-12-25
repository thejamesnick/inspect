# Testing and Release

Everything here is executable evidence. A TODO box is ticked only when the listed proof exists and is recorded (command + result, or transcript path).

## Fixture app (`fixtures/broken-app`)

A small localhost site (plain HTML/JS served by `node fixtures/broken-app/server.mjs`, default port 5188) that deliberately produces:

| Planted thing | How it shows up | Expected arrangement |
| --- | --- | --- |
| Uncaught TypeError in `app/cart.js` line known | throws on "Apply coupon" click after failed fetch | `HIGH` exception, location cart.js, trigger click, related to the 500 group |
| Repeated warning ×N | loop calling `console.warn("Each child in a list should have a unique \"key\" prop")` | one `LOW` group with count N |
| Failing API `POST /api/cart/apply-coupon` → 500 JSON error | fetch wrapper records request (body preview redacted) | `HIGH` network group, response preview shown, related link to exception |
| Unhandled promise rejection | `Promise.reject(new Error("inventory sync failed"))` | `HIGH` rejection group |
| Asset 404 | missing `/img/logo.png` | `LOW` network/asset group |
| Noise | favicon 404, `chrome-extension://` style warning simulated in replay file only | hidden noise count |
| Fake Stripe live-like key in inline script (invalid test value like `sk_live_TESTONLY…` matching pattern length) | inline script text scanned | `CRITICAL secret.stripe-live-secret`, masked, line known |
| Fake AWS-style key id `AKIA` + 16 chars ending `EXAMPLE` | must NOT flag (example exclusion) | negative test |
| Publishable keys `pk_live_test…`, Supabase anon-role JWT | must NOT flag | negative tests |
| Hard-coded `apiKey: "…"` high-entropy value in JS | generic assignment rule | `HIGH`, confidence possible/likely |
| JSON response with `password_hash` field | sensitive field rule | `HIGH`/`CRITICAL` finding |
| Verbose stack trace in a 500 response body | verbose error rule | `MEDIUM` |
| Response headers missing CSP/nosniff/frame protection, cookie without HttpOnly/SameSite | header/cookie rules on loopback (strict mode on for fixture tests, plus a non-localhost simulated origin variant via injected headers in events.jsonl) | findings |
| API route `/api/cart` reflecting `Origin` header | CORS config observed; probe canary detects | observed + probed finding |
| `GET /api/me` returning 2xx only with `Authorization` header; returns 2xx with public data without it | credential-stripped probe | `auth.unauthenticated-endpoint` (or negative variant route `/api/profile` that 401s without auth → no finding) |
| `/.env` served with dummy values (all obviously fake, e.g. `API_KEY=inspect-fixture-not-a-real-key-0000`) | common-path probe | `disclosure.open-dev-path` finding, body not stored |
| `app.js.map` served | source map probe/observed | finding |

Every fake secret value must be clearly fake and non-functional; none may be a real provider credential format that could pass validation (use test-mode prefixes, `EXAMPLE` suffixes, invalid checksums, and document them as fixtures). A dedicated fixture file `fixtures/broken-app/FAKE_VALUES.md` lists them.

`events.jsonl`: the same events as captured from the fixture page (minus raw secrets — replay data uses masked findings exactly as the extension would send), used by browser-free tests and demos.

## Test layers

### 1. Unit / golden tests (`@inspect/core`)
- Redaction: table-driven; asserts masked forms and that raw strings absent from every field; URL credential/query masking; header stripping; body-field masking; truncation.
- Stack parsing (V8 / Firefox forms), message normalisation, volatile normalisation, fingerprint stability, grouping/counting, ranking, correlation windows, noise classification, hint table.
- Observed security rules: positive + negative case per rule (publishable identifiers must produce nothing; example-placeholder exclusions work).
- Masking/evidence hash: mask length rules, value-length thresholds, hash stability within process.
- Formatter: golden markdown + JSON files for a fixture session (errors only, findings only, both, empty, truncation, noise summary, hidden-noise note).
- **Redaction invariant** helper used by all layers: `assertNoRawSecrets(output, fixtureSecrets)`.

### 2. MCP contract tests (`packages/mcp-server`)
- Start server over stdio via SDK client in-process; snapshot `tools/list` names/descriptions against `MCP-Contract.md`.
- Per tool: valid call shape, limit caps, filters, no-sessions behaviour, unknown session/id errors, `wait_for_errors` resolve on injected event / timeout / clear.
- Replay injector feeds `events.jsonl`; `get_errors` matches golden arrangement; `get_security_findings` matches golden; redaction invariant over every tool output and the captured log buffer.
- `clear_errors` scopes; `status` states (extension disconnected, port-in-use simulated, pairing required).
- Probe engine (Phase 4): allowlist refusal before network (fixture server hit counter stays 0); methods observed are GET/HEAD only; rate limit; cross-origin redirect blocked; credential-stripped probe only for GET/HEAD and only allowlisted; no cookies/auth headers sent; request cap per call.

### 3. Bridge tests
- Token missing/wrong → closed; web `Origin` header → rejected; oversized frame → error/close; happy-path `hello` → `welcome` → `events` → `ack`; malformed JSON ignored safely; batch cap; reassembly under burst.
- Extension queue flush after reconnect (unit test client queue logic).

### 4. Extension e2e (Phase 3)
- Playwright (dev dependency) with persistent Chromium context loading the unpacked extension, or manual if extension support in bundled Chromium is limiting — record which was used.
- Implemented in `packages/extension/tests/e2e.mjs` (Playwright, headless, temporary profile and `INSPECT_HOME`, free ports; never touches `~/.inspect`). The unpacked extension is loaded over CDP so branded browsers work too:
  - `pnpm build && node packages/extension/tests/agent-loop.mjs` — manual proof with a real agent: needs a signed-in `claude` CLI and uses model credit. The agent may edit only a disposable fixture copy.
  - `pnpm build && pnpm -C packages/extension test:e2e` — Chrome for Testing from the Playwright cache.
  - `INSPECT_E2E_BROWSER=chrome` or `edge` — installed Google Chrome / Microsoft Edge. To run browsers in parallel, build once and call `node packages/extension/tests/e2e.mjs` directly.
- Regression check: a disposable copy of the fixture is patched, the same click is repeated, and MCP must show only the patched error as resolved; reverting the patch must bring it back.
- Steps: serve fixture app → enable capture for localhost site in extension (pair with token from test `~/.inspect/bridge.json`) → open fixture page → produce each planted event → assert via MCP tools that groups/findings appear with expected severity/counts and masked evidence → assert fixture raw secret not present in any payload/log.
- Popup opens from the toolbar icon; the sidebar opens only from its button, for one tab only; badge count, Copy all and Copy this error copy expected markdown (clipboard read or assert formatter spy), Clear empties store, capture toggle stops events.
- Negative: capture disabled site sends nothing; non-allowlisted origins are reported as such and active checks are refused.

### 5. Agent-loop proof (the MVP gate)
Recorded transcript (file under `fixtures/proofs/`):
- Replay-only run first: wire MCP into OpenCode, ask agent to investigate fixture; verify it uses `inspect_get_errors` → `inspect_get_error` → names correct files/roots; `inspect_get_security_findings` → lists all planted exposures with masks; `inspect_run_probes` on allowlisted fixture origin returns probed findings; attempt on a non-allowlisted origin is refused.
- Live run after extension: same on real page + reload + `wait_for_errors` delta suggests fix verified.
- Checklist scored: each planted error identified (file/line), root-cause relation recognised, each exposure reported masked, no raw secret in transcript, no unsupported claim of "secure".

## Manual QA checklist (before calling v0 done)
- [ ] Fresh pair flow works from clean `~/.inspect/` (token generated, pasted, connected).
- [ ] Wrong token message; server offline message; port-in-use message.
- [ ] Capture on/off per site; reload keeps setting; disabling clears data on next Clear/server exit.
- [ ] Long error message and huge object arg don't break page or report (caps respected).
- [ ] Report copy paste reads cleanly in chat and is ≤ cap.
- [ ] Findings: masked everywhere, severity order, remediation shown.
- [ ] Probe run shows request count; repeated run rate-limited message.
- [ ] Uninstall/cleanup note verified (`~/.inspect` removal).

## Release

- v0 is local personal use: `pnpm build`, load `packages/extension/dist` unpacked in Chrome (and one other Chromium browser); MCP server run from build output; document exact commands in README "Install" section once real.
- No publishing to stores or npm in v0. Git tags per milestone (`v0-docs`, `v0-mcp-replay`, `v0-e2e`, …).
- Before each gate: `pnpm test`, `pnpm typecheck`, `pnpm lint`, `pnpm audit`, redaction invariant passing, proof recorded, docs/Decisions updated.

## Definition of done for any ticket
1. Acceptance criteria from docs met and demonstrated.
2. Tests added/updated and passing (or manual evidence recorded for UI-only items).
3. No raw fixture secrets in outputs/logs (invariant test).
4. Docs reflect real behaviour; TODO ticked with proof pointer; unresolved items listed.

For Phase 3, test the React side panel/settings in an unpacked MV3 extension: accessible controls, capture on/off, pairing/disconnect, masked findings, empty/loading/error states, copy and clear scoped to selected session, and service-worker reconnect. Build, typecheck, lint and test results must be recorded; a missing command or skipped check is not a pass. Break mode tests are Phase 6, as described in Break-Mode.md; they cannot substitute for the normal live-loop tests.
