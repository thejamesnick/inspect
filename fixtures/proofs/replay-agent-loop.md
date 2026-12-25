# Proof — replay fixture through OpenCode MCP tools (25 Dec 2026)

Environment: macOS, Node 24.21.0, OpenCode 2.6.6 (shared background service), `@modelcontextprotocol/sdk` 1.32.3 (revision `2025-11-25`), Inspect daemon + stdio proxies (D-021).

## Wiring

```
$ opencode mcp add inspect --global --env INSPECT_DEBUG=0 -- node /Users/user/Desktop/Experiments/Inspect/packages/mcp-server/dist/index.js
open MCP server "inspect" added to ~/.config/opencode/opencode.json
$ opencode mcp list
✓ inspect  connected
```

OpenCode launches one local server per open directory. With the daemon/proxy split, two proxies (`node …/dist/index.js`) share one detached daemon (`node …/dist/index.js daemon`, pid 49678) that owns `127.0.0.1:43190`; `bridge.json` records that daemon pid. A tool call in this workspace now reports `bridge.state: "listening"` (before D-021 it reported `port-in-use` with an empty store while another directory's process held the port).

## Baseline capture

```
$ node packages/mcp-server/dist/index.js replay fixtures/broken-app/events.jsonl
replayed session fixture:1: 10 events, 4 breadcrumbs, 6 findings
```

`inspect_status` → `{bridge:{state:"listening",port:43190,extensionConnected:false,pairingRequired:true}, store:{sessions:1,…}}` after replay; pairingRequired becomes false because the replay hello is an extension-role handshake.

`inspect_get_errors({})` (structured excerpt):

```
totalGroups: 5   hiddenNoiseCount: 1   (favicon 404 hidden)
[1] HIGH  Uncaught TypeError: Cannot read properties of undefined (reading 'total')   ×3
    location: /cart.js:17:26  trigger: click "Apply coupon" (button#apply-coupon)  related: [2] (POST … 500)
[2] HIGH  POST /api/cart/apply-coupon → 500   ×1   related: [1]
    response (redacted): {"error":"coupon_expired","coupon":"SAVE10","debug":"Error: coupon expired ..."}
[3] HIGH  Uncaught (in promise) Error: inventory sync failed   ×1   at /app.js:27:17
[4] LOW   Warning: Each child in a list should have a unique "key" prop.   ×3   at /app.js:20:3
[5] LOW   GET /img/logo.png → 404   ×1
```

`inspect_get_error({errorId:"636aab6383a2"})`:

```
severity: high   occurrences: count 3, 10:00:04.300Z–10:00:06.300Z, navIds [1]
frames: [ {file: "http://127.0.0.1:5188/cart.js", line: 17, column: 26},
          {fn: "applyCoupon", file: "http://127.0.0.1:5188/cart.js", line: 16, column: 5} ]
breadcrumbs before first occurrence: bc-nav-1, bc-req-profile, bc-click, bc-req-coupon
related: [{id:"cdd466b92f1c", severity:"high", title:"POST /api/cart/apply-coupon → 500"}]
```

Agent conclusion from evidence: the click on `button#apply-coupon` triggers the coupon POST, which returns 500 with a stack trace; the callback then reads `data.cart.total` in `cart.js:17` and throws a TypeError. The 500 and the TypeError read as one story (bidirectional `relatedGroupIds`).

`inspect_get_security_findings({})`:

```
counts: {critical: 2, high: 2, medium: 2, low: 0, info: 0}   probesAvailable: false
secret.stripe-live-secret            critical certain observed  http://127.0.0.1:5188/ (response-body line 14 col 38)   evidence: sk_live_••••••••0001
disclosure.sensitive-json-field      critical certain observed  /api/profile field password_hash  evidence: "password_hash": •••• (redacted, length 68)
disclosure.git-or-env-served         high     likely  observed  /.env  evidence: env-style content: 3 KEY=VALUE lines (values hidden)
secret.generic-assignment            high     possible observed /app.js line 5 col 17  evidence: f3a9••••••••9788
headers.dangerous-cors               medium   certain observed  /api/cors-reflect  evidence: Access-Control-Allow-Origin: * · Access-Control-Allow-Credentials: true
disclosure.verbose-stacktrace        medium   likely  observed  /api/cart/apply-coupon  evidence: at applyCoupon (/srv/app/cart.js:42:11) …
```

Negative fixtures: `AKIAIOSFODNN7EXAMPLE` and `pk_live_TESTONLYpublishable000` produced no findings (rule list contains exactly the six above).

`inspect_get_breadcrumbs({around:"2026-12-25T10:00:04.300Z", windowMs:1000})` → `bc-click` (click) then `bc-req-coupon` (request).

Redaction check over all four outputs: `false` for any occurrence of `TESTONLY`, `fixturefixture`, or the full `f3a9…9788` value.

## Evidence-based fix delta + live wait

After a second replay (`events-after-reload.jsonl`, nav 2, same session, TypeError no longer thrown):

`inspect_get_errors({})` →

```
totalGroups: 4
delta: { sinceNav: 2,
         resolved: [{ severity: "high", title: "Uncaught TypeError: Cannot read properties of undefined (reading 'total')" }],
         remaining: 4, newGroupIds: [] }
[1] POST /api/cart/apply-coupon → 500  ×2;  [2] rejection ×2;  [3] key warning ×4;  [4] /img/logo.png 404 ×2
```

`inspect_wait_for_errors({afterSeq:15, timeoutMs:20000, until:"new-error"})` started before the reload replay completed →

```
{ changed: true, reason: "new-error", latestSeq: 20, previousLatestSeq: 15,
  delta: { sinceNav: 2, resolved: [TypeError], remaining: 4, newGroupIds: [] } }
```

This is evidence that the TypeError was not re-observed after reload (reported as resolved), while the other four groups remain. `clear_errors` was not used and would not count as proof.

## Not yet covered in this proof

- Active probes (`run_probes`, phase 4) are not implemented or registered (`capabilities.probes=false`); the non-allowlisted-origin refusal in the full MVP gate is pending phase 4.
- This is the replay half of the agent-loop proof (`Tests-and-Release.md` §5). The live Chrome extension run is still pending (section 3).
