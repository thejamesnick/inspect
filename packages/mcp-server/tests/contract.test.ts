import { readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Bridge, loadOrCreateBridgeConfig } from "../src/bridge.js";
import { isOriginAllowed, loadAllowlist, normalizeOrigin, parseAllowlistEntry } from "../src/allowlist.js";
import { parseReplay, replayOverBridge } from "../src/replay.js";
import { Store } from "../src/store.js";
import { createInspectServer, NO_SESSIONS_MESSAGE, SERVER_VERSION } from "../src/tools.js";
import { TestBridgeClient } from "./bridge-client.js";
import { freePort, sleep, tempInspectHome } from "./helpers.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
const fixturesDir = resolve(repoRoot, "fixtures/broken-app");

// Raw fake fixture values that must NEVER appear in any tool output.
const FORBIDDEN = [
  "sk_live_TESTONLYfixtureKey0001",
  "TESTONLYfixtureKey",
  "pk_live_TESTONLYpublishable000",
  "f3a9c2e1b7d84f60a1c2e3d4b5a69788",
  "password_hash\":\"$2b$12$fixture",
  "$2b$12$fixturefixture",
  "inspect-fixture-not-a-real-key-0000",
  "fixture-token-not-real",
];

function assertNoRawSecrets(payload: unknown, label: string): void {
  const blob = typeof payload === "string" ? payload : JSON.stringify(payload);
  for (const raw of FORBIDDEN) {
    if (blob.includes(raw)) throw new Error(`raw fixture secret leaked in ${label}: ${raw.slice(0, 6)}…`);
  }
}

function replayFixture(name: string) {
  const file = resolve(fixturesDir, name);
  return parseReplay(readFileSync(file, "utf8"), { baseDir: dirname(file) });
}

