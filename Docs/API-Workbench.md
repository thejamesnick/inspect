# API Workbench

Pick up the requests your app already makes, inspect them, edit them, replay them, or send new ones — from the extension side panel or from the agent over MCP. For day-to-day "test my API" loops it replaces Postman; it is not a Postman clone.

## Why it belongs in Inspect

1. **Zero-setup history.** Every `fetch`/XHR the page makes is already hooked for errors; recording it as an exchange gives a live request log for free (method, URL, status, time, redacted bodies).
2. **Replay in the real browser session.** Cookies, same-site rules and CORS behave exactly as they do for the app. A replay from the page context carries the real session automatically.
3. **One shared surface for you and the agent.** The agent can list what the app called, replay it, send an edited request, and see the response — and you can do the same in the side panel and see each other's requests.
4. **Same rules engine.** Response bodies from sent requests are scanned by the observed exposure rules (sensitive JSON fields, verbose errors) so API testing feeds the security report.

**Honest limits vs Postman:** no team/cloud sharing, mock servers, monitors/scheduled runs, load testing, pre-request JS scripting, OAuth flow UI, GraphQL schema tooling, WebSockets/gRPC, or generated documentation. Those are not goals.

## Concepts

### Exchange

One HTTP request, whether observed from the page or sent by the workbench.

```ts
type Exchange = {
  id: string;                   // "<sessionId>#r<seq>"
  sessionId: string; navId?: number; ts: string;
  source: "observed" | "replay" | "direct" | "saved";
  request: {
    method: string;
    url: string;                // credentials/sensitive query masked
    headers: HeaderEntry[];     // names kept; sensitive values masked
    bodyPreview?: string;       // ≤ 8 KB, redacted
    bodySizeBytes?: number; bodyTruncated?: boolean;
  };
  response?: {
    status: number; statusText: string;
    headers: HeaderEntry[];
    bodyPreview?: string;       // ≤ 8 KB, redacted
    bodyKind: "json" | "text" | "binary" | "empty";
    bodySizeBytes: number; durationMs: number;
    cors?: { allowOrigin?: string; allowCredentials?: boolean };
  };
  failure?: { kind: "network" | "cors" | "timeout" | "aborted" | "tls" | "other"; message: string; corsPossible?: boolean };
  replayable: boolean;          // original descriptor still held in the page's in-memory replay cache
  replayedFrom?: string;        // exchange id if this was a replay
  relatedErrorGroupId?: string; // if the failure also appears in page error groups
  relatedFindingIds?: string[];
};

type HeaderEntry = { name: string; value: string };
// Sensitive header names (authorization, proxy-authorization, cookie, set-cookie, x-api-key, any name matching /token|secret|key/) → value shown as "••••" (scheme word kept, e.g. "Bearer ••••").
```

Per-session exchange ring: 200. Body previews: 8 KB max stored per side, redacted in the page for observed exchanges and in the server for sent ones.

### In-page replay cache (browser-context replay)

The MAIN-world hook keeps the last **50** request descriptors per page: method, URL, headers **including raw auth values**, and body (≤ 64 KB). They live only in page memory, keyed by exchange id, and reset on navigation. They are never sent over the bridge or stored by the server. When the server asks for a browser replay, the page applies edits to the cached descriptor (or builds a fresh one) and performs `fetch(..., {credentials: "include"})`. This is what lets the agent replay an authenticated request without ever seeing the token.

If the URL origin changes from the original exchange, original sensitive headers are dropped unless the caller explicitly passes `useOriginalAuth: true` (and the new origin is allowlisted).

### Saved requests, variables, environment

- `~/.inspect/requests.json` (mode 0600) — named `SavedRequest`s, shared by user and agent. No raw secrets allowed: values matching secret rules are rejected with `INVALID_ARGUMENT` and told to use `{{env.NAME}}`.
- `~/.inspect/env.json` (mode 0600) — user-edited JSON object `{ "API_TOKEN": "…", "BASE_URL": "http://localhost:5188" }`. Templating: `{{env.NAME}}` in URL, header values, body. Server resolves values in memory, never returns them; any resolved value of length ≥ 8 is added to the ephemeral redaction set for that exchange's response. `list_saved_requests` returns env variable *names* only.

```ts
type SavedRequest = {
  name: string;                 // unique, /^[a-z0-9][a-z0-9_-]{0,59}$/
  description?: string;
  request: {
    method: string; url: string;           // usually with {{env.BASE_URL}}
    headers?: Record<string,string>;
    body?: string;
    mode?: "browser" | "direct";
  };
  assertions?: Assertion[];
  createdAt: string; updatedAt: string;
};

type Assertion =
  | { type: "status"; equals: number }
  | { type: "header"; name: string; contains: string }
  | { type: "jsonPath"; path: string; exists?: boolean; equals?: unknown }   // simple subset: $.a.b[0].c
  | { type: "maxDurationMs"; lte: number }
  | { type: "bodyContains"; text: string };
```

