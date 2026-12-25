import { describe, expect, it } from "vitest";
import { countFindings, isLoopbackUrl, scanResponse, scanText, scanTransport, scanUrlForSecrets } from "../src/index.js";
import type { SecurityScanContext } from "../src/index.js";

const ctx: SecurityScanContext = {
  sessionId: "s1",
  url: "http://localhost:5188/app.js",
  origin: "http://localhost:5188",
  location: "script",
  ts: "2026-12-25T10:00:00.000Z",
  salt: "test-salt",
};

function jwt(payload: Record<string, unknown>): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${enc({ alg: "HS256", typ: "JWT" })}.${enc(payload)}.${Buffer.from("signature-not-real").toString("base64url")}`;
}

describe("scanText — secret patterns", () => {
  it("flags the Stripe live-secret fixture, masks it, and ignores publishable keys", () => {
    const text = `
      window.__FIXTURE_STRIPE_KEY = "sk_live_TESTONLYfixtureKey0001";
      window.__FIXTURE_PUBLISHABLE = "pk_live_TESTONLYpublishable000";
    `;
    const findings = scanText(text, ctx);
    const stripe = findings.filter((f) => f.ruleId === "secret.stripe-live-secret");
    expect(stripe).toHaveLength(1);
    expect(stripe[0]!.severity).toBe("critical");
    expect(stripe[0]!.maskedEvidence.startsWith("sk_live_")).toBe(true);
    expect(stripe[0]!.maskedEvidence).not.toContain("TESTONLY");
    expect(findings.some((f) => /pk_live/.test(f.maskedEvidence) || /publishable/.test(f.title))).toBe(false);
    expect(JSON.stringify(findings)).not.toContain("sk_live_TESTONLYfixtureKey0001");
    expect(stripe[0]!.where.line).toBe(2);
    expect(stripe[0]!.mode).toBe("observed");
    expect(stripe[0]!.evidenceHash).toMatch(/^[0-9a-f]{16}$/);
  });

  it("flags AWS key ids but excludes the documentation EXAMPLE key", () => {
    const findings = scanText('const awsExample = "AKIAIOSFODNN7EXAMPLE";', ctx);
    expect(findings).toHaveLength(0);
    const real = scanText('const id = "AKIAZK7Q2R4T6Y8U9I0P";', ctx);
    expect(real.some((f) => f.ruleId === "secret.aws-access-key-id")).toBe(true);
    expect(JSON.stringify(real)).not.toContain("AKIAZK7Q2R4T6Y8U9I0P");
  });

  it("flags the generic high-entropy apiKey fixture and ignores low-entropy placeholders", () => {
    const fixture = 'const apiKey = "f3a9c2e1b7d84f60a1c2e3d4b5a69788";';
    const findings = scanText(fixture, ctx);
    expect(findings.some((f) => f.ruleId === "secret.generic-assignment" && f.confidence === "possible" && f.severity === "high")).toBe(true);
    expect(JSON.stringify(findings)).not.toContain("f3a9c2e1b7d84f60a1c2e3d4b5a69788");
    expect(scanText('const apiKey = "YOUR_API_KEY_HERE_xxxxxxxxxxxxxxxxxxxx";', ctx)).toHaveLength(0);
    expect(scanText('const apiKey = "changeme_changeme_changeme_changeme";', ctx)).toHaveLength(0);
  });

  it("flags GitHub, Slack, OpenAI-style, PEM and connection strings with masked values", () => {
    const gh = `ghp_${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"}`;
    const slack = "xoxb-1234567890-abcdefghijkl";
    const openai = "sk-proj-abc123def456ghi789jkl012mno345";
    const conn = "postgres://dbuser:sup3rS3cretPass@db.internal.example:5432/app";
    const text = `a="${gh}" b="${slack}" c="${openai}" d="${conn}" -----BEGIN RSA PRIVATE KEY-----`;
    const findings = scanText(text, ctx);
    const rules = new Set(findings.map((f) => f.ruleId));
    expect(rules.has("secret.github-token")).toBe(true);
    expect(rules.has("secret.slack-token")).toBe(true);
    expect(rules.has("secret.openai-style")).toBe(true);
    expect(rules.has("secret.connection-string")).toBe(true);
    expect(rules.has("secret.pem-private-key")).toBe(true);
    const blob = JSON.stringify(findings);
    for (const raw of [gh, slack, openai, "sup3rS3cretPass"]) expect(blob).not.toContain(raw);
    const connFinding = findings.find((f) => f.ruleId === "secret.connection-string")!;
    expect(connFinding.maskedEvidence).toContain("postgres://dbuser:••••@db.internal.example");
  });

  it("flags Supabase service_role JWTs, not anon JWTs", () => {
    const service = jwt({ role: "service_role", iss: "supabase" });
    const anon = jwt({ role: "anon", iss: "supabase" });
    expect(scanText(`const k = "${service}";`, ctx).some((f) => f.ruleId === "secret.jwt-sensitive")).toBe(true);
    expect(scanText(`const k = "${anon}";`, ctx)).toHaveLength(0);
    expect(JSON.stringify(scanText(`const k = "${service}";`, ctx))).not.toContain(service);
  });

  it("does not double-flag a stripe key with the generic rule", () => {
    const findings = scanText('const token = "sk_live_TESTONLYfixtureKey0001";', ctx);
    expect(findings.filter((f) => f.ruleId === "secret.generic-assignment")).toHaveLength(0);
    expect(findings.filter((f) => f.ruleId === "secret.stripe-live-secret")).toHaveLength(1);
  });
});

