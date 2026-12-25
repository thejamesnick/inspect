# Capture and Triage

How Inspect turns browser noise into a ranked, agent-usable list.

## Capture matrix (extension)

| Source | Hook | Data captured | Notes |
| --- | --- | --- | --- |
| Uncaught exceptions | `window.addEventListener('error')` + `error` event | message, filename, line, col, `error.stack` | Capture-phase listener at `document_start`; also catches resource load errors (`target` is element) → those become network-ish/`csp`/asset events with status absent |
| Unhandled rejections | `window.addEventListener('unhandledrejection')` | reason message + stack if Error, else safe-stringified preview | Truncate to 2 KB |
| `console.error` / `console.warn` | Wrap `console` methods | args serialised safely (Error → message+stack, objects → JSON preview ≤ 2 KB, DOM nodes → tag#id.class) | Keep original behaviour; never throw from wrapper; mark `console` category with level |
| Network failures | Wrap `fetch` + `XMLHttpRequest` | method, URL, status, duration, resource type, failure reason, redacted previews | Also observe `PerformanceObserver` resource entries? Not required v0. `sendBeacon` not hooked v0 |
| Failed subresources | `window` error listener with element target | tag, src/href, message | Treated as category `network`, `resourceType` from tag; noise-filterable |
| CSP violations | `securitypolicyviolation` event | directive, blockedURI, sourceFile, line, col | category `csp`, medium |
| Navigation | SPA history hooks (`pushState`, `replaceState`, `popstate`) + full loads | navId, from/to URL | Gives `route` breadcrumbs |
| Breadcrumbs | Click, submit, navigation, request start | selector (CSS path ≤ 120 chars), label text ≤ 80 chars, method+URL | Ring buffer 200/session; attached to each error as last ~10 ids within 15 s window; never input values |
| Framework/source context | — (deferred) | — | React/Vue-specific enrichments later |

Capture starts at `document_start` in MAIN world. It runs only on `http://` and `https://` tabs where the user enabled Inspect for that site (default proposal Q2; if changed, the hook code is the same and only the gate moves).

## Normalisation

Performed in `@inspect/core`:

1. **Message**: coerce to string, collapse whitespace, truncate 2 KB (store) / 160 chars (title). Strip volatile fragments only for the *fingerprint*, never from the stored message.
2. **Stack parsing**: support V8 (`at fn (url:line:col)`), Firefox/Safari (`fn@url:line:col`). Keep first 20 frames. Extract `fn`, `file`, `line`, `column`. Treat `eval`, `<anonymous>` consistently. Strip query/hash from files for fingerprinting.
3. **Primary frame**: first frame that is not inside Inspect's own hook code and not a known wrapper (e.g. promise machinery). For `console` events with a stack in args use that; else `source` from the event; else none.
4. **Request signature**: `METHOD + normalized path + status-or-failure`. Normalised path templates numeric ids, UUIDs, hex hashes ≥ 8 chars, and long random tokens in path segments (`/users/123` → `/users/:id`). Query params excluded from signature (they vary), kept redacted in URL for display.
5. **Page URL**: origin + path for display (query stripped for privacy unless needed; redacted anyway).

## Fingerprinting

```
fingerprint = sha1([
  category,
  normalizeVolatile(message),
  primaryFrame ? `${fileWithoutQuery}:${fn ?? ""}:${line ?? ""}` : "",
  request ? requestSignature : ""
].join("|")).hex.slice(0, 12)
```

`normalizeVolatile` replaces: UUIDs, 8+ char hex, standalone integers ≥ 3 digits, ISO timestamps, transient ids in quotes matching `id`-like keys, and common memory addresses. It does **not** lowercase or strip punctuation.

Consequences (intended): identical errors from the same file+line collapse into one group with `count`; same message from a different file/line stays separate; network errors group by route template + status so `/api/items/1` and `/api/items/2` both 500 collapse, while 500 vs 404 stay separate.

## Severity rubric (errors)

| Severity | Criteria |
| --- | --- |
| high | uncaught exception; unhandled rejection; network `5xx`; network failure (no response / timeout / CORS) on same-origin or `fetch`/`xhr` API request; CSP violation blocking a script/frame/connect |
| medium | explicit `console.error`; network `4xx` on API requests (not asset 404); CSP violation on non-blocking directive (img/style/report-only) |
| low | `console.warn`; asset `404`/failed asset (image/font/stylesheet/script chunk handled as high if dynamic import?) — dynamic import chunk failure = high; other assets low |
| noise (hidden) | classified by rules below; keeps its rubric severity but excluded from ranked list unless `include_noise` |

Empty `message` events or duplicate raw reports (same event observed by two hooks) are deduplicated by `(category, ts within 5ms, message, source)` before store insert.

## Ranking

1. `noise` last (excluded by default).
2. Severity order: `critical > high > medium > low > info`.
3. Correlated-with-higher: a group referenced by a higher-severity group via breadcrumbs (e.g. the 500 request that immediately preceded a TypeError) ranks above an uncorrelated group of the same severity — the pair should read as one story. Concretely, a `high` root error's directly preceding correlated network group keeps its own severity but is ordered next to it.
4. `count` descending.
5. `lastSeen` descending.
6. Fingerprint ascending (stable tiebreak).

## Correlation

For each error event with `ts`:

- **Breadcrumbs**: attach last ≤ 10 breadcrumbs from the previous 15 s (same navId preferred).
- **Root-cause link**: if the error is `exception`/`rejection`/`console` and there is a `network` group whose event occurred within 1500 ms before it on the same `navId`, add the network group id to `relatedGroupIds` and annotate the report line `related: <network group id>` (reason: `preceded-by-request`). If multiple, nearest wins.
- **Trigger link**: the nearest preceding click/submit breadcrumb within 15 s is shown as `trigger: click "Apply coupon" (button#apply)` in the report.
- Only the dependent group is linked by core's `correlateGroups` (the network side is not marked by the core pass). The MCP store symmetrizes `relatedGroupIds` when rendering, so both sides show each other (`related: [1]` on the 500 as in `Error-Report-Format.md`) and ranking's correlated-with-higher rule applies to the network group.

## Noise classification

Flags (stored in `noiseReason`), any one marks noise:

- Source/frame URL scheme is `chrome-extension://`, `moz-extension://`, `safari-extension://`, `webkit-masked-url:` (unless it is Inspect's own hook — hooks must never surface).
- Known browser-internal message patterns (e.g. "ResizeObserver loop limit exceeded", "Script error." with no source and cross-origin, "Extension context invalidated").
- Third-party analytics/ad/tag-manager/wallet-extension hosts from a small configurable list in core (default list kept short and documented in code; user can disable filtering in options later).
- `console.warn` from third-party script hosts matching the list.
- `favicon.ico` 404.

Noise is never discarded: it keeps counting, is returned only with `include_noise: true` (MCP) and is summarised as one collapsed line at the bottom of the copy report if present (`+ 4 noise groups hidden`).

## Heuristic hints

Short, labelled strings derived from category/message/status; stored as `hint` and rendered as `hint (heuristic): ...`. They never claim a confirmed cause.

Examples (table lives in core, golden-tested):

| Pattern | Hint |
| --- | --- |
| status 401/403 | Check session/auth token and whether the request includes credentials |
| status 429 | Rate limited — check retry/backoff |
| status 500–599 | Server error — look at server logs for this request id |
| fetch failure `cors` or message mentions CORS | Likely CORS/origin config or blocked by CSP — compare request origin with allowed origins |
| `TypeError: ... undefined/null` reading a property | Value may not be loaded yet or response shape differs — check the preceding request |
| `ChunkLoadError` / "Failed to fetch dynamically imported module" | Stale deploy or missing chunk — check build output/version |
| Hydration mismatch / "Text content does not match" | Server and client render differ — check conditional rendering/data |
| "Each child in a list should have a unique key" | Missing React key |
| CSP violation | Check `Content-Security-Policy` directives for the blocked resource |
| Network request failed with `ERR_NAME_NOT_RESOLVED`/`ERR_CONNECTION_REFUSED` | Target unreachable — is the server running / URL right? |

## Report derivation

Everything shown to the agent or copied is computed on demand from the store by `@inspect/core`'s `buildReport(storeSnapshot, options)`; there is no second code path. Format details in `Error-Report-Format.md`.

## Limits and performance

- Hook wrappers: try/catch around all serialisation; never block page; message/stack caps enforced in page before send.
- Serialisation of objects: depth ≤ 3, own enumerable keys only, functions/symbols labelled, circular refs `[Circular]`, total ≤ 2 KB.
- Per-batch send ≤ 50 events; flush on microtask/idle; server tolerant of bursts up to store caps.
- No source maps in v0 normalisation (frames carry generated locations; `mapped: false`); Phase 5 adds resolution.
