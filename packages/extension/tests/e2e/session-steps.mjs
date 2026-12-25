// Session scoping, capture off, non-allowlisted origins and daemon restarts.

import assert from "node:assert/strict";
import { openMcp } from "./mcp-client.mjs";
import { spawnDaemon, stopProc } from "./processes.mjs";
import { DEFAULTS, assertNoSecrets, sleep, step, waitFor } from "./support.mjs";

/** Per-tab scoping, scoped clear, capture off, non-allowlisted origin. */
export async function sessionSteps(t) {
  const { ctx, findTabId, fixturePort, mainOrigin, openPanel, pageA, panelA, secondOrigin, sessionForOrigin } = t;

  // ---------- second site/session + scoped clear ----------
  await step("sessions are scoped per tab: clearing the selected session leaves another site's session intact", async () => {
    const pageB = await ctx.newPage();
    await pageB.goto(`${secondOrigin}/api/items`);
    await sleep(300);
    const tabB = await findTabId(`${secondOrigin}/api/items`);
    const panelB = await openPanel(tabB);
    const swB = panelB.getByRole("switch", { name: "Capture on this site" });
    await swB.click();
    await waitFor(async () => (await swB.getAttribute("aria-checked")) === "true", "capture switch on (site B)");
    await sleep(400);
    await pageB.goto(`${secondOrigin}/`);
    await pageB.waitForLoadState("load");
    await sleep(1300);

    let debugSessions = "";
    const both = await waitFor(async () => {
      const res = await t.mcp.call("list_sessions");
      debugSessions = res.text;
      const a = sessionForOrigin(res, mainOrigin);
      const b = sessionForOrigin(res, secondOrigin);
      const okB = b && b.counts.groups === 3 && b.counts.errors === 5 && b.counts.findings === 3;
      const okA = a && a.counts.groups === 5 && a.counts.errors >= 7;
      return okA && okB && res.data.sessions.length === 2 ? res : null;
    }, "two independent sessions via MCP").catch((err) => {
      throw new Error(`${err.message} | sessions: ${debugSessions.replace(/\n/g, " | ")}`);
    });
    const sessA = sessionForOrigin(both, mainOrigin);
    const sessB = sessionForOrigin(both, secondOrigin);
    assert.notEqual(sessA.id, sessB.id);
    assert.match(sessB.id, new RegExp(`:${tabB}:[0-9a-f]{6}$`));

    await waitFor(async () => await panelA.getByRole("button", { name: "Clear" }).isEnabled(), "Clear enabled on tab A");
    await panelA.getByRole("button", { name: "Clear" }).click();
    await waitFor(async () => (await panelA.locator("body").innerText()).includes("Cleared captured data for this page."), "clear confirmation on tab A");
    await waitFor(async () => {
      const body = await panelA.locator("body").innerText();
      return body.includes("No errors so far") && body.includes("Errors 0") && body.includes("Exposure 0");
    }, "panel empty after Clear");
    assert.equal(await panelA.getByRole("button", { name: "Copy all" }).count(), 0, "nothing to copy");
    assert.equal(await panelA.getByRole("button", { name: "Clear" }).count(), 0, "nothing to clear");

    const afterClear = await waitFor(async () => {
      const res = await t.mcp.call("list_sessions");
      const a = sessionForOrigin(res, mainOrigin);
      const b = sessionForOrigin(res, secondOrigin);
      const okA = a && a.counts.groups === 0 && a.counts.errors === 0 && a.counts.findings === 0;
      const okB = b && b.counts.groups === 3 && b.counts.errors === 5 && b.counts.findings === 3;
      return okA && okB ? res : null;
    }, "scoped clear: A empty, B intact");
    assert.equal(afterClear.data.sessions.length, 2);
    const errsA = await t.mcp.call("get_errors", { sessionId: sessA.id });
    assert.equal(errsA.isError, false);
    assert.ok(errsA.text.includes("No errors captured"), "cleared session has no errors");
    const findsA = await t.mcp.call("get_security_findings", { sessionId: sessA.id });
    assert.equal(findsA.isError, false);
    assert.equal(findsA.data.totalFindings, 0, "clear also removes findings for the selected session");
    const errsB = await t.mcp.call("get_errors", { sessionId: sessB.id });
    assert.equal(errsB.data.groups.length, 3, "other session still has its 3 groups");
    const findsB = await t.mcp.call("get_security_findings", { sessionId: sessB.id });
    assert.equal(findsB.data.totalFindings, 3, "other session still has its 3 findings");
    await panelB.close();
    await pageB.close();
  });

  // ---------- capture off stops new events ----------
  await step("turning capture off stops new events even when the page still throws", async () => {
    const swA = panelA.getByRole("switch", { name: "Capture on this site" });
    assert.equal(await swA.getAttribute("aria-checked"), "true");
    await swA.click();
    await waitFor(async () => (await swA.getAttribute("aria-checked")) === "false", "capture switch off");
    await waitFor(async () => (await panelA.locator("body").innerText()).includes("Capture is off for this site"), "capture off banner");

    let pageThrew = 0;
    pageA.on("pageerror", () => { pageThrew += 1; });
    await pageA.locator("#apply-coupon").click();
    await waitFor(async () => pageThrew > 0, "page threw while capture is off", 4000);
    await sleep(500);
    const res = await t.mcp.call("list_sessions");
    const a = sessionForOrigin(res, mainOrigin);
    assert.equal(a.counts.groups, 0, "no error group captured while capture is off");
    assert.equal(a.counts.errors, 0);
    assert.equal(a.counts.findings, 0);
    assert.ok((await panelA.locator("body").innerText()).includes("Capture is off for this site"));
  });

  // ---------- non-allowlisted origin ----------
  await step("non-allowlisted origin is reported as such, offers no active checks and captures nothing", async () => {
    const pageC = await ctx.newPage();
    await pageC.goto(`http://fixture.test:${fixturePort}/api/items`);
    await sleep(250);
    const tabC = await findTabId(`http://fixture.test:${fixturePort}/`);
    const panelC = await openPanel(tabC);
    const body = await panelC.locator("body").innerText();
    assert.ok(body.includes(`fixture.test:${fixturePort}`), "panel names the site");
    assert.ok(body.includes("Capture is off for this site"));
    const state = await panelC.evaluate((tabId) => chrome.runtime.sendMessage({ type: "inspect:get-state", tabId }), tabC);
    assert.equal(state.allowlist.originAllowed, false, "origin is not allowlisted");
    const run = await panelC.evaluate((tabId) => chrome.runtime.sendMessage({ type: "inspect:run-checks", tabId }), tabC);
    assert.equal(run.ok, false, "active checks are refused");
    assert.equal(await panelC.getByRole("button", { name: "Run checks" }).count(), 0);
    assert.equal(await panelC.getByRole("button", { name: "Copy all" }).count(), 0);
    assert.equal(await panelC.getByRole("switch", { name: "Capture on this site" }).getAttribute("aria-checked"), "false");
    await panelC.close();
    await pageC.close();
    const sessions = await t.mcp.call("list_sessions", { includeIdle: true });
    assert.equal(sessionForOrigin(sessions, `http://fixture.test:${fixturePort}`), undefined, "non-allowlisted visit captured nothing");
  });
}

