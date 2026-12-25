import { describe, expect, it } from "vitest";
import { scanResponse, scanText } from "@inspect/core";
import type { SecurityFinding } from "@inspect/core";
import { Mirror } from "../src/lib/mirror.js";
import type { WireEvent } from "../src/lib/protocol.js";

const RAW = {
  stripe: "sk_live_TESTONLYfixtureKey0001",
  apiKey: "f3a9c2e1b7d84f60a1c2e3d4b5a69788",
  bcrypt: "$2b$12$fixturefixturefixturefixturefixturefixturefixturefixturefixtu",
  bearer: "fixture-token-not-real",
};
const ALL_RAW = Object.values(RAW);

function expectNoRaw(payload: unknown, label: string): void {
  const blob = typeof payload === "string" ? payload : JSON.stringify(payload);
  for (const raw of ALL_RAW) {
    expect(blob.includes(raw), `${label} must not contain raw fixture value`).toBe(false);
  }
}

function event(partial: Partial<WireEvent> = {}): WireEvent {
  return {
    ts: new Date().toISOString(),
    navId: 1,
    category: "exception",
    level: "error",
    message: "Uncaught TypeError: Cannot read properties of undefined (reading 'total')",
    frames: [{ fn: "applyCoupon", file: "http://127.0.0.1:5188/cart.js", line: 17, column: 36 }],
    pageUrl: "http://127.0.0.1:5188/",
    breadcrumbIds: [],
    ...partial,
  };
}

function finding(input: { ruleId: string; severity: SecurityFinding["severity"]; title: string; maskedEvidence: string }): SecurityFinding {
  return {
    id: `f-${input.ruleId}`,
    sessionId: "",
    ruleId: input.ruleId,
    title: input.title,
    category: "secret-exposure",
    severity: input.severity,
    confidence: "certain",
    mode: "observed",
    where: { url: "http://127.0.0.1:5188/", origin: "http://127.0.0.1:5188", location: "inline-script", line: 13 },
    maskedEvidence: input.maskedEvidence,
    evidenceHash: "abc123",
    description: "desc",
    remediation: "fix",
    affectsOrigin: "http://127.0.0.1:5188",
    ts: new Date().toISOString(),
  };
}

describe("Mirror sessions and navigation", () => {
  it("assigns monotonic nav ids per loadId and is idempotent for a repeated load", () => {
    const m = new Mirror();
    const a = m.applyPageLoad("s1", "loadA", { url: "http://127.0.0.1:5188/", title: "first", ts: "2026-12-25T10:00:00.000Z" });
    expect(a.navId).toBe(1);
    const again = m.applyPageLoad("s1", "loadA", { url: "http://127.0.0.1:5188/", title: "first title", ts: "2026-12-25T10:00:01.000Z" });
    expect(again.navId).toBe(1);
    expect(again.session.title).toBe("first title");
    const b = m.applyPageLoad("s1", "loadB", { url: "http://127.0.0.1:5188/", title: "reload", ts: "2026-12-25T10:00:05.000Z" });
    expect(b.navId).toBe(2);
    expect(b.session.navCount).toBe(2);
    // Idempotent page-load must not add a duplicate navigation breadcrumb.
    expect(m.sessions.get("s1")!.breadcrumbs.filter((x) => x.type === "navigation")).toHaveLength(2);
  });

  it("groups repeated warnings, keeps latest-navigation groups after a reload, and computes the delta", () => {
    const m = new Mirror();
    m.applyPageLoad("s1", "l1", { url: "http://127.0.0.1:5188/", ts: "2026-12-25T10:00:00.000Z" });
    const warning = { category: "console" as const, level: "warning" as const, message: 'Warning: Each child in a list should have a unique "key" prop.' };
    m.applyEvent("s1", "l1", event(warning));
    m.applyEvent("s1", "l1", event(warning));
    m.applyEvent("s1", "l1", event(warning));
    m.applyEvent("s1", "l1", event());
    expect(m.summary("s1").groups).toBe(2);
    expect(m.summary("s1").events).toBe(4);
    const low = m.visibleGroups("s1").find((g) => g.category === "console")!;
    expect(low.count).toBe(3);
    expect(low.severity).toBe("low");

    m.applyPageLoad("s1", "l2", { url: "http://127.0.0.1:5188/", ts: "2026-12-25T10:00:10.000Z" });
    m.applyEvent("s1", "l2", event());
    const visible = m.visibleGroups("s1");
    expect(visible).toHaveLength(1);
    expect(visible[0]!.category).toBe("exception");
    const delta = m.delta("s1");
    expect(delta).toBeDefined();
    expect(delta!.remaining).toBe(1);
    expect(delta!.resolved.map((r) => r.severity)).toEqual(["low"]);
  });

  it("scopes clear to errors or findings", () => {
    const m = new Mirror();
    m.applyPageLoad("s1", "l1", { url: "http://127.0.0.1:5188/", ts: "2026-12-25T10:00:00.000Z" });
    m.applyEvent("s1", "l1", event());
    m.applyFinding("s1", finding({ ruleId: "secret.stripe-live-secret", severity: "critical", title: "Stripe live secret", maskedEvidence: "sk_live_••••••••0001" }));
    expect(m.summary("s1").groups).toBe(1);
    expect(m.summary("s1").findings).toBe(1);

    m.clear("s1", "errors");
    expect(m.summary("s1").groups).toBe(0);
    expect(m.summary("s1").findings).toBe(1);

    m.applyEvent("s1", "l1", event());
    m.clear("s1", "all");
    expect(m.summary("s1").groups).toBe(0);
    expect(m.summary("s1").findings).toBe(0);
    expect(m.visibleGroups("s1")).toEqual([]);
  });
});

