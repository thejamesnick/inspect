# Report Format

One formatter in `@inspect/core` produces both the markdown view (MCP text content + copyable clipboard report) and the structured JSON. The copy report is always the same formatter with `mode: "copy"` (includes both sections, tighter limits).

## Error section (markdown)

```md
## Errors — http://localhost:5173/checkout
3 groups · 59 events · captured 14:02:11–14:04:30 UTC · session ab12:7

[1] HIGH  TypeError: Cannot read properties of undefined (reading 'total')   ×47
    at CartSummary (src/components/CartSummary.tsx:42:18)
    trigger: click "Apply coupon" (button#apply-coupon)
    hint (heuristic): value may not be loaded yet or response shape differs — check the preceding request
    related: [2]

[2] HIGH  POST /api/cart/apply-coupon → 500   ×12
    request: POST http://localhost:5173/api/cart/apply-coupon · 184 ms · application/json
    body (redacted): {"code":"SAVE10"}
    response (redacted): {"error":"coupon_expired"}
    hint (heuristic): server error — look at server logs for this request id
    related: [1]

[3] LOW   Warning: Each child in a list should have a unique "key" prop   ×3
    at ProductList (src/components/ProductList.tsx:17:5)
    hint (heuristic): missing React key

+ 4 noise groups hidden (extension scripts, analytics, favicon) — pass include_noise to see them
```

Rules:
- Header line: `## Errors — <pageUrl>`; second line: counts + capture window UTC + session id.
- Group header line: `[rank] SEVERITY  <title>   ×<count>` (two spaces before ×).
- Location: `at <fn> (<file>:<line>:<column>)` where file is path-only when same-origin as page (absolute URL otherwise); omit `at …` when no location, show `(no location)` only if message lacks it.
- Request line: `<METHOD> <url> → <status|failure>`; detail lines: duration, content type, redacted body previews (each ≤ 200 chars in markdown, full 2 KB in JSON).
- Related: `related: [2]` (rank numbers); trigger breadcrumb line; hint line always labelled `(heuristic)`.
- Noise summary single line if hidden groups exist.
- Truncation: after `limit` groups, line `… and N more groups (raise limit or call get_errors with filters)`; markdown hard cap 8 KB default → cut further groups and note.
- Security pointer line (in `get_errors` text only): `Exposure: 3 findings — use inspect_get_security_findings`.

Multiple occurrences: samples (types/timestamps) summarised only in `get_error` detail, not the main list.

## Exposure section (markdown)

```md
## Exposure — http://localhost:5173
3 findings (1 critical · 0 high · 2 medium) · passive rules on observed data

[1] CRITICAL  secret.stripe-live-secret — Stripe live secret key in delivered JavaScript
    where: http://localhost:5173/assets/app.js:1:48213 (script)
    evidence: sk_live_••••••••4f2a (masked, length 107)
    confidence: likely · mode: observed
    why: a live Stripe secret key can charge customers and read account data.
    fix: remove it from client code, rotate the key in Stripe, and keep it server-side.

[2] MEDIUM  cors.reflects-arbitrary-origin — API reflects any Origin
    where: GET /api/cart (response header)
    evidence: Origin: https://inspect-canary.invalid → Access-Control-Allow-Origin: https://inspect-canary.invalid
    confidence: certain · mode: probed
    fix: allowlist trusted origins only; never reflect Origin with credentials.

[3] MEDIUM  headers.missing-csp — No Content-Security-Policy on document
    where: http://localhost:5173/checkout (response header)
    confidence: certain · mode: observed
    fix: send a restrictive Content-Security-Policy from the server.

Note: header/CSP findings are skipped on localhost dev origins unless "strict localhost" is enabled.
```

Rules: order by severity then confidence then firstSeen; `evidence` always masked; probed findings marked `mode: probed`; one-line `why` and `fix` from rule table. Probes never send OPTIONS or any non-GET/HEAD method.

## Copyable full report

What the side panel **Copy all** button puts on the clipboard (and what a manual fallback paste looks like):

```md
# Inspect report — checkout
Page: http://localhost:5173/checkout
Session: ab12:7 · Events: 59 · Captured: 14:02:11–14:04:30 UTC · Generated: 14:04:35 UTC
(secret values are masked; request/response previews are redacted)

## Errors (3 groups · 59 events)
[1] HIGH  TypeError: Cannot read properties of undefined (reading 'total')   ×47
    at CartSummary (src/components/CartSummary.tsx:42:18)
    trigger: click "Apply coupon" (button#apply-coupon)
    hint (heuristic): value may not be loaded yet or response shape differs — check the preceding request
    related: [2]

[2] …

## Exposure (3 findings: 1 critical, 0 high, 2 medium)
[1] CRITICAL …

## Notes
- 4 noise groups hidden. Active probes were not run.
```

- Copy report includes **both** sections whenever either is non-empty; empty sections are omitted with a single line (`## Errors — none captured`).
- Clipboard size cap: 12000 chars (trim lower-ranked items with a truncation note).
- No raw headers, cookies or secret values ever; same formatter as MCP.

## Canonical JSON (structuredContent of `get_errors` / `get_error` / `get_security_findings`)

```ts
type ErrorsResult = {
  sessionId: string; sessionUrl: string; generatedAt: string;
  totalGroups: number; shownGroups: number;
  hiddenNoiseCount: number;
  groups: Array<{
    id: string; rank: number; severity: Severity; title: string; message: string;
    count: number; firstSeen: string; lastSeen: string;
    location?: { fn?: string; file?: string; line?: number; column?: number; mapped: boolean };
    request?: { method: string; url: string; status?: number; failure?: string; durationMs?: number; contentType?: string; requestBodyPreview?: string; responseBodyPreview?: string; sameOrigin: boolean };
    trigger?: Breadcrumb; hint?: string;
    relatedGroupIds: string[];
    noise: boolean; noiseReason?: string;
    sampleEventIds: string[];
  }>;
  securityPointer?: { total: number; criticalOrHigh: number; tool: "get_security_findings" };
};

type ErrorDetailResult = {
  sessionId: string; group: ErrorsResult["groups"][number];
  frames: Frame[];
  occurrenceSamples: Array<{ eventId: string; ts: string; navId: number; pageUrl: string }>;
  breadcrumbs: Breadcrumb[];
  related: Array<{ id: string; severity: Severity; title: string }>;
};

type FindingsResult = {
  sessionId: string; sessionUrl: string; generatedAt: string;
  counts: { critical: number; high: number; medium: number; low: number; info: number };
  findings: SecurityFinding[];   // schema in Security-Checks.md (+ count)
  allowlist: string[];
  probesAvailable: boolean;
};
```

Notes:
- JSON drops markdown conveniences (rank numbers etc. stay because agents reference `[1]`).
- `SecurityFinding.maskedEvidence` is the only representation of a value; `evidenceHash` 16 hex is for dedupe/ignore only.
- Schema version field `format: "inspect/1"` at top-level of structured outputs to allow evolution.
- Golden files in `fixtures/golden/` are the source of truth for both markdown and JSON — update docs when changing formatter intentionally.