describe("Inspect MCP contract (in-memory transport + real loopback bridge)", () => {
  let home: string;
  let port: number;
  let token = "";
  let store: Store;
  let bridge: Bridge;
  let client: Client;
  let fixedNow = "2026-12-25T10:10:00.000Z";
  const outputs: Array<{ label: string; result: unknown }> = [];
  const fixture = replayFixture("events.jsonl");

  async function call(name: string, args: Record<string, unknown> = {}) {
    const res = (await client.callTool({ name, arguments: args })) as {
      content: Array<{ type: string; text?: string }>;
      structuredContent?: Record<string, unknown>;
      isError?: boolean;
    };
    outputs.push({ label: `${name} ${JSON.stringify(args)}`, result: res });
    return res;
  }
  const dataOf = (res: Awaited<ReturnType<typeof call>>) => res.structuredContent as Record<string, any>;
  const textOf = (res: Awaited<ReturnType<typeof call>>) => res.content.map((c) => c.text ?? "").join("\n");

  beforeAll(async () => {
    home = tempInspectHome();
    process.env.INSPECT_HOME = home;
    process.env.INSPECT_RESET_TOKEN = "1";
    port = await freePort();
    const cfg = loadOrCreateBridgeConfig(port);
    token = cfg.token;
    delete process.env.INSPECT_RESET_TOKEN;
    store = new Store(() => fixedNow);
    bridge = new Bridge(store, port, token);
    const state = await bridge.start();
    expect(state).toBe("listening");
    const server = createInspectServer({ store, bridge, now: () => fixedNow });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({ name: "inspect-contract-test", version: "0.0.0" });
    await client.connect(clientTransport);
  });

  afterAll(async () => {
    try {
      await client?.close();
    } catch {
      // ignore
    }
    await bridge?.stop();
    delete process.env.INSPECT_HOME;
  });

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

  it("wait_for_errors validates timeout, times out cleanly, and wakes on new errors over the bridge", async () => {
    const tooBig = await call("wait_for_errors", { timeoutMs: 60001 });
    expect(tooBig.isError).toBe(true);
    expect(dataOf(tooBig).error.code).toBe("TIMEOUT_INVALID");
    const negative = await call("wait_for_errors", { timeoutMs: -5 });
    expect(dataOf(negative).error.code).toBe("TIMEOUT_INVALID");

    const zero = await call("wait_for_errors", { timeoutMs: 0 });
    expect(zero.isError).toBeFalsy();
    expect(dataOf(zero)).toMatchObject({ changed: false, reason: "timeout", latestSeq: 10 });
    expect((dataOf(zero).report.groups as any[]).length).toBe(5);
    expect(textOf(zero)).toContain("Wait: timeout after 0 ms");
    expect(textOf(zero)).toContain("## Errors — http://127.0.0.1:5188/");

    const t0 = Date.now();
    const timed = await call("wait_for_errors", { timeoutMs: 120 });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(100);
    expect(dataOf(timed)).toMatchObject({ changed: false, reason: "timeout", latestSeq: 10 });

    // Now a real bridge client injects a new non-noise error and the waiter wakes.
    const pending = client.callTool({ name: "wait_for_errors", arguments: { timeoutMs: 5000, until: "new-error", afterSeq: 10 } });
    await sleep(80);
    const ext = await TestBridgeClient.paired(port, token);
    ext.send({
      type: "events",
      sessionId: "fixture:1",
      events: {
        errors: [
          {
            ts: "2026-12-25T10:00:10.000Z",
            navId: 1,
            category: "exception",
            level: "error",
            message: "RangeError: Maximum call stack size exceeded",
            frames: [{ fn: "recurse", file: "http://127.0.0.1:5188/app.js", line: 9, column: 3 }],
          },
        ],
      },
    });
    const ack = await ext.next((m) => m.type === "ack");
    expect(ack.seq).toBe(11);
    const woke = (await pending) as { structuredContent?: Record<string, any>; content: Array<{ text?: string }> };
    outputs.push({ label: "wait_for_errors (woke)", result: woke });
    const wd = woke.structuredContent!;
    expect(wd.changed).toBe(true);
    expect(wd.reason).toBe("new-error");
    expect(wd.latestSeq).toBe(11);
    expect((wd.report.groups as any[]).some((g) => g.title.includes("Maximum call stack"))).toBe(true);
    expect(woke.content[0]?.text).toContain("Wait: new-error");

    // group-count-change: an extra event for an existing group does NOT wake; a brand-new group does.
    const pending2 = client.callTool({ name: "wait_for_errors", arguments: { timeoutMs: 600, until: "group-count-change", afterSeq: 11 } });
    await sleep(60);
    ext.send({
      type: "events",
      sessionId: "fixture:1",
      events: { errors: [{ ts: "2026-12-25T10:00:11.000Z", navId: 1, category: "exception", level: "error", message: "Uncaught TypeError: Cannot read properties of undefined (reading 'total')", frames: [{ file: "http://127.0.0.1:5188/cart.js", line: 17, column: 26 }] }] },
    });
    await ext.next((m) => m.type === "ack");
    const g2 = (await pending2) as { structuredContent?: Record<string, any> };
    outputs.push({ label: "wait_for_errors (group-count-change timeout)", result: g2 });
    expect(g2.structuredContent).toMatchObject({ changed: false, reason: "timeout" });

    const pending3 = client.callTool({ name: "wait_for_errors", arguments: { timeoutMs: 4000, until: "group-count-change", afterSeq: 12 } });
    await sleep(60);
    ext.send({
      type: "events",
      sessionId: "fixture:1",
      events: { errors: [{ ts: "2026-12-25T10:00:12.000Z", navId: 1, category: "console", level: "error", message: "Assertion failed: cart state missing" }] },
    });
    await ext.next((m) => m.type === "ack");
    const g3 = (await pending3) as { structuredContent?: Record<string, any> };
    outputs.push({ label: "wait_for_errors (group-count-change)", result: g3 });
    expect(g3.structuredContent).toMatchObject({ changed: true, reason: "group-count-change", latestSeq: 13 });

    // noise-only events do not trigger new-error
    const pendingNoise = client.callTool({ name: "wait_for_errors", arguments: { timeoutMs: 400, until: "new-error", afterSeq: 13 } });
    await sleep(60);
    ext.send({
      type: "events",
      sessionId: "fixture:1",
      events: { errors: [{ ts: "2026-12-25T10:00:13.000Z", navId: 1, category: "network", level: "error", message: "GET /favicon.ico → 404", request: { method: "GET", url: "http://127.0.0.1:5188/favicon.ico", status: 404, resourceType: "image", sameOrigin: true } }] },
    });
    await ext.next((m) => m.type === "ack");
    const noiseWait = (await pendingNoise) as { structuredContent?: Record<string, any> };
    outputs.push({ label: "wait_for_errors (noise ignored)", result: noiseWait });
    expect(noiseWait.structuredContent).toMatchObject({ changed: false, reason: "timeout" });
    await ext.close();
  });

  it("wait_for_errors resolves with reason cleared when clear_errors is called", async () => {
    const pending = client.callTool({ name: "wait_for_errors", arguments: { timeoutMs: 5000, until: "change", afterSeq: 14 } });
    await sleep(80);
    const cleared = await call("clear_errors", { scope: "all" });
    expect(cleared.isError).toBeFalsy();
    const cd = dataOf(cleared);
    expect(cd.cleared.errors).toBeGreaterThan(0);
    expect(cd.cleared.findings).toBe(6);
    expect(textOf(cleared)).toContain("not fix verification");
    const woke = (await pending) as { structuredContent?: Record<string, any> };
    outputs.push({ label: "wait_for_errors (cleared)", result: woke });
    expect(woke.structuredContent).toMatchObject({ changed: true, reason: "cleared" });
    expect(woke.structuredContent!.report.groups).toEqual([]);
    const after = await call("get_errors");
    expect(after.isError).toBeFalsy();
    expect(textOf(after)).toBe("## Errors — http://127.0.0.1:5188/\nNo errors captured for http://127.0.0.1:5188/.");
    expect(dataOf(after).groups).toEqual([]);
    expect(dataOf(after).delta).toBeUndefined();
    const sec = dataOf(await call("get_security_findings"));
    expect(sec.findings).toEqual([]);
    // session itself is kept
    expect((dataOf(await call("list_sessions")).sessions as any[])[0].id).toBe("fixture:1");
  });

  it("shows an evidence-based delta after reload: groups not re-observed become resolved", async () => {
    expect((await replayOverBridge(replayFixture("events.jsonl"), { port, token })).events).toBe(10);
    // before the reload there is only one nav → no delta
    const before = dataOf(await call("get_errors"));
    expect(before.delta).toBeUndefined();

    expect((await replayOverBridge(replayFixture("events-after-reload.jsonl"), { port, token })).events).toBe(5);
    const res = await call("get_errors");
    const d = dataOf(res);
    expect(d.delta).toBeDefined();
    expect(d.delta.sinceNav).toBe(2);
    expect(d.delta.resolved).toHaveLength(1);
    expect(d.delta.resolved[0].title).toContain("reading 'total'");
    expect(d.delta.resolved[0].severity).toBe("high");
    expect(d.delta.remaining).toBe(4);
    expect(d.delta.newGroupIds).toEqual([]);
    // the TypeError group is not in the current group list
    expect((d.groups as any[]).some((g) => g.title.includes("reading 'total'"))).toBe(false);
    expect((d.groups as any[]).some((g) => g.request?.status === 500)).toBe(true);
    expect(textOf(res)).toContain("delta since reload (nav 2): 1 resolved");
    expect(textOf(res)).toContain("4 remaining");
    expect(textOf(res)).toContain("resolved: Uncaught TypeError: Cannot read properties of undefined (reading 'total')");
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
    for (const { label, result } of outputs) {
      assertNoRawSecrets(result, label);
    }
    // Also check the raw serialized structured content of every collected result.
    const all = JSON.stringify(outputs);
    for (const raw of FORBIDDEN) expect(all).not.toContain(raw);
  });
});

