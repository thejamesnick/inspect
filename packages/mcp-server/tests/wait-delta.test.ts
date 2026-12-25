import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { replayOverBridge } from "../src/replay.js";
import { TestBridgeClient } from "./bridge-client.js";
import { dataOf, expectNoRawSecrets, replayFixture, startContract, textOf, type Contract } from "./contract-harness.js";
import { sleep } from "./helpers.js";

describe("MCP contract: waiting, clearing and reload delta", () => {
  let port: number;
  let token: string;
  let client: Contract["client"];
  let outputs: Contract["outputs"];
  let call: Contract["call"];
  let stop: Contract["stop"];

  beforeAll(async () => {
    ({ port, token, client, outputs, call, stop } = await startContract("2026-12-25T10:10:00.000Z"));
    expect((await replayOverBridge(replayFixture("events.jsonl"), { port, token })).events).toBe(10);
  });

  afterAll(() => stop?.());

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

  it("redaction invariant: no raw fixture secret appears in any tool output", () => {
    expect(outputs.length).toBeGreaterThan(8);
    expectNoRawSecrets(outputs);
  });
});
