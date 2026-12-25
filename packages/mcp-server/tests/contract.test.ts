import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { replayOverBridge } from "../src/replay.js";
import { NO_SESSIONS_MESSAGE, SERVER_VERSION } from "../src/tools.js";
import { TestBridgeClient } from "./bridge-client.js";
import { dataOf, expectNoRawSecrets, replayFixture, startContract, textOf, type Contract } from "./contract-harness.js";
import { sleep } from "./helpers.js";

describe("Inspect MCP contract (in-memory transport + real loopback bridge)", () => {
  let home: string;
  let port: number;
  let token: string;
  let store: Contract["store"];
  let bridge: Contract["bridge"];
  let client: Contract["client"];
  let outputs: Contract["outputs"];
  let call: Contract["call"];
  let stop: Contract["stop"];
  const fixture = replayFixture("events.jsonl");

  beforeAll(async () => {
    ({ home, port, token, store, bridge, client, outputs, call, stop } = await startContract("2026-12-25T10:10:00.000Z"));
  });

  afterAll(() => stop?.());

  it("writes bridge.json with mode 0600 and a strong token", () => {
    const file = resolve(home, "bridge.json");
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { port: number; token: string };
    expect(parsed.port).toBe(port);
    expect(parsed.token.length).toBeGreaterThanOrEqual(48);
    expect(token).toBe(parsed.token);
    const mode = statSync(file).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it("lists exactly the v0 tool set with descriptions (no run_probes while capability is off)", async () => {
    const res = await client.listTools();
    const names = res.tools.map((t) => t.name).sort();
    expect(names).toEqual(
      ["clear_errors", "get_breadcrumbs", "get_error", "get_errors", "get_security_findings", "list_sessions", "status", "wait_for_errors"].sort(),
    );
    for (const t of res.tools) {
      expect(t.description && t.description.length).toBeGreaterThan(20);
      expect(t.inputSchema.type).toBe("object");
    }
  });

  it("returns a clear NO_SESSIONS message on an empty store (not a crash)", async () => {
    const res = await call("get_errors");
    expect(res.isError).toBe(true);
    expect(textOf(res)).toBe(`NO_SESSIONS: ${NO_SESSIONS_MESSAGE}`);
    expect(dataOf(res).error.code).toBe("NO_SESSIONS");
    const sec = await call("get_security_findings");
    expect(sec.isError).toBe(true);
    expect(dataOf(sec).error.code).toBe("NO_SESSIONS");
    const bc = await call("get_breadcrumbs");
    expect(bc.isError).toBe(true);
    const w = await call("wait_for_errors", { timeoutMs: 10 });
    expect(w.isError).toBe(true);
    expect(dataOf(w).error.code).toBe("NO_SESSIONS");
  });

  it("status reports server/bridge/store/allowlist before any extension pairs", async () => {
    const res = await call("status");
    const d = dataOf(res);
    expect(d.serverVersion).toBe(SERVER_VERSION);
    expect(d.protocol).toBe(1);
    expect(d.bridge).toMatchObject({ state: "listening", port, extensionConnected: false, pairingRequired: true });
    expect(d.store).toMatchObject({ sessions: 0, activeSessionId: null, errors: 0, groups: 0, findings: 0 });
    expect(d.allowlist).toEqual(["http://localhost:*", "http://127.0.0.1:*", "http://[::1]:*"]);
    expect(d.capabilities).toEqual({ probes: false, sourceMaps: false });
    expect(textOf(res)).toContain("Pairing required:");
    expect(textOf(res)).toContain("~/.inspect/bridge.json");
  });

  it("bridge rejects bad tokens, non-JSON, unknown protocol versions and web-page Origins", async () => {
    // wrong token → error message + close 1008
    const bad = await TestBridgeClient.open(port);
    bad.send({ type: "hello", token: "wrong-token-wrong-token-wrong-token" });
    const err = await bad.next((m) => m.type === "error");
    expect(err.code).toBe("AUTH_FAILED");
    const closed = await bad.waitClosed();
    expect(closed.code).toBe(1008);

    // web origin is rejected before reading anything
    const web = await TestBridgeClient.open(port, "http://evil.example.test");
    const webClosed = await web.waitClosed();
    expect(webClosed.code).toBe(1008);
    expect(webClosed.reason).toMatch(/origin/i);

    // non-JSON and unknown v are ignored; socket still closed after hello timeout (2s)
    const junk = await TestBridgeClient.open(port);
    junk.ws.send("not json at all");
    junk.ws.send(JSON.stringify({ v: 2, type: "hello", token }));
    const junkClosed = await junk.waitClosed(4000);
    expect(junkClosed.code).toBe(1008);

    // extension origin (chrome-extension://) is accepted if the token matches
    const ext = await TestBridgeClient.open(port, "chrome-extension://abcdefghijklmnopabcdefghijklmnop");
    ext.send({ type: "hello", token });
    const welcome = await ext.next((m) => m.type === "welcome");
    expect(welcome).toMatchObject({ type: "welcome", protocol: 1, capture: true });
    await sleep(20);
    expect(bridge.extensionConnected).toBe(true);
    await ext.close();
    await sleep(50);
    expect(bridge.extensionConnected).toBe(false);
  });

  it("replay injects the fixture capture over the loopback bridge (same path as the extension)", async () => {
    expect(fixture.errors.length).toBe(10);
    expect(fixture.breadcrumbs.length).toBe(4);
    expect(fixture.findings.length).toBe(6);
    const res = await replayOverBridge(fixture, { port, token });
    expect(res).toEqual({ sessionId: "fixture:1", events: 10, breadcrumbs: 4, findings: 6 });
    await sleep(80); // let the server observe the socket close
    const status = await call("status");
    const d = dataOf(status);
    expect(d.bridge.extensionConnected).toBe(false);
    expect(d.bridge.pairingRequired).toBe(false);
    expect(d.store).toMatchObject({ sessions: 1, activeSessionId: "fixture:1", errors: 10, groups: 5, findings: 6 });
  });

  it("list_sessions returns the session with counts", async () => {
    const res = await call("list_sessions");
    const sessions = dataOf(res).sessions as Array<Record<string, any>>;
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ id: "fixture:1", url: "http://127.0.0.1:5188/", captureEnabled: true });
    expect(sessions[0]!.counts).toEqual({ groups: 5, errors: 10, findings: 6, highOrCriticalFindings: 4 });
    // idle filtering: old session hidden unless includeIdle
    const st = store.getSession("fixture:1")!;
    st.updatedMs = Date.now() - 20 * 60 * 1000;
    st.session.captureEnabled = false;
    expect((dataOf(await call("list_sessions")).sessions as unknown[]).length).toBe(0);
    expect((dataOf(await call("list_sessions", { includeIdle: true })).sessions as unknown[]).length).toBe(1);
    st.session.captureEnabled = true;
    st.updatedMs = Date.now();
  });

  it("get_errors returns ranked, deduplicated, redacted groups and hides noise", async () => {
    const res = await call("get_errors");
    expect(res.isError).toBeFalsy();
    const d = dataOf(res);
    expect(d.sessionId).toBe("fixture:1");
    expect(d.sessionUrl).toBe("http://127.0.0.1:5188/");
    expect(d.totalGroups).toBe(5);
    expect(d.shownGroups).toBe(5);
    expect(d.hiddenNoiseCount).toBe(1);
    const groups = d.groups as Array<Record<string, any>>;
    // high severity first: the ×3 TypeError, then the 500, then rejection, then medium 404, then low warning
    expect(groups[0]!.title).toContain("reading 'total'");
    expect(groups[0]!.severity).toBe("high");
    expect(groups[0]!.count).toBe(3);
    expect(groups[0]!.rank).toBe(1);
    expect(groups[0]!.location).toMatchObject({ file: "/cart.js", line: 17, mapped: false });
    expect(groups[0]!.trigger).toMatchObject({ type: "click", selector: "button#apply-coupon", label: "Apply coupon" });
    expect(groups[0]!.hint).toMatch(/preceding request/i);
    expect(groups[1]!.category).toBe("network");
    expect(groups[1]!.request.status).toBe(500);
    expect(groups[1]!.request.url).toBe("http://127.0.0.1:5188/api/cart/apply-coupon");
    expect(groups[1]!.request.responseBodyPreview).toContain("coupon_expired");
    expect(groups[0]!.relatedGroupIds).toContain(groups[1]!.id);
    expect(groups[1]!.relatedGroupIds).toContain(groups[0]!.id);
    const warn = groups.find((g) => /unique "key"/.test(g.title))!;
    expect(warn.count).toBe(3);
    expect(warn.severity).toBe("low");
    // no noise in default view
    expect(groups.every((g) => !g.noise)).toBe(true);
    // markdown
    const md = textOf(res);
    expect(md).toContain("## Errors — http://127.0.0.1:5188/");
    expect(md).toMatch(/\[1\] HIGH  Uncaught TypeError: Cannot read properties of undefined \(reading 'total'\)   ×3/);
    expect(md).toContain('trigger: click "Apply coupon" (button#apply-coupon)');
    expect(md).toContain("hint (heuristic):");
    expect(md).toContain("related: [2]");
    expect(md).toContain("response (redacted): ");
    expect(md).toContain("noise");
    expect(md).not.toContain("favicon");
    expect(md).toContain("Exposure: 6 findings");
    expect(md).toContain("inspect_get_security_findings");
    expect(d.security).toMatchObject({ total: 6, criticalOrHigh: 4, tool: "get_security_findings" });
    expect(md.length).toBeLessThanOrEqual(8192);
    expect(d.groups[0]).not.toHaveProperty("occurrenceEventIds");
  });

  it("get_errors honours includeNoise, limit, minSeverity, since and validates since", async () => {
    const noise = dataOf(await call("get_errors", { includeNoise: true }));
    expect(noise.totalGroups).toBe(6);
    expect(noise.hiddenNoiseCount).toBe(0);
    expect((noise.groups as any[]).at(-1)).toMatchObject({ noise: true, noiseReason: "favicon" });
    expect(textOf(await call("get_errors", { includeNoise: true }))).toContain("favicon.ico");

    const limited = await call("get_errors", { limit: 2 });
    const ld = dataOf(limited);
    expect(ld.totalGroups).toBe(5);
    expect(ld.shownGroups).toBe(2);
    expect(textOf(limited)).toContain("… and 3 more groups (raise limit or filter)");

    const high = dataOf(await call("get_errors", { minSeverity: "high" }));
    expect((high.groups as any[]).every((g) => g.severity === "high")).toBe(true);
    expect(high.totalGroups).toBe(3);

    const since = dataOf(await call("get_errors", { since: "2026-12-25T10:00:05.000Z" }));
    expect((since.groups as any[]).map((g) => g.title)).toEqual([expect.stringContaining("reading 'total'")]);

    const bad = await call("get_errors", { since: "not-a-date" });
    expect(bad.isError).toBe(true);
    expect(dataOf(bad).error.code).toBe("INVALID_ARGUMENT");

    const noSession = await call("get_errors", { sessionId: "nope:1" });
    expect(noSession.isError).toBe(true);
    expect(dataOf(noSession).error.code).toBe("NO_SUCH_SESSION");
  });

  it("get_error returns full detail: frames, occurrences, breadcrumbs, related, hint", async () => {
    const list = dataOf(await call("get_errors"));
    const groups = list.groups as Array<Record<string, any>>;
    const typeId = groups[0]!.id;
    const netId = groups[1]!.id;
    const res = await call("get_error", { errorId: typeId });
    expect(res.isError).toBeFalsy();
    const d = dataOf(res);
    expect(d.sessionId).toBe("fixture:1");
    expect(d.group).toMatchObject({ id: typeId, rank: 1, severity: "high", count: 3 });
    expect(d.frames).toHaveLength(2);
    expect(d.frames[0]).toMatchObject({ file: "http://127.0.0.1:5188/cart.js", line: 17, column: 26 });
    expect(d.frames[1]).toMatchObject({ fn: "applyCoupon", line: 16 });
    expect(d.occurrenceSamples).toHaveLength(3);
    expect(d.occurrenceSamples[0]).toMatchObject({ ts: "2026-12-25T10:00:04.300Z", navId: 1 });
    expect(d.occurrences).toMatchObject({ count: 3, firstSeen: "2026-12-25T10:00:04.300Z", lastSeen: "2026-12-25T10:00:06.300Z", navIds: [1] });
    const bcTypes = (d.breadcrumbs as any[]).map((b) => b.type);
    expect(bcTypes).toContain("click");
    expect(bcTypes).toContain("request");
    expect((d.breadcrumbs as any[]).length).toBeLessThanOrEqual(10);
    expect(d.related).toEqual([{ id: netId, severity: "high", title: expect.stringContaining("apply-coupon") }]);
    expect(d.group.hint).toMatch(/preceding request/i);
    const md = textOf(res);
    expect(md).toContain("## Error ");
    expect(md).toContain("frames:");
    expect(md).toContain("at /cart.js:17:26");
    expect(md).toContain("trigger: click");
    expect(md).toContain("breadcrumbs before first occurrence:");
    expect(md).toContain("related: ");

    const missing = await call("get_error", { errorId: "deadbeef0000" });
    expect(missing.isError).toBe(true);
    expect(dataOf(missing).error.code).toBe("NO_SUCH_ERROR");
    const missingWithSession = await call("get_error", { errorId: typeId, sessionId: "nope:1" });
    expect(dataOf(missingWithSession).error.code).toBe("NO_SUCH_SESSION");
    const wrongSession = await call("get_error", { errorId: typeId, sessionId: "fixture:999" });
    expect(dataOf(wrongSession).error.code).toBe("NO_SUCH_SESSION");
  });

  it("get_security_findings returns masked, ranked findings with confidence and mode", async () => {
    const res = await call("get_security_findings");
    expect(res.isError).toBeFalsy();
    const d = dataOf(res);
    expect(d.counts).toEqual({ critical: 2, high: 2, medium: 2, low: 0, info: 0 });
    expect(d.totalFindings).toBe(6);
    expect(d.probesAvailable).toBe(false);
    expect(d.allowlist).toEqual(["http://localhost:*", "http://127.0.0.1:*", "http://[::1]:*"]);
    const findings = d.findings as Array<Record<string, any>>;
    expect(findings[0]!.severity).toBe("critical");
    const stripe = findings.find((f) => f.ruleId === "secret.stripe-live-secret")!;
    expect(stripe).toMatchObject({ severity: "critical", confidence: "certain", mode: "observed", category: "secret-exposure" });
    expect(stripe.maskedEvidence.startsWith("sk_live_")).toBe(true);
    expect(stripe.maskedEvidence).not.toContain("TESTONLY");
    expect(stripe.evidenceHash).toMatch(/^[0-9a-f]{16}$/);
    expect(stripe.where).toMatchObject({ url: "http://127.0.0.1:5188/", line: 14, location: "response-body" });
    expect(stripe.description.length).toBeGreaterThan(10);
    expect(stripe.remediation.length).toBeGreaterThan(10);

    const generic = findings.find((f) => f.ruleId === "secret.generic-assignment")!;
    expect(generic).toMatchObject({ severity: "high", confidence: "possible", mode: "observed" });
    expect(generic.where).toMatchObject({ url: "http://127.0.0.1:5188/app.js", line: 5, location: "script" });
    expect(generic.maskedEvidence).not.toContain("f3a9c2e1");

    const disclosure = findings.find((f) => f.ruleId === "disclosure.sensitive-json-field")!;
    expect(disclosure).toMatchObject({ severity: "critical", confidence: "certain" });
    expect(disclosure.where.field).toBe("password_hash");
    expect(disclosure.maskedEvidence).not.toContain("$2b$");

    const rules = findings.map((f) => f.ruleId).sort();
    expect(rules).toEqual(
      ["disclosure.git-or-env-served", "disclosure.sensitive-json-field", "disclosure.verbose-stacktrace", "headers.dangerous-cors", "secret.generic-assignment", "secret.stripe-live-secret"].sort(),
    );
    // the negative fixtures never produce findings
    expect(findings.some((f) => /publishable|pk_live/.test(JSON.stringify(f)))).toBe(false);
    expect(findings.some((f) => /AKIA/.test(JSON.stringify(f)))).toBe(false);

    const md = textOf(res);
    expect(md).toContain("## Exposure — http://127.0.0.1:5188/");
    expect(md).toContain("secret.stripe-live-secret");
    expect(md).toContain("confidence: certain · mode: observed");
    expect(md).toContain("evidence: ");
    expect(md).toContain("Active probes are not available in this build");
    expect(md).not.toContain("•".repeat(0) + "TESTONLY");
  });

  it("get_security_findings supports filters and limits", async () => {
    const crit = dataOf(await call("get_security_findings", { severity: ["critical"] }));
    expect(crit.findings).toHaveLength(2);
    expect(crit.counts).toEqual({ critical: 2, high: 0, medium: 0, low: 0, info: 0 });
    const secrets = dataOf(await call("get_security_findings", { category: ["secret-exposure"] }));
    expect((secrets.findings as any[]).every((f) => f.category === "secret-exposure")).toBe(true);
    expect(secrets.findings).toHaveLength(2);
    const one = dataOf(await call("get_security_findings", { limit: 1 }));
    expect(one.shownFindings).toBe(1);
    expect(one.totalFindings).toBe(6);
    expect(textOf(await call("get_security_findings", { limit: 1 }))).toContain("… and 5 more findings");
    const probed = dataOf(await call("get_security_findings", { mode: ["probed"] }));
    expect(probed.findings).toHaveLength(0);
  });

  it("get_breadcrumbs returns the ring filtered by nav / time window", async () => {
    const all = await call("get_breadcrumbs");
    const d = dataOf(all);
    expect(d.total).toBe(4);
    expect((d.breadcrumbs as any[]).map((b) => b.type)).toEqual(["navigation", "request", "click", "request"]);
    const nav2 = dataOf(await call("get_breadcrumbs", { navId: 2 }));
    expect(nav2.breadcrumbs).toHaveLength(0);
    const around = dataOf(await call("get_breadcrumbs", { around: "2026-12-25T10:00:04.300Z", windowMs: 500 }));
    expect((around.breadcrumbs as any[]).map((b) => b.id)).toEqual(["bc-click", "bc-req-coupon"]);
    expect(textOf(all)).toContain('click "Apply coupon" (button#apply-coupon)');
    expect(textOf(all)).toContain("[nav 1] 10:00:04 click");
    const lim = dataOf(await call("get_breadcrumbs", { limit: 2 }));
    expect(lim.breadcrumbs).toHaveLength(2);
    expect(lim.total).toBe(4);
    const bad = await call("get_breadcrumbs", { around: "yesterday" });
    expect(dataOf(bad).error.code).toBe("INVALID_ARGUMENT");
    const badWin = await call("get_breadcrumbs", { windowMs: 120000 });
    expect(dataOf(badWin).error.code).toBe("INVALID_ARGUMENT");
  });

  it("rejects unknown extra arguments via SDK validation", async () => {
    let rejected = false;
    let sawToolError = false;
    try {
      const res = (await client.callTool({ name: "get_errors", arguments: { bogus: true } })) as { isError?: boolean; content?: Array<{ text?: string }> };
      sawToolError = res.isError === true;
      rejected = sawToolError;
    } catch (err) {
      rejected = true;
      expect(String(err)).toMatch(/validation|Invalid/i);
    }
    expect(rejected).toBe(true);
    void sawToolError;
  });

  it("redaction invariant: no raw fixture secret appears in any tool output", () => {
    expect(outputs.length).toBeGreaterThan(15);
    expectNoRawSecrets(outputs);
  });
});