## Sending

`send_request` supports two transports:

| Mode | Where it runs | Credentials | CORS | Use for |
| --- | --- | --- | --- | --- |
| `browser` (default when a live session + extension are connected) | MAIN world of the active tab | Real cookies via `credentials:"include"`; cached original headers on replay | Applies exactly as the app experiences it (preflight included) | Testing what the real client can do; replaying authenticated calls |
| `direct` | Node `fetch` in the MCP server | None unless headers say so (e.g. `Authorization: Bearer {{env.TOKEN}}`) | Not applicable (server-side) | Public/dev endpoints, testing server behaviour without CORS, quick checks when no browser connected |

In browser mode a `TypeError: Failed to fetch` from fetch carries no detail; the result reports `failure.kind: "cors"` only when the extension observed a CORS/preflight error from the page console; otherwise `kind: "network"` with `corsPossible: true` and a hint to check CORS/console. (The failed fetch also shows up in `get_errors`.)

### Inputs

```ts
send_request({
  sessionId?: string;
  exchangeId?: string;            // replay base (browser mode reads descriptor from page cache)
  savedRequest?: string;          // or start from a saved request (env resolved, assertions evaluated)
  mode?: "browser" | "direct";    // default: browser when live session+extension, else direct
  request?: {                     // overrides / full request when no base
    method?: string; url?: string; path?: string; query?: Record<string,string>;
    headers?: Record<string,string>; body?: string;
    removeHeaders?: string[];
  };
  useOriginalAuth?: boolean;      // default true only when the replayed URL keeps the original origin
  allowMutation?: boolean;        // MUST be true for POST, PUT, PATCH, DELETE
  timeoutMs?: number;             // default 15000, max 30000
})
```

### Result

```ts
type SendRequestResult = {
  exchange: Exchange;             // stored in history like any other
  body?: string;                  // up to 8 KB redacted preview (same as exchange.response.bodyPreview)
  truncated?: boolean;
  assertions?: Array<{ assertion: Assertion; passed: boolean; actual?: unknown; note?: string }>;
  hint?: string;                  // e.g., CORS hint, 401 hint
};
```

Markdown text output: one exchange block (see example below) plus assertions and hint.

### Guardrails

- **Allowlist required** for the target URL origin in both modes (same `~/.inspect/allowlist.json`, default loopback only; agent cannot add entries). Browser-mode still requires the target to be allowlisted even when sent from an enabled tab.
- **Mutations gated:** POST/PUT/PATCH/DELETE refused unless `allowMutation: true` (`MUTATION_NOT_CONFIRMED`). A saved request's method does not bypass this. No automatic retry of non-idempotent requests on timeout — result says outcome unknown.
- **Limits:** 60 requests/min/origin; request body ≤ 64 KB; response preview ≤ 8 KB; timeout default 15 s, max 30 s; no cross-origin redirect following (3xx returned with `location` header, not followed).
- **Headers:** sensitive header values masked in every stored/returned exchange. No `Cookie` header can be supplied by the agent in direct mode unless it comes from `{{env.NAME}}` or is an observed request replayed in browser mode (attempting a raw `Cookie`/`Authorization` literal header in `request.headers` is allowed for the single request but masked afterwards — the agent already had to know the value, so nothing new is exposed; env templating is preferred).
- **Evidence counts:** server keeps a counter/list of mutation calls per session (exposed in `status.mutations`) so the user can audit what the agent sent.

### Browser-mode wire messages (bridge v1)

Server → extension: `{v:1, type:"http_request", requestId, spec:{ exchangeId?, method, url, headers?, body?, removeHeaders?, useOriginalAuth?, credentials, timeoutMs }}`
Extension → server: `{v:1, type:"http_result", requestId, ok, status?, statusText?, headers?, bodyText?, failure?}` (body text ≤ 64 KB on the wire; server redacts/truncates before storing). Extension rejects immediately if the site's capture toggle is off or no tab/session matches (`failure: {kind:"other", message:"SITE_CAPTURE_OFF"}`).

## MCP tools (additions to `MCP-Contract.md`)

