# Exposure and Security Checks

Inspect's second pillar: tell the user and the agent what the client is leaking or exposing, with masked evidence and honest confidence. It is a scoped self-check tool for apps the user owns — not a pentest suite.

## Principles

1. **Own apps, explicitly allowlisted.** Passive checks run on observed data. Active probes run only against origins in the allowlist (`~/.inspect/allowlist.json`). Default allowlist = loopback only (`http://localhost:*`, `http://127.0.0.1:*`, `http://[::1]:*`). The agent cannot add origins to the allowlist.
2. **Read-only.** GET/HEAD only for probes; never replay POST/PUT/PATCH/DELETE; never send exploit payloads; never fuzz; never attempt login or credential attacks.
3. **Never store or emit the raw secret.** A finding stores `evidenceHash` (SHA-256 of the raw value, salted with a per-install random salt kept in memory only for v0… if salt is lost dedupe degrades, never the value), `maskedEvidence`, `valueLength`, and location. Raw values are discarded when the rule fires and never enter the store, MCP, logs, or clipboard.
4. **Confidence is explicit.** `certain` (pattern is unambiguous, e.g. PEM private key block), `likely` (provider-prefixed secret, high-entropy string near a secret-like key name), `possible` (heuristic: `.env`-like file served, JWT with internal-looking claims). Publishable identifiers are excluded by rule, not by "probably fine".
5. **Evidence answers where, not just what.** Every finding has `where` (URL + line/column when known, location type: document/script/sourcemap/header/cookie/response-body/request-url/storage) and the session/request context.

## Finding schema

```ts
type SecurityFinding = {
  id: string;                       // "<sessionId>#f<seq>" or stable hash for replay/dedupe
  sessionId: string;
  ruleId: string;                   // e.g. "secret.aws-access-key-id", "cors.wildcard-credentials"
  title: string;
  category: "secret-exposure" | "transport" | "headers" | "cors" | "cookies"
          | "auth" | "information-disclosure" | "misconfiguration";
  severity: "critical" | "high" | "medium" | "low" | "info";
  confidence: "certain" | "likely" | "possible";
  mode: "observed" | "probed";
  where: {
    url: string;                    // redacted
    origin: string;
    line?: number; column?: number;
    location: "document" | "script" | "sourcemap" | "header" | "cookie" | "storage"
            | "response-body" | "request-url" | "inline-script" | "other";
    field?: string;                 // e.g. "Authorization", "Set-Cookie: sid"
    requestMethod?: string;
  };
  maskedEvidence: string;           // e.g. "sk_live_••••••••4f2a", "Origin: https://evil.example → ACAO: *" 
  evidenceHash: string;             // sha256(value + per-process salt) prefix 16 hex
  valueLength?: number;
  description: string;
  remediation: string;
  affectsOrigin: string;            // origin whose config/content is implicated (not the allowlist)
  relatedErrorGroupIds?: string[];
  ignored?: boolean;
  ts: string;
};

type SecurityReport = {
  sessionId: string; generatedAt: string;
  findings: SecurityFinding[];      // ranked: severity, then confidence, then count/firstSeen
  counts: { critical: number; high: number; medium: number; low: number; info: number };
  probesRun?: { pack: string; origin: string; at: string; requests: number }[];
};
```

Dedupe: `(sessionId, ruleId, where.url+location+field, evidenceHash)` merges into one finding with count stored separately (`count` field added in store, not in schema above).

## Masking rule

Keep the provider-identifying prefix (≤ 10 chars, e.g. `sk_live_`, `AKIA`, `ghp_`), replace the middle with `•` (U+2022), keep the last 4 chars only if the value is ≥ 16 chars, else show only prefix + bullets. Never show > 40 % of the value. `valueLength` is kept so the agent can tell a short vs long secret. URLs with embedded credentials are displayed as `user:••••@host`.

## Passive (observed) rules

