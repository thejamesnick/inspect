# MCP Contract

Server name: **`inspect`**. Transport: stdio (local MCP server launched by OpenCode, one per open directory). The stdio process is a thin proxy to one shared detached daemon that owns the loopback WebSocket bridge and the store (D-021; see `Architecture-and-Data.md`).

## Tool naming

Tools are registered **without** a server prefix: `status`, `get_errors`, … OpenCode exposes them as `inspect_status`, `inspect_get_errors` etc., and in Code Mode groups them as `tools.inspect.get_errors(...)`. Docs and agent prompts refer to the OpenCode-facing names (`inspect_get_errors`). The examples below use the bare MCP tool names in `name` fields as registered on the server, with the OpenCode name noted once.

## Server instructions (returned on initialize)

Short text telling the agent:

> Inspect captures browser errors and client-side exposure findings from the user's real browser. Start with get_errors (ranked, deduplicated) and get_security_findings. Results are grouped; use get_error for full detail (stack, request, breadcrumbs) before editing code. Evidence is redacted — secret values are never available. Use wait_for_errors after a reload/fix instead of re-asking blindly. run_probes only works on user-allowlisted origins.

## Common rules

- All tools return MCP `content: [{type:"text", text}]` containing a compact markdown view, **and** `structuredContent` with the JSON shape documented here (MCP SDK output schema). OpenCode shows both; the text is what the model reads most comfortably.
- Errors are returned as tool errors (`isError: true`) with a short human message and a stable `code` in structured output: `NO_SUCH_SESSION`, `NO_SUCH_ERROR`, `NO_SUCH_FINDING`, `ORIGIN_NOT_ALLOWED`, `INVALID_ARGUMENT`, `RATE_LIMITED`, `BRIDGE_UNAVAILABLE`, `TIMEOUT_INVALID`.
- Every output passes the redaction invariant: no raw secret values, no Authorization/Cookie values, previews truncated & redacted.
- Session resolution: `sessionId` optional everywhere. When omitted: the **active session** = most recently updated session with `captureEnabled`; if none, latest updated session; if no sessions at all → `NO_SESSIONS` error text `"No browser session connected. Enable the Inspect extension on the page, or use the replay injector for tests."`

## Tools (v0)

### `status`  — OpenCode: `inspect_status`

Returns server/bridge/extension/store state. No args.

```json
{
  "serverVersion": "0.1.0",
  "protocol": 1,
  "bridge": { "state": "listening", "port": 43190, "extensionConnected": true, "extensionVersion": "0.1.0", "pairingRequired": false },
  "store": { "sessions": 1, "activeSessionId": "ab12:7", "errors": 12, "groups": 4, "findings": 3 },
  "allowlist": ["http://localhost:*", "http://127.0.0.1:*", "http://[::1]:*"],
  "capabilities": { "probes": true, "sourceMaps": false }
}
```
`bridge.state`: `listening | port-in-use | disabled`. `pairingRequired: true` when no extension has ever completed handshake and token exists (agent can tell user to pair).

### `list_sessions` — `inspect_list_sessions`

Args: `{ includeIdle?: boolean }` (default false → only sessions updated in last 10 min or captureEnabled). Returns `{ sessions: SessionSummary[] }` where SessionSummary = `Session` minus bulky fields + `{ counts: { groups, errors, findings, highOrCriticalFindings } }`.

### `get_errors` — `inspect_get_errors`

Args:
```ts
{
  sessionId?: string;
  includeNoise?: boolean;   // default false
  limit?: number;           // groups, default 20, max 50
  minSeverity?: "low"|"medium"|"high"|"critical"; // default "low" (i.e. all non-noise)
  since?: string;           // ISO ts; only groups with lastSeen >= since
}
```
Returns structured `{ sessionId, sessionUrl, generatedAt, totalGroups, shownGroups, groups: ErrorGroupSummary[], security?: SecuritySummary, hiddenNoiseCount }` and markdown report (per `Error-Report-Format.md`, error section). `ErrorGroupSummary` = group fields needed for the report (id, rank, severity, title, count, location, request, related, trigger, hint, noise). If a session has no errors → `groups: []` and text "No errors captured for <url>." (still include `security` summary if findings exist? No — security has its own tool; keep `get_errors` about errors, but include one line pointer `Security: 3 findings — use get_security_findings` when counts > 0). The `security` field is only that pointer summary.

### `get_error` — `inspect_get_error`

Args: `{ errorId: string; sessionId?: string }`. `errorId` = group id/fingerprint. Returns full group detail: message, severity, hint, primary + top 5 frames (`frames?: Frame[]` of representative event), all request info (redacted), occurrences summary (`count`, `firstSeen`, `lastSeen`, up to 5 sample occurrences with `ts`, `navId`, `pageUrl`), breadcrumbs (≤ 10 before first sample), related groups (`relatedGroupIds` with one-line summaries), navIds. Errors: `NO_SUCH_ERROR`.

### `wait_for_errors` — `inspect_wait_for_errors`

Args:
```ts
{
  sessionId?: string;
  afterSeq?: number;     // only consider events with seq > afterSeq; default 0 = any future mutation
  timeoutMs?: number;    // default 15000, max 60000, min 0 (0 = return immediately with current state)
  until?: "change" | "new-error" | "group-count-change"; // default "change"
}
```
Behaviour: registers waiter; returns when (a) a relevant store change occurs for the session (new error event, new group, count change; `new-error` = any new non-noise event; `group-count-change` = number of groups changed), or (b) timeout elapses, or (c) session cleared. Returns `{ changed: boolean, reason: "new-error"|"group-count-change"|"cleared"|"timeout", latestSeq, report: <same as get_errors with limit 20> }`. `afterSeq` lets the agent avoid waking on events it already saw. Tool execution timeout in OpenCode is long (12 h default), so 60 s cap is safe; agent should loop a few times at most and then fall back to asking the user to reproduce/reload.

