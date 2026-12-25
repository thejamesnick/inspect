import { describe, expect, it } from "vitest";
import {
  correlateGroups,
  diffGroups,
  formatCopyReport,
  formatErrorsMarkdown,
  formatFindingsMarkdown,
  ingestEventIntoGroups,
  rankGroups,
  scanResponse,
  severityForEvent,
  classifyNoise,
} from "../src/index.js";
import type { Breadcrumb, ErrorEvent, ErrorGroup, SecurityFinding } from "../src/index.js";

const S = "sess:1";
const base = { sessionId: S, pageUrl: "http://localhost:5188/", navId: 1, level: "error" as const };
let seq = 0;

function ev(partial: Partial<ErrorEvent> & Pick<ErrorEvent, "category" | "message" | "ts">): ErrorEvent {
  seq += 1;
  return { id: `${S}#${seq}`, sessionId: S, seq, navId: 1, level: "error", pageUrl: "http://localhost:5188/", breadcrumbIds: [], ...base, ...partial };
}

function buildSession(events: ErrorEvent[], breadcrumbs: Breadcrumb[] = []) {
  const groups = new Map<string, ErrorGroup>();
  const eventsById = new Map<string, ErrorEvent>();
  for (const e of events) {
    eventsById.set(e.id, e);
    ingestEventIntoGroups(groups, e);
  }
  const bcById = new Map(breadcrumbs.map((b) => [b.id, b]));
  correlateGroups([...groups.values()], eventsById, bcById);
  return rankGroups([...groups.values()]);
}

describe("severity + noise + hints", () => {
  it("applies the severity rubric", () => {
    expect(severityForEvent({ category: "exception", level: "error", message: "x" })).toBe("high");
    expect(severityForEvent({ category: "rejection", level: "error", message: "x" })).toBe("high");
    expect(severityForEvent({ category: "console", level: "error", message: "x" })).toBe("medium");
    expect(severityForEvent({ category: "console", level: "warning", message: "x" })).toBe("low");
    expect(severityForEvent({ category: "network", level: "error", message: "x", request: { method: "POST", url: "http://localhost:5188/api/x", status: 500, sameOrigin: true, resourceType: "fetch" } })).toBe("high");
    expect(severityForEvent({ category: "network", level: "error", message: "x", request: { method: "GET", url: "http://localhost:5188/img/logo.png", status: 404, sameOrigin: true, resourceType: "image" } })).toBe("low");
    expect(severityForEvent({ category: "network", level: "error", message: "x", request: { method: "GET", url: "http://localhost:5188/api/x", status: 404, sameOrigin: true, resourceType: "fetch" } })).toBe("medium");
    expect(severityForEvent({ category: "network", level: "error", message: "x", request: { method: "GET", url: "http://localhost:5188/api/x", sameOrigin: true, resourceType: "fetch", failure: "network" } })).toBe("high");
  });

  it("flags noise without deleting", () => {
    const favicon = ev({ category: "network", message: "favicon", ts: "2026-12-25T10:00:00Z", request: { method: "GET", url: "http://localhost:5188/favicon.ico", status: 404, sameOrigin: true, resourceType: "image" } });
    expect(classifyNoise(favicon)).toEqual({ noise: true, reason: "favicon" });
    const ext = ev({ category: "exception", message: "boom", ts: "2026-12-25T10:00:00Z", source: { url: "chrome-extension://abc/content.js", line: 1 } });
    expect(classifyNoise(ext)).toEqual({ noise: true, reason: "browser-extension" });
    const resize = ev({ category: "console", message: "ResizeObserver loop limit exceeded", ts: "2026-12-25T10:00:00Z", level: "warning" });
    expect(classifyNoise(resize).noise).toBe(true);
    const real = ev({ category: "exception", message: "TypeError: x", ts: "2026-12-25T10:00:00Z", frames: [{ fn: "f", file: "http://localhost:5188/cart.js", line: 16 }] });
    expect(classifyNoise(real).noise).toBe(false);
  });
});

