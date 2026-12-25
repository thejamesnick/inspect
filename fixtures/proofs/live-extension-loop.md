# Proof — live fixture through the real extension to MCP (25 Dec 2026)

Base commit `96b65f3` plus uncommitted work. macOS, Node 24.21.0, pnpm 12.11.2, playwright-core 1.66.1. Synthetic localhost fixture only; temporary browser profiles and `INSPECT_HOME`.

Path under test: fixture page → unpacked MV3 extension → recording WebSocket proxy → authenticated daemon → MCP `tools/call`.

## Commands and results

```
pnpm build        exit 0
pnpm typecheck    exit 0
pnpm test         core 47, mcp-server 29, extension 20 passed
pnpm lint         0 errors, 2 warnings (unused type tools.ts:38, constant comparison page-hook.ts:316)
node packages/extension/tests/e2e.mjs                               PASS
INSPECT_E2E_BROWSER=chrome node packages/extension/tests/e2e.mjs    PASS
INSPECT_E2E_BROWSER=edge   node packages/extension/tests/e2e.mjs    PASS
```

Each browser passed twice in a row on the final code. Output from Google Chrome:

```
browser: Google Chrome (Chrome/159.0.8154.113)
ok   options shows unpaired state and stored-token masking after a rejected wrong token (734ms)
ok   options pairs with the real token, hides it, and shows loopback allowlist defaults (622ms)
ok   options validates allowlist input, persists user entries only (0600), and removes them (444ms)
ok   options exposure-check settings persist across a page reload (644ms)
ok   capture is opt-in: disabled site sends nothing and popup shows empty/off states (55ms)
ok   enabling capture registers hooks and a fresh fixture load produces grouped errors + masked findings (3440ms)
ok   Copy report writes the masked markdown report to the clipboard (no raw values/token) (126ms)
ok   reload delta marks non-repeated errors resolved, and repeating the action re-observes them (2083ms)
ok   sessions are scoped per tab: clearing the selected session leaves another site's session intact (2522ms)
ok   turning capture off stops new events even when the page still throws (846ms)
ok   non-allowlisted origin keeps Run checks disabled with the allowlist hint (387ms)
ok   service worker reconnects after the daemon restarts and flushes queued frames in order (3995ms)
ok   fix check: the same click stops producing the TypeError after a patch, other failures stay visible, and reverting is detected (4434ms)
ok   console.error, XHR, network failure, CSP, submit and route are captured with sensitive values redacted (214ms)
ok   a terminated service worker wakes on the next page event, re-pairs from storage and keeps capturing (112ms)
ok   no raw fixture secret value appears in any bridge frame, daemon/fixture log, or MCP output (2ms)
E2E PASS — 16 steps, 408 bridge frames scanned
```

Other browsers: `browser: Google Chrome for Testing (Chrome/156.0.8078.4)`, `browser: Microsoft Edge (Edg/155.0.4283.45)` — same 16 steps.

## What this established

- **Pairing:** wrong token rejected and never rendered; correct token connects; token survives daemon and worker restarts.
- **Capture:** exceptions, rejections, console, fetch, XHR, network failure, asset 404, CSP, click, submit, route and navigation all reached MCP.
- **Redaction:** all fixture values and 11 canaries (query, auth header, form body, JSON, malformed JSON, console object, console URL, URL fragment, password input, CSP URL, localStorage) were absent from bridge frames, MCP output, logs and extension storage.
- **Regression check:** on a disposable fixture copy, the same click was repeated before and after patching `cart.js`. Only the TypeError was reported resolved; the 500, rejection, asset 404 and warning stayed visible. Reverting the patch brought the TypeError back. The browser's own error events agreed each time.

## Defects found and fixed

1. **Redaction leak.** The extended test failed in Chrome with `get_errors must not contain a raw fixture secret value (canary: form)`. `redact.ts` masked only query strings and valid JSON. URL fragments, form/`KEY=VALUE` bodies, malformed JSON, URLs in console text and secrets cut at 300 characters are now covered (`packages/core/tests/redact.test.ts`: 11 of 12 failed before, all pass after).
2. **Errors hidden after a worker restart.** A restarted service worker numbered navigations from 1, so `get_errors` hid new errors (15 groups stored, 14 shown). Fixed by D-026; the worker-termination step failed in all three browsers before and passes after.

## Not verified

- (Closed below, 25 Dec 2026) An agent diagnosing and fixing from a live capture.
- Headed use: runs were headless, the popup was opened as a tab, and the clipboard write was intercepted rather than read back from the system clipboard.
- (Closed below) Client buffer caps and reconnect backoff timing. Still open: clean install on a second machine.

## Re-verified after the modular split (D-027, 25 Dec 2026)

Oversized files were split into modules without intended behaviour changes. Build, typecheck and lint exit 0 (1 warning left: constant comparison in `page-hook/errors.ts:54`); tests: core 47, mcp-server 30 (the redaction invariant now runs in both contract files), extension 20. The 16-step browser test passes in Chrome 159, Edge 155 and Chrome for Testing 156.

## Live agent loop (25 Dec 2026)

`node packages/extension/tests/agent-loop.mjs` → `AGENT LOOP PASS`, run twice (before and after the side panel change). Browser: Chrome for Testing 156, headless. Agent: Claude Code CLI, model alias `sonnet`, fresh sessions, connected through the normal stdio proxy, limited to Inspect tools plus Read/Glob/Grep/Edit on a disposable fixture copy.

1. The page crashed on "Apply coupon"; the browser's own error event confirmed it.
2. Told only that "something broke", the agent read `get_errors` and `get_error`, opened `cart.js`, and guarded `data.cart.total` against the failed response.
3. The same click no longer crashed in the browser.
4. A second agent with Inspect read tools only answered FIXED, and listed the 500, the rejection, the missing image and the key warning as still failing.
5. No raw fixture value appeared in the second agent's tool output or in either answer. The first agent's file reads do contain fixture source, as expected.

Not covered: other agents (Codex, OpenCode) on live capture, and planted bugs other than this crash.

Buffer limits and retry timing are now covered by `tests/bridge-queue.test.ts` and `tests/mirror.test.ts`.