describe("allowlist", () => {
  it("defaults to loopback wildcard ports only and matches scheme/host/port", () => {
    process.env.INSPECT_HOME = tempInspectHome();
    const list = loadAllowlist();
    expect(list.entries).toEqual(["http://localhost:*", "http://127.0.0.1:*", "http://[::1]:*"]);
    expect(isOriginAllowed("http://localhost:5188", list)).toBe(true);
    expect(isOriginAllowed("http://localhost:80", list)).toBe(true);
    expect(isOriginAllowed("http://127.0.0.1:3000", list)).toBe(true);
    expect(isOriginAllowed("http://[::1]:5188", list)).toBe(true);
    expect(isOriginAllowed("https://localhost:5188", list)).toBe(false);
    expect(isOriginAllowed("http://localhost.evil.test:5188", list)).toBe(false);
    expect(isOriginAllowed("http://192.168.1.5:5188", list)).toBe(false);
    expect(isOriginAllowed("https://example.com", list)).toBe(false);
    expect(normalizeOrigin("http://localhost:5188/")).toBe("http://localhost:5188");
    expect(normalizeOrigin("javascript:alert(1)")).toBeNull();
    expect(normalizeOrigin("http://user:pw@localhost:5188")).toBeNull();
  });
  it("rejects wildcard ports on non-loopback entries and accepts exact user entries", () => {
    expect(parseAllowlistEntry("https://staging.example.test:*")).toBeNull();
    expect(parseAllowlistEntry("https://staging.example.test")).toEqual({ scheme: "https", hostname: "staging.example.test", port: "443" });
    expect(parseAllowlistEntry("http://localhost:3000/path")).toBeNull();
    expect(parseAllowlistEntry("ftp://localhost:21")).toBeNull();
    expect(isOriginAllowed("https://staging.example.test", ["https://staging.example.test"])).toBe(true);
    expect(isOriginAllowed("https://staging.example.test:444", ["https://staging.example.test"])).toBe(false);
    expect(isOriginAllowed("http://staging.example.test", ["https://staging.example.test"])).toBe(false);
  });
});