describe("grouping, correlation, ranking (fixture scenario)", () => {
  const bc: Breadcrumb = { id: "bc1", ts: "2026-12-25T10:00:04.000Z", type: "click", selector: "button#apply-coupon", label: "Apply coupon", navId: 1 };
  const networkEv = ev({
    category: "network",
    message: "POST /api/cart/apply-coupon 500",
    ts: "2026-12-25T10:00:04.100Z",
    request: { method: "POST", url: "http://localhost:5188/api/cart/apply-coupon", status: 500, durationMs: 184, resourceType: "fetch", sameOrigin: true, contentType: "application/json", requestBodyPreview: '{"code":"SAVE10"}', responseBodyPreview: '{"error":"coupon_expired"}' },
  });
  const typeError = (ts: string, id?: string) =>
    ev({
      category: "exception",
      message: "TypeError: Cannot read properties of undefined (reading 'total')",
      ts,
      frames: [{ fn: "applyCoupon", file: "http://localhost:5188/cart.js", line: 16, column: 29 }],
      breadcrumbIds: ["bc1"],
      ...(id ? { id } : {}),
    });
  const events: ErrorEvent[] = [
    { ...typeError("2026-12-25T10:00:04.300Z") },
    { ...typeError("2026-12-25T10:00:05.300Z") },
    { ...typeError("2026-12-25T10:00:06.300Z") },
    networkEv,
    ev({ category: "rejection", message: "Error: inventory sync failed", ts: "2026-12-25T10:00:01.000Z" }),
    ...Array.from({ length: 3 }, (_, i) =>
      ev({ category: "console", level: "warning", message: 'Warning: Each child in a list should have a unique "key" prop.', ts: `2026-12-25T10:00:0${i}.000Z` }),
    ),
    ev({ category: "network", message: "404 /img/logo.png", ts: "2026-12-25T10:00:00.500Z", request: { method: "GET", url: "http://localhost:5188/img/logo.png", status: 404, resourceType: "image", sameOrigin: true } }),
    ev({ category: "network", message: "404 favicon", ts: "2026-12-25T10:00:00.200Z", request: { method: "GET", url: "http://localhost:5188/favicon.ico", status: 404, resourceType: "image", sameOrigin: true } }),
  ];
  const ranked = buildSession(events, [bc]);

  it("collapses repeats into one group with count while keeping distinct events separate", () => {
    const typeGroups = ranked.filter((g) => g.title.includes("reading 'total'"));
    expect(typeGroups).toHaveLength(1);
    expect(typeGroups[0]!.count).toBe(3);
    const warn = ranked.filter((g) => /unique "key"/.test(g.title));
    expect(warn).toHaveLength(1);
    expect(warn[0]!.count).toBe(3);
    expect(warn[0]!.severity).toBe("low");
  });

  it("ranks the high blockers first, hides noise, and keeps the exception ahead of the 500 (count tiebreak)", () => {
    const visible = ranked.filter((g) => !g.noise);
    expect(visible[0]!.title).toContain("reading 'total'");
    expect(visible[0]!.severity).toBe("high");
    expect(visible[1]!.category).toBe("network");
    expect(visible[1]!.request?.status).toBe(500);
    expect(visible[1]!.severity).toBe("high");
    const noise = ranked.filter((g) => g.noise);
    expect(noise.map((g) => g.noiseReason)).toContain("favicon");
    expect(ranked[ranked.length - 1]!.noise).toBe(true);
  });

  it("attaches trigger breadcrumb and related network group; adds hints", () => {
    const typeGroup = ranked.find((g) => g.title.includes("reading 'total'"))!;
    const networkGroup = ranked.find((g) => g.category === "network" && g.request?.status === 500)!;
    expect(typeGroup.trigger).toMatchObject({ type: "click", selector: "button#apply-coupon" });
    expect(typeGroup.relatedGroupIds).toContain(networkGroup.id);
    expect(typeGroup.hint).toMatch(/preceding request/i);
    expect(networkGroup.hint).toMatch(/server error/i);
    expect(typeGroup.primaryLocation).toMatchObject({ fn: "applyCoupon", file: "/cart.js", line: 16, mapped: false });
  });

  it("renders markdown report with ranks, related links, hints and hidden noise summary", () => {
    const md = formatErrorsMarkdown({
      sessionId: S,
      sessionUrl: "http://localhost:5188/",
      groups: ranked,
      generatedAt: "2026-12-25T10:05:00.000Z",
    });
    expect(md).toContain("## Errors — http://localhost:5188/");
    expect(md).toMatch(/\[1\] HIGH  TypeError: Cannot read properties of undefined \(reading 'total'\)   ×3/);
    expect(md).toContain("trigger: click \"Apply coupon\" (button#apply-coupon)");
    expect(md).toContain("hint (heuristic):");
    expect(md).toContain("related: [2]");
    expect(md).toContain("response (redacted): {\"error\":\"coupon_expired\"}");
    expect(md).toContain("noise groups hidden");
    expect(md).not.toContain("favicon");
  });

  it("computes evidence-based delta after a reload", () => {
    const after = buildSession([{ ...typeError("2026-12-25T10:01:00.000Z") }]);
    const delta = diffGroups(ranked, after, 2);
    expect(delta.resolved.length).toBe(ranked.filter((g) => !g.noise).length - 1);
    expect(delta.remaining).toBe(1);
    expect(delta.newGroupIds).toHaveLength(0);
    const md = formatErrorsMarkdown({ sessionId: S, sessionUrl: "http://localhost:5188/", groups: after, generatedAt: "2026-12-25T10:01:05.000Z", delta });
    expect(md).toContain("delta since reload (nav 2):");
    expect(md).toContain("resolved");
  });

  it("formats findings section and copy report", () => {
    const findings: SecurityFinding[] = [
      ...scanResponse({ sessionId: S, url: "http://localhost:5188/api/profile", bodyText: JSON.stringify({ password_hash: "$2b$12$fixturefixturefixture" }), ts: "2026-12-25T10:00:00.000Z" }),
      ...scanResponse({ sessionId: S, url: "http://localhost:5188/api/cart/apply-coupon", status: 500, bodyText: JSON.stringify({ error: "x", debug: "Error\n    at f (/srv/app.js:1:2)" }), ts: "2026-12-25T10:00:00.000Z" }),
    ];
    const md = formatFindingsMarkdown({ sessionId: S, sessionUrl: "http://localhost:5188/", findings, generatedAt: "2026-12-25T10:05:00.000Z" });
    expect(md).toContain("## Exposure — http://localhost:5188/");
    expect(md).toContain("disclosure.sensitive-json-field");
    expect(md).toContain("evidence: ");
    expect(md).toContain("confidence: certain · mode: observed");
    expect(md).not.toContain("$2b$12$fixturefixturefixture");

    const copy = formatCopyReport({
      errors: { sessionId: S, sessionUrl: "http://localhost:5188/", groups: ranked, generatedAt: "2026-12-25T10:05:00.000Z" },
      findings: { sessionId: S, sessionUrl: "http://localhost:5188/", findings, generatedAt: "2026-12-25T10:05:00.000Z" },
      title: "checkout",
    });
    expect(copy.startsWith("# Inspect report — checkout")).toBe(true);
    expect(copy).toContain("## Errors");
    expect(copy).toContain("## Exposure");
    expect(copy).toContain("## Notes");
    expect(copy).toContain("Active probes were not run.");
    expect(copy).not.toContain("$2b$12$fixturefixturefixture");
    expect(copy.length).toBeLessThanOrEqual(12000);
  });
});