describe("Mirror redaction and sanitization", () => {
  it("never stores raw fixture secrets from untrusted events, breadcrumbs, URLs or previews", () => {
    const m = new Mirror();
    m.applyPageLoad("s1", "l1", {
      url: `http://user:${RAW.bearer}@127.0.0.1:5188/?token=${RAW.apiKey}`,
      title: `leak ${RAW.stripe}`,
      ts: "2026-12-25T10:00:00.000Z",
    });
    const bc = m.applyBreadcrumb("s1", "l1", {
      id: "b1",
      ts: "2026-12-25T10:00:01.000Z",
      type: "click",
      selector: "button#pay",
      label: `Pay ${RAW.stripe}`,
      navId: 1,
    });
    expect(bc).not.toBeNull();
    expectNoRaw(bc, "breadcrumb");

    const reqBc = m.applyBreadcrumb("s1", "l1", {
      id: "b2",
      ts: "2026-12-25T10:00:01.000Z",
      type: "request",
      method: "get",
      url: `http://127.0.0.1:5188/api?api_key=${RAW.apiKey}&x=1`,
      status: 500,
      navId: 1,
    });
    expect(reqBc && reqBc.type === "request" ? reqBc.url : "").not.toContain(RAW.apiKey);
    expect(m.applyBreadcrumb("s1", "l1", { id: "bad", type: "unknown" } as never)).toBeNull();

    const ev = m.applyEvent("s1", "l1", event({
      message: `Boom ${RAW.stripe}`,
      frames: [{ fn: `fn_${RAW.apiKey}`, file: `http://127.0.0.1:5188/app.js?token=${RAW.apiKey}`, line: 1, column: 2 }],
      source: { url: `http://u:${RAW.bearer}@127.0.0.1:5188/app.js` },
      pageUrl: `http://127.0.0.1:5188/?secret=${RAW.apiKey}`,
      request: {
        method: "POST",
        url: `http://127.0.0.1:5188/api?token=${RAW.apiKey}`,
        status: 500,
        requestBodyPreview: JSON.stringify({ password: RAW.bcrypt, note: RAW.stripe }),
        responseBodyPreview: `stripe=${RAW.stripe}`,
        sameOrigin: true,
      },
    }));
    expectNoRaw(ev, "event");
    expect(ev.message).not.toContain(RAW.stripe);
    expect(ev.request?.url).not.toContain(RAW.apiKey);
    expect(ev.request?.requestBodyPreview).not.toContain(RAW.bcrypt);
    expect(ev.request?.responseBodyPreview).not.toContain(RAW.stripe);

    const stored = m.applyFinding("s1", finding({
      ruleId: "secret.stripe-live-secret",
      severity: "critical",
      title: `Stripe ${RAW.stripe}`,
      maskedEvidence: `value ${RAW.stripe}`,
    }));
    expectNoRaw(stored, "finding");
    expect(stored.maskedEvidence).not.toContain(RAW.stripe);

    const f = m.applyFinding("s1", {
      ...finding({ ruleId: "x", severity: "critical", title: "t", maskedEvidence: "safe" }),
      id: "weird",
      severity: "nonsense" as never,
      confidence: "nope" as never,
      where: { url: "http://127.0.0.1:5188/", origin: "http://127.0.0.1:5188", location: "bogus" as never },
      mode: "probed",
    });
    expect(f.severity).toBe("info");
    expect(f.confidence).toBe("possible");
    expect(f.where.location).toBe("other");
  });

  it("builds a copy report with masked findings only and no raw fixture values", () => {
    const m = new Mirror();
    const sessionId = "inst:1:abc123";
    m.applyPageLoad(sessionId, "l1", {
      url: "http://127.0.0.1:5188/",
      title: "Inspect fixture — broken checkout",
      ts: "2026-12-25T10:00:00.000Z",
    });
    m.applyEvent(sessionId, "l1", event({
      request: {
        method: "POST",
        url: "http://127.0.0.1:5188/api/cart/apply-coupon",
        status: 500,
        responseBodyPreview: JSON.stringify({ error: "coupon_expired", debug: "stripe=" + RAW.stripe }),
        sameOrigin: true,
      },
    }));
    const keyFindings = scanText(`window.__FIXTURE_STRIPE_KEY = "${RAW.stripe}";`, {
      sessionId,
      url: "http://127.0.0.1:5188/",
      origin: "http://127.0.0.1:5188",
      location: "inline-script",
      isLoopback: true,
      ts: "2026-12-25T10:00:00.000Z",
      salt: "mirror-test-salt",
    });
    expect(keyFindings.map((f) => f.ruleId)).toContain("secret.stripe-live-secret");
    for (const f of keyFindings) m.applyFinding(sessionId, f);
    const responseFindings = scanResponse({
      sessionId,
      url: "http://127.0.0.1:5188/api/profile",
      method: "GET",
      status: 200,
      headers: { "content-type": "application/json" },
      bodyText: JSON.stringify({ name: "Fixture User", password_hash: RAW.bcrypt }),
      contentType: "application/json",
      isLoopback: true,
      ts: "2026-12-25T10:00:00.000Z",
      salt: "mirror-test-salt",
    });
    expect(responseFindings.map((f) => f.ruleId)).toContain("disclosure.sensitive-json-field");
    for (const f of responseFindings) m.applyFinding(sessionId, f);
    // Duplicate finding id increments count instead of creating a new entry.
    const before = m.summary(sessionId).findings;
    for (const f of responseFindings) m.applyFinding(sessionId, f);
    expect(m.summary(sessionId).findings).toBe(before);

    const report = m.copyReport(sessionId, "2026-12-25T10:00:05.000Z");
    expect(report).toContain("# Inspect report — Inspect fixture — broken checkout");
    expect(report).toContain("## Errors");
    expect(report).toContain("## Exposure");
    expect(report).toContain("secret.stripe-live-secret");
    expect(report).toContain("disclosure.sensitive-json-field");
    expect(report).toContain("Active probes were not run.");
    expect(report.length).toBeLessThanOrEqual(12000);
    expectNoRaw(report, "copy report");
    expect(m.copyReport("missing-session")).toBe("");
  });
});