| Tool (OpenCode name) | Purpose |
| --- | --- |
| `list_requests` (`inspect_list_requests`) | Filter/read exchange history: `{sessionId?, method?, status?, statusMin?, statusMax?, urlContains?, failedOnly?, source?, since?, limit? (default 20, max 100)}` → table rows: id, ts, method, url, status/failure, ms, source, replayable |
| `get_request` (`inspect_get_request`) | Full exchange by id: request/response headers (masked), redacted body preview, timing, related error/finding ids, replayable flag. Errors: `NO_SUCH_REQUEST`, `NO_SUCH_SESSION` |
| `send_request` (`inspect_send_request`) | Inputs/result above. Errors: `ORIGIN_NOT_ALLOWED`, `MUTATION_NOT_CONFIRMED`, `SAVED_REQUEST_NOT_FOUND`, `ENV_VAR_MISSING` (lists name), `EXTENSION_UNAVAILABLE`, `SITE_CAPTURE_OFF`, `RATE_LIMITED`, `TIMEOUT`, `INVALID_ARGUMENT` |
| `list_saved_requests` | `{requests: SavedRequest[], envVars: string[]}` |
| `save_request` | Upsert `{name, description?, request, assertions?}`; validates name, URL, refuses secret-looking literals in url/headers/body (tells caller to use `{{env.NAME}}`); persists `~/.inspect/requests.json` |
| `delete_saved_request` | `{name}`; idempotent-ish (returns `SAVED_REQUEST_NOT_FOUND` if absent) |

`status` gains `workbench: { exchanges, savedRequests, mutations }`.

## Extension UI

Add a Chrome **side panel** (requested from the popup: "Open requests") because a composer needs room:

- **History tab:** filter chips (All / Failed / 4xx–5xx), rows `POST /api/cart/apply-coupon 500 · 184 ms · observed`; click → detail pane (request/response headers and redacted previews, related error, Replay button enabled when `replayable`).
- **Composer tab:** method select, URL, query/headers/body editors (JSON textarea), mode toggle Browser / Direct, Send; response pane: status pill, duration, headers, pretty-printed ≤ 8 KB redacted body; "Save request" (prompts name, keeps `{{env.NAME}}` placeholders as typed; warns if literal looks secret); "Copy as cURL" (available only with placeholders, never with raw env values — copies masked/stripped command).
- **Saved tab:** list saved requests, Run (browser/direct as configured), shows pass/fail assertions, Delete.
- **Environment card (Options):** edits `~/.inspect/env.json` names/values locally? Extension cannot read/write `~/.inspect` directly (no file permission). So: options shows **instructions + "Copy env template"** and the MCP server owns those files; an MCP `set_env` tool is deliberately not provided in v0 (agent asking user to edit the file is safer). Document this limitation clearly in UI.
- Same redaction everywhere: response panes show masked headers and redacted bodies only.

## Relation to security probes

Security probes (`Security-Checks.md`) remain GET/HEAD-only and unchanged. The workbench is the one place arbitrary methods are allowed, and only with `allowMutation: true` on an allowlisted origin. Both share the allowlist, the loopback HTTP client/safety helpers, and the observed-rule engine over responses.

## Fixture additions (`fixtures/broken-app`)

- `GET /api/items` → 200 JSON list; `POST /api/items` → 201 echoes created item; `DELETE /api/items/:id` → 204. Server logs every hit so tests can prove which methods arrived.
- `GET /api/me` → 200 only with `Authorization: Bearer fixture-token` (not a real credential), 401 otherwise; `POST /api/me/name` echoes body.
- `GET /api/slow?ms=…` → delayed response (timeout tests).
- `GET /api/verbose-error` → 500 with stack trace body (rule test).
- Echo endpoint `ANY /api/echo` returns method, headers received (minus secrets? fixture echoes for tests only; fine), body — lets tests verify replay headers/cookies.
- CORS behaviour: `/api/cors-reflect` reflects Origin; `/api/cors-strict` allows only the fixture origin.

## Acceptance tests

- W1 Every fetch/XHR becomes an Exchange with correct method/url/status/ms; failures recorded with reason; sensitive headers masked.
- W2 `list_requests` filters and `get_request` details match store; limit caps enforced.
- W3 Browser replay of `GET /api/me` succeeds using page cookies/original Authorization without any raw token in MCP args/output/history (fixture checks header arrived; invariant test checks transcript).
- W4 Direct send with `{{env.X}}` resolves server-side, returns masked body/headers; missing env var → `ENV_VAR_MISSING`.
- W5 `POST /api/items` refused without `allowMutation` (fixture hit counter unchanged), succeeds with it; DELETE same; timeout on POST is reported unknown, never retried.
- W6 Non-allowlisted target refused in both modes before any socket; cross-origin redirect returned unfollowed.
- W7 `save_request` rejects raw secret-looking literal; saved placeholder request round-trips; env names listed, values never.
- W8 Assertions evaluate correctly (pass and fail cases each type).
- W9 Response with `password_hash` / verbose stack produces findings linked to the exchange.
- W10 Side panel manual checklist (history, replay, composer, save, assertions display).
- W11 Agent proof: agent uses `list_requests` → `send_request` replay → `save_request` with an assertion → `send_request` saved; never sees env value or token.

## Out of scope / later

OpenAPI/Swagger import and endpoint coverage; WebSocket tester; GraphQL-aware editor; auth/OAuth flow UI; cookie jar editor; collections folders/sharing; scripted pre-request tests; scheduled runs.