### `clear_errors` — `inspect_clear_errors`

Args: `{ sessionId?: string; scope?: "errors" | "findings" | "all" }` (default `errors`... careful: freeing the agent's own slate mid-debug could hide bugs. Default `all`? Choose `all` default false? Let's define: default `all`, and the extension Clear button mirrors it; agent typically calls it before asking user to reload when starting a fresh debug round.) Also clears corresponding store slices only, keeps session, increments `clearedAt`. Returns `{ cleared: { errors: n, findings: m } }`. Waiters resolve with `cleared`.

### `get_security_findings` — `inspect_get_security_findings`

Args:
```ts
{
  sessionId?: string;
  severity?: ("critical"|"high"|"medium"|"low"|"info")[]; // default all
  category?: string[];          // SecurityFinding["category"]
  mode?: ("observed"|"probed")[];
  includeIgnored?: boolean;     // default false
  limit?: number;               // default 30, max 100
}
```
Returns structured `{ sessionId, sessionUrl, generatedAt, counts, findings: SecurityFinding[], allowlist }` and markdown "Exposure" section. If no findings: "No client-side exposure findings for <url>." and, when the session's origin is not allowlisted, a note that active probes are unavailable for it.

### `get_breadcrumbs` — `inspect_get_breadcrumbs`

Args: `{ sessionId?: string; navId?: number; around?: string /* ISO ts */; windowMs?: number /* default 15000, max 60000 */; limit?: number /* default 50 */ }`. Returns the breadcrumb ring (clicks, submits, navigations, route changes, request starts) around a time or for a nav. Useful when an error has no related group but the agent wants the user-action sequence.

### `run_probes` — `inspect_run_probes` (Phase 4; registered earlier returning `PROBES_NOT_AVAILABLE` if disabled? Prefer: register only when capability enabled, so catalog doesn't lie. Decide at build: `capabilities.probes` true when implemented; tool only listed when true.)

Args:
```ts
{
  origin: string;               // exact origin, e.g. "http://localhost:5173"
  confirmOrigin: string;        // must equal origin — explicit acknowledgement
  probes?: string[];            // optional subset of probe ids; default full pack
  sessionId?: string;           // context session for observed requests (auth replay needs it)
}
```
Returns `{ origin, probesRun: [{pack, at, requests}], findings: SecurityFinding[], refused?: none }` or error `ORIGIN_NOT_ALLOWED` with text listing allowlist source `~/.inspect/allowlist.json` and instruction: "Ask the user to add the origin to the allowlist via extension Options — you cannot add it." Errors: `RATE_LIMITED` (retry-after seconds included).

### `set_finding_ignored` — `inspect_set_finding_ignored` (Phase 4, small)

Args `{ findingId: string; ignored: boolean; reason?: string }`. Persists in memory for the session; hides from default findings list. (Optional but cheap; mark nice-to-have.)

## Structured output conventions

Every structured result includes `{ ok: true, tool, data }`? Prefer plain data with optional `error` only on failures (`isError: true` + `{ ok:false, code, message }`). Keep it simple: success = documented object; failure = tool error with text `"<CODE>: <message>"` and structured `{ error: { code, message, ...details } }`.

## OpenCode wiring

Verified against current OpenCode V2 docs (config uses `mcp.servers`, local servers are stdio commands):

Config (global `~/.config/opencode/opencode.json`, project `opencode.json` or `.opencode/opencode.json`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "inspect": {
        "type": "local",
        "command": ["node", "/Users/user/Desktop/Experiments/Inspect/packages/mcp-server/dist/index.js"],
        "cwd": "/Users/user/Desktop/Experiments/Inspect"
      }
    }
  }
}
```

Or via CLI (preserves unrelated config):

```sh
opencode mcp add inspect --global -- node /Users/user/Desktop/Experiments/Inspect/packages/mcp-server/dist/index.js
opencode mcp list   # expect: inspect connected
```

Notes for build time:
- Verified 25 Dec 2026 with OpenCode 2.6.6 and SDK 1.32.3: the SDK negotiates revision `2025-11-25` and `opencode mcp list` reports `inspect connected`; `"protocol": "legacy"` is **not** needed.
- OpenCode 2.6.6 starts a local server **once per open directory** (5 processes for 5 open directories) and ignores `pool: true` for servers on `2025-11-25` (logs: `mcp pool ignored: local server has no fixed cwd` / `server speaks an older protocol 2025-11-25`). Shared state across directories therefore comes from the daemon/proxy design (D-021), not from OpenCode pooling. Do not add `pool: true` in the committed config.
- Config changes reload live (no restart); `/reload` forces full reload.
- The extension opens `ws://127.0.0.1:43190`; the token is read from `~/.inspect/bridge.json` and pasted into extension Options once.
- Daemon control: `inspect-mcp daemon status` and `inspect-mcp daemon stop` (no token printed). Removing `~/.inspect` while a daemon runs requires stopping the daemon first (the daemon keeps its token in memory).

## Contract test checklist

- Each tool schema validates; unknown extra args rejected by SDK validation → `INVALID_ARGUMENT`.
- `get_errors` on empty store → clear no-sessions message, not a crash.
- Group limit + markdown ≤ 8 KB default, truncation note when exceeded.
- `wait_for_errors` resolves on injected event, on timeout, and on clear.
- `run_probes` refuses non-allowlisted origin without any network call (fixture server records zero hits).
- Redaction invariant across every tool output for fixture session.
- Tool list and descriptions match this document (snapshot test).