describe("Mirror memory limits", () => {
  it("keeps only the newest 500 events, 200 breadcrumbs, 200 findings and 300 occurrences per group", () => {
    const m = new Mirror();
    m.applyPageLoad("s", "load", { url: "http://127.0.0.1:5188/", ts: new Date().toISOString() });
    for (let i = 0; i < 620; i++) m.applyEvent("s", "load", event());
    for (let i = 0; i < 260; i++) {
      m.applyBreadcrumb("s", "load", { id: `b${i}`, ts: new Date().toISOString(), type: "click", selector: `#b${i}`, navId: 1 });
      m.applyFinding("s", { ...finding({ ruleId: "secret.generic-assignment", severity: "high", title: "x", maskedEvidence: "••••" }), id: `f${i}` });
    }
    const st = m.sessions.get("s")!;
    expect(st.events).toHaveLength(500);
    expect(st.events[0]!.seq).toBe(121);
    expect(st.eventsById.size).toBe(500);
    expect(st.breadcrumbs).toHaveLength(200);
    expect(st.breadcrumbById.size).toBe(200);
    expect(st.breadcrumbs.at(-1)!.id).toBe("b259");
    expect(st.findings.size).toBe(200);
    expect(st.findings.has("f259")).toBe(true);
    const [group] = [...st.groups.values()];
    expect(group!.occurrenceEventIds).toHaveLength(300);
    expect(group!.count).toBe(620);
  });
});

describe("Mirror.copyItem", () => {
  it("copies one error or finding with masked evidence, and nothing for an unknown id", () => {
    const m = new Mirror();
    m.applyPageLoad("s", "load", { url: "http://127.0.0.1:5188/", ts: new Date().toISOString() });
    m.applyEvent("s", "load", event());
    m.applyEvent("s", "load", event({ message: `other failure password=${RAW.bearer}`, frames: [] }));
    const [first, second] = [...m.sessions.get("s")!.groups.values()];
    m.applyFinding("s", finding({ ruleId: "secret.stripe-live-secret", severity: "critical", title: "Stripe key", maskedEvidence: "sk_live_••••••••0001" }));

    const one = m.copyItem("s", first!.id);
    expect(one).toContain("reading 'total'");
    expect(one).not.toContain("other failure");
    expectNoRaw(m.copyItem("s", second!.id), "single error report");
    const f = m.copyItem("s", "f-secret.stripe-live-secret");
    expect(f).toContain("sk_live_••••••••0001");
    expect(f).not.toContain("## Errors");
    expect(m.copyItem("s", "missing")).toBe("");
  });
});