Run in `@inspect/core` over content the extension already sees: HTML document text, inline scripts, loaded same-origin/cross-origin script response bodies (captured from our fetch/XHR hook only for requests the page itself made; script tag resource bodies via hooking `fetch` can't see native `<script src>` loads — Phase 3 extension additionally fetches script text for same-origin scripts? **No**: avoid extra requests by default; instead read `document.documentElement.innerHTML` for inline content and hook XHR/fetch response text for API responses. For external static JS bundles, scan text retrieved via page-context `fetch` only when the extension is enabled for the site — documented as a design allowance: same-origin script re-fetch is passive-equivalent. See Q below).
Also headers from captured fetch/XHR responses for safe/allowlisted header names, request URLs, and storage values the page reads/writes (hook `localStorage.setItem`/`sessionStorage.setItem` keys+values in MAIN world) — only values that match secret rules are hashed/masked; others never leave the page.

### Secret patterns (v0 list — extend carefully, add tests)

| Rule id | Pattern sketch | Class | Severity | Confidence |
| --- | --- | --- | --- | --- |
| `secret.pem-private-key` | `-----BEGIN (RSA|EC|DSA|OPENSSH|PGP) PRIVATE KEY-----` | secret | critical | certain |
| `secret.stripe-live-secret` | `sk_live_[0-9a-zA-Z]{16,}` (plus restricted `rk_live_`) | secret | critical | certain |
| `secret.stripe-publishable` | `pk_live_`, `pk_test_` | publishable — **not a finding** (rule records nothing) | — | — |
| `secret.aws-access-key-id` | `AKIA`/`ASIA` + 16 upper alnum, exclude known example values (`AKIA…EXAMPLE`) | secret | critical | likely |
| `secret.aws-secret-access-key` | 40-char base64-ish near `aws_secret_access_key`/secret key context | secret | critical | possible/likely |
| `secret.github-token` | `ghp_`, `gho_`, `ghu_`, `ghs_`, `github_pat_` + length | secret | critical | likely |
| `secret.slack-token` | `xox[baprs]-…` | secret | critical | likely |
| `secret.openai-style` | `sk-` + 20+ chars (non-Stripe context) / `sk-proj-` | secret | critical | likely |
| `secret.google-api-key` | `AIza[0-9A-Za-z_-]{35}` | identifier with quota risk; **not flagged by default** (publishable-ish) unless alongside secret context | info only, off by default | possible |
| `secret.supabase-service-role` | JWT with `"role":"service_role"` | secret | critical | certain |
| `secret.supabase-anon` | JWT with `"role":"anon"` | publishable | — | — |
| `secret.jwt-sensitive` | JWT whose decoded payload has `role` admin/service/internal or `iss` matching app, no expiry? | secret (leak of token) | high | possible |
| `secret.generic-assignment` | high-entropy ≥ 24 chars assigned to names like `apiKey`, `secret`, `token`, `password`, `privateKey`, `clientSecret`, `serviceRole` in JS/env-like JSON; excludes placeholders (`YOUR_`, `xxx`, `example`, `changeme`, `process.env.`) | secret | high | possible |
| `secret.connection-string` | `postgres://`, `mysql://`, `mongodb+srv://`, `redis://` with credentials | secret | high | likely |
| `secret.basic-auth-url` | `https://user:pass@host` | secret | medium | certain |
| `secret.private-ip-or-internal-host`? | — | skip v0 | — | — |

Publishable identifiers (Stripe pk_, Firebase apiKey in config, Supabase anon, Sentry DSN, PostHog key, reCAPTCHA site key, Google `AIza`) are explicitly **not** secret findings (optionally an `info` "public identifier" note; off by default) to keep signal high.

### Content and config rules

| Rule id | What is checked | Severity | Mode |
| --- | --- | --- | --- |
| `disclosure.verbose-stacktrace` | Response body (same-origin) contains stack trace tokens (`at Foo (…:line:col)`, `Traceback (most recent call last)`, `SQLSTATE`, `You have an error in your SQL syntax`, `Warning: mysql…`, `Cannot read properties`) | medium | observed |
| `disclosure.sensitive-json-field` | JSON response keys matching `password`, `password_hash`, `passwd`, `secret`, `api_key`, `apikey`, `private_key`, `ssn`, `credit_card`, `cvv`, `access_token`, `refresh_token`, `session_token` (value non-null) | high (critical if password/hash/secret names) | observed |
| `disclosure.sourcemap-public` | `//# sourceMappingURL=` present in a production-looking page (non-localhost) and referenced .map not 404 (accessible) → also probe | low/medium | observed/probed |
| `disclosure.git-or-env-served` | Response body looks like `.env` (`KEY=VALUE` lines with secret-like keys), `.git/config` (`[core]`), or directory listing (`Index of /`) | high | observed |
| `disclosure.server-version` | Response `Server`/`X-Powered-By` reveals version; low-value info | info/low | observed |
| `headers.missing-csp` | No `Content-Security-Policy` on html document response (skip on localhost) | medium | observed |
| `headers.missing-hsts` | HTTPS response lacks `Strict-Transport-Security` (skip localhost) | low/medium | observed |
| `headers.missing-xcto` | No `X-Content-Type-Options: nosniff` | low | observed |
| `headers.missing-frame-protection` | Neither `X-Frame-Options` nor CSP `frame-ancestors` | medium | observed |
| `headers.missing-referrer-policy` | No `Referrer-Policy` | low | observed |
| `headers.missing-permissions-policy` | No `Permissions-Policy` | info | observed |
| `headers.dangerous-cors` | `Access-Control-Allow-Origin: *` together with `Access-Control-Allow-Origin` reflecting arbitrary origin; `*` with `Allow-Credentials: true` (invalid per spec but indicates intent) | medium | observed |
| `cookies.insecure-session-cookie` | `Set-Cookie` whose name looks like a session/auth cookie (`session`, `sid`, `token`, `auth`, `jwt`, `connect.sid`) lacking `Secure` (on https), `HttpOnly`, or `SameSite` | medium | observed |
| `transport.plain-http` | http:// page or request on non-loopback host that sends credentials/cookies (same-origin authenticated context) | high | observed |
| `transport.mixed-content` | https page loads http subresource / ws:// | high (active mixed) / medium | observed |
| `auth.unauthenticated-endpoint` | credential-stripped replay of observed GET/HEAD returns 2xx with similar shape to authenticated 2xx | high | **probed** |
| `cors.reflects-arbitrary-origin` | response to canary `Origin: https://inspect-canary.invalid` reflects it in ACAO, especially with credentials | medium/high | **probed** |
| `disclosure.open-dev-path` | allowlisted GETs to fixed list return non-404 and real content: `/.env`, `/.git/HEAD`, `/.git/config`, `/.svn/entries`, `/server-status`, `/actuator/env`, `/.DS_Store`, `/package.json`? (package.json often public; omit), `/config.json`? (omit; too noisy) — keep list tiny and explicit | high | **probed** |
| `disclosure.sourcemap-accessible` | `//# sourceMappingURL=` target fetch returns 200 with map JSON | low/medium | **probed** |

Skip header/CSP/HSTS nags on `localhost`/`127.0.0.1`/`[::1]` by default (dev mode); the user can enable "strict localhost" later. Server-version info is info at most.

## Active probes (allowlist-gated)

Engine in `mcp-server` (`ProbeRunner`), callable from extension "Run checks" and MCP `run_probes`.

**Preconditions (hard fail otherwise):** origin parses to http/https; origin matches allowlist entry (host + port + scheme; wildcard port only for loopback entries); origin is not a public wildcard; `confirmOrigin` argument equals the origin (for MCP calls); request budget available.

**Limits:**

| Limit | Value |
| --- | --- |
| Methods | GET, HEAD only. Never POST/PUT/PATCH/DELETE/OPTIONS* (*OPTIONS not needed; CORS check uses GET/HEAD with an `Origin` header) |
| Redirects | Follow at most 0 cross-origin; same-origin redirects ≤ 2 and re-checked against allowlist |
| Requests per origin per minute | 10 |
| Requests per `run_probes` call | ≤ 25 |
| Timeout per request | 5 s |
| Response body read | ≤ 64 KB, only for text/JSON checks |
| Concurrency | 2 per origin |
| User-Agent | `Inspect/0.1 (local self-check)` |
| Headers sent | only `Origin` canary where relevant, `User-Agent`, `Accept`; **no cookies, no Authorization** (probes are unauthenticated by design) |

**Probes:**

1. **Security headers** (`headers.*`): HEAD `/` (and path of the observed document if different). Interpret response headers. (Observed response headers already give this for pages the user visited; probe adds coverage when needed.)
2. **CORS reflection** (`cors.reflects-arbitrary-origin`): GET or HEAD on observed API path(s) with `Origin: https://inspect-canary.invalid`. Report if ACAO equals canary (reflection) or `*` with credentials allowed. One request per distinct API path, ≤ 3 paths per call.
3. **Unauthenticated access** (`auth.unauthenticated-endpoint`): requires an observed authenticated GET/HEAD request (from the session's captured traffic, redacted URL) whose status was 2xx. Replay same URL/method **without** cookies/Authorization headers. Compare: anonymous 2xx → finding `high` (or if JSON is clearly public content like `/api/config` with no user data? heuristics: if session had sent Authorization/Cookie to it, still flag with `possible`/`likely`). Never replays non-GET/HEAD.
4. **Common exposure paths** (`disclosure.open-dev-path`): fixed list above, GET, stop at first hit per path class; 200 + body looks real → finding.
5. **Source map accessibility**: for scripts observed with `sourceMappingURL`, GET map URL (same-origin only) and check 200 + `"mappings"` JSON.

Every probe call yields a `probesRun` record (`pack`, `origin`, `at`, `requests`) attached to the report; findings carry `mode: "probed"`.

**Explicitly out of scope (write in code comments and docs):** directory brute-forcing / wordlists beyond the tiny fixed path list, parameter fuzzing, injection payloads, authenticated brute force, credential stuffing, TLS scanning beyond observing scheme, dependency CVE lookup, subdomain enumeration, request smuggling, CSRF exploitation, open-redirect payload chains, rate-limit evasion, testing origins not in allowlist.

## Open design points (for build-time confirmation)

- **Script text scanning:** the MAIN-world hook cannot read the source text of scripts loaded via `<script src>` without re-fetching them. Plan: when Inspect is enabled for a site, the service worker re-fetches same-origin script URLs (plus their source maps when observed) once per page load, capped (≤ 25 files / 5 MB total) and scans them with core rules. Re-fetching same-origin scripts already loaded by the page is low-impact and read-only. Cross-origin script bodies are not fetched in v0 (only URLs/hashes of content are not enough → documented limitation).
- **`localStorage`/`sessionStorage`:** hook writes in MAIN world; only values matching secret rules leave the page as findings; non-matching values never leave.
- **Response bodies:** fetch/XHR hook keeps ≤ 2 KB redacted preview for error context; JSON key scanning for sensitive fields happens in the service worker on a slightly larger cap (≤ 64 KB) and discards body afterwards.
- **False positives:** expected; every finding carries confidence and the report language says "check", not "vulnerable". User/agent can mark ignore (`set_ignored`, Phase 4 optional) which suppresses it in default views but keeps the record.

## Acceptance tests (summary)

- Pattern table: a positive and a negative fixture per rule; publishable identifiers produce zero findings.
- Masking: masked string never contains the raw value; length/prefix rules respected; hashing stable within a process.
- Probe safety: non-allowlisted origin refused before any DNS/TCP; only GET/HEAD methods observed by fixture server; rate limit returns refusal; cross-origin redirect not followed; non-idempotent routes never touched.
- Redaction invariant reused from core: no raw fixture secret in any serialized finding/report/MCP payload/log line.