describe("scanResponse", () => {
  const now = "2026-12-25T10:00:00.000Z";

  it("flags sensitive JSON fields and verbose stack bodies with masked evidence", () => {
    const findings = scanResponse({
      sessionId: "s1",
      url: "http://localhost:5188/api/profile",
      method: "GET",
      status: 200,
      headers: { "content-type": "application/json" },
      bodyText: JSON.stringify({ name: "Fixture", password_hash: "$2b$12$fixturefixturefixture" }),
      ts: now,
      salt: "t",
    });
    const f = findings.find((x) => x.ruleId === "disclosure.sensitive-json-field");
    expect(f).toBeDefined();
    expect(f!.severity).toBe("critical");
    expect(JSON.stringify(findings)).not.toContain("$2b$12$fixturefixturefixture");

    const verbose = scanResponse({
      sessionId: "s1",
      url: "http://localhost:5188/api/cart/apply-coupon",
      method: "POST",
      status: 500,
      headers: { "content-type": "application/json" },
      bodyText: JSON.stringify({ error: "coupon_expired", debug: "Error: x\n    at applyCoupon (/srv/app/cart.js:42:11)" }),
      ts: now,
      salt: "t",
    });
    expect(verbose.some((x) => x.ruleId === "disclosure.verbose-stacktrace" && x.severity === "medium")).toBe(true);
  });

  it("skips header hygiene rules on loopback but runs them on remote https origins", () => {
    const loop = scanResponse({
      sessionId: "s1",
      url: "http://localhost:5188/",
      headers: { "content-type": "text/html" },
      bodyText: "<!doctype html><html></html>",
      ts: now,
    });
    expect(loop.some((f) => f.ruleId.startsWith("headers."))).toBe(false);

    const remote = scanResponse({
      sessionId: "s1",
      url: "https://app.example.test/",
      headers: { "content-type": "text/html" },
      bodyText: "<!doctype html><html></html>",
      ts: now,
    });
    const ids = new Set(remote.map((f) => f.ruleId));
    expect(ids.has("headers.missing-csp")).toBe(true);
    expect(ids.has("headers.missing-hsts")).toBe(true);
    expect(ids.has("headers.missing-xcto")).toBe(true);
    expect(ids.has("headers.missing-frame-protection")).toBe(true);
    expect(ids.has("headers.missing-referrer-policy")).toBe(true);
    expect(ids.has("headers.missing-permissions-policy")).toBe(true);
  });

  it("flags wildcard CORS with credentials and insecure session-cookie flags (value never shown)", () => {
    const findings = scanResponse({
      sessionId: "s1",
      url: "https://api.example.test/login",
      headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-credentials": "true",
        "set-cookie": ["sid=SUPERSECRETCOOKIEVALUE; Path=/", "theme=dark"],
      },
      ts: now,
    });
    expect(findings.some((f) => f.ruleId === "headers.dangerous-cors")).toBe(true);
    const cookie = findings.filter((f) => f.ruleId === "cookies.insecure-session-cookie");
    expect(cookie).toHaveLength(1);
    expect(cookie[0]!.maskedEvidence).not.toContain("SUPERSECRETCOOKIEVALUE");
    expect(cookie[0]!.where.field).toBe("Set-Cookie: sid");
  });

  it("flags env-like and git-config bodies and public source maps off-localhost", () => {
    const envPost = scanResponse({
      sessionId: "s1",
      url: "https://app.example.test/.env",
      status: 200,
      bodyText: "APP_ENV=prod\nAPI_KEY=zzz-not-real\n",
      ts: now,
    });
    expect(envPost.some((f) => f.ruleId === "disclosure.git-or-env-served" && f.severity === "high")).toBe(true);

    const sm = scanResponse({
      sessionId: "s1",
      url: "https://app.example.test/assets/app.js",
      status: 200,
      headers: { "content-type": "text/javascript" },
      bodyText: "console.log(1);\n//# sourceMappingURL=app.js.map\n",
      ts: now,
    });
    expect(sm.some((f) => f.ruleId === "disclosure.sourcemap-public")).toBe(true);

    const smLocal = scanResponse({
      sessionId: "s1",
      url: "http://localhost:5188/app.js",
      status: 200,
      bodyText: "//# sourceMappingURL=app.js.map\n",
      ts: now,
    });
    expect(smLocal.some((f) => f.ruleId === "disclosure.sourcemap-public")).toBe(false);
  });
});

describe("transport + url scans + helpers", () => {
  it("detects mixed content only on https pages with http targets", () => {
    const mixed = scanTransport({ sessionId: "s1", pageUrl: "https://app.example.test/", requestUrl: "http://cdn.example.test/lib.js", ts: "2026-12-25T10:00:00Z" });
    expect(mixed.some((f) => f.ruleId === "transport.mixed-content")).toBe(true);
    const local = scanTransport({ sessionId: "s1", pageUrl: "https://app.example.test/", requestUrl: "http://localhost:5188/x", ts: "2026-12-25T10:00:00Z" });
    expect(local).toHaveLength(0);
  });
  it("scans request URLs for embedded credentials", () => {
    const f = scanUrlForSecrets("https://user:topsecret@api.example.test/v1?api_key=abc", ctx);
    expect(f.some((x) => x.ruleId === "secret.basic-auth-url")).toBe(true);
    expect(JSON.stringify(f)).not.toContain("topsecret");
  });
  it("counts findings and recognises loopback", () => {
    const findings = scanText('const k = "sk_live_TESTONLYfixtureKey0001";', ctx);
    expect(countFindings(findings).critical).toBe(1);
    expect(isLoopbackUrl("http://localhost:5188")).toBe(true);
    expect(isLoopbackUrl("http://127.0.0.1:5188")).toBe(true);
    expect(isLoopbackUrl("https://example.com")).toBe(false);
  });
});