/** Replaces t.daemon and t.mcp. */
export async function daemonRestartStep(t) {
  const { allowPanelOf, connCopy, daemonPort, home, logs, mainOrigin, options, pageA, panelA, rawToken, sessionForOrigin, token } = t;

  // ---------- service-worker reconnect + outbox flush ----------
  await step("service worker reconnects after the daemon restarts and flushes queued frames in order", async () => {
    // Re-enable capture, let the re-scan settle, then clear so only the offline click remains.
    const swA = panelA.getByRole("switch", { name: "Capture on this site" });
    await swA.click();
    await waitFor(async () => (await swA.getAttribute("aria-checked")) === "true", "capture re-enabled");
    await sleep(700);
    await waitFor(async () => await panelA.getByRole("button", { name: "Clear" }).isEnabled(), "Clear enabled after re-scan");
    await panelA.getByRole("button", { name: "Clear" }).click();
    await waitFor(async () => (await panelA.locator("body").innerText()).includes("No errors so far"), "cleared before outage");
    await waitFor(async () => {
      const res = await t.mcp.call("list_sessions");
      const a = sessionForOrigin(res, mainOrigin);
      return a && a.counts.errors === 0 && a.counts.findings === 0;
    }, "daemon store clear before outage");

    await stopProc(t.daemon);
    await waitFor(async () => (await connCopy(options)).includes("Inspect isn’t running"), "options offline copy during outage", 10000);
    assert.equal(await allowPanelOf(options).getByText("Allowlist unavailable").count(), 1, "offline options marks allowlist unavailable");
    t.mcp.close();
    t.mcp = null;

    let pageThrew = 0;
    pageA.on("pageerror", () => { pageThrew += 1; });
    await pageA.locator("#apply-coupon").click();
    await waitFor(async () => pageThrew > 0, "page threw while daemon offline", 4000);
    await sleep(900); // POST 500 + delayed TypeError + response scan happen while offline → queued in outbox

    t.daemon = spawnDaemon(home, daemonPort, logs.daemon);
    assert.equal(rawToken(), token, "token persists across daemon restart");
    t.mcp = await openMcp(daemonPort, token, 12000);
    await waitFor(async () => (await connCopy(options)).includes("Inspect is running"), "extension reconnected after daemon restart", 25000);
    await waitFor(async () => (await allowPanelOf(options).getByText("Allowlist unavailable").count()) === 0, "allowlist available again");
    const status = await waitFor(async () => {
      const res = await t.mcp.call("status");
      return res.data.bridge && res.data.bridge.extensionConnected === true ? res : null;
    }, "extension connected after restart");
    assert.equal(status.data.bridge.pairingRequired, false, "token persisted in bridge.json still pairs after restart");
    assert.deepEqual(status.data.allowlist, DEFAULTS, "fresh daemon reads the same user allowlist");

    const flushed = await waitFor(async () => {
      const res = await t.mcp.call("get_errors");
      const ok =
        !res.isError &&
        res.text.includes("POST /api/cart/apply-coupon → 500") &&
        res.text.includes("Uncaught TypeError: Cannot read properties of undefined");
      return ok ? res : null;
    }, "queued errors flushed to the restarted daemon", 12000);
    assertNoSecrets(flushed, "flushed get_errors output");
    const findings = await waitFor(async () => {
      const res = await t.mcp.call("get_security_findings");
      return !res.isError && res.data.totalFindings >= 1 && res.data.findings.some((f) => f.ruleId === "disclosure.verbose-stacktrace") ? res : null;
    }, "queued finding flushed to the restarted daemon", 8000);
    assertNoSecrets(findings, "flushed get_security_findings output");
    const sessions = await t.mcp.call("list_sessions");
    const sess = sessionForOrigin(sessions, mainOrigin);
    assert.ok(sess, "flushed session metadata carries the fixture URL/title to the restarted daemon");
    assert.equal(sess.title, "Inspect fixture — broken checkout");
    assert.ok(sess.counts.groups >= 2 && sess.counts.findings >= 1);
  });
}
