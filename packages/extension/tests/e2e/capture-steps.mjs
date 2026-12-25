// Opt-in capture, grouped errors and masked findings, copy report, reload delta.

import assert from "node:assert/strict";
import { AWS_EXAMPLE, MASK, assertNoSecrets, sleep, step, waitFor } from "./support.mjs";

/** Creates the main tab (t.pageA) and its popup (t.panelA) used by later steps. */
export async function captureSteps(t) {
  const { ctx, findTabId, mainOrigin, openPanel, sessionForOrigin } = t;

  // ---------- capture off until opted in ----------
  const pageA = await ctx.newPage();
  await pageA.goto(`${mainOrigin}/api/items`);
  await sleep(350);
  const tabA = await findTabId(`${mainOrigin}/api/items`);
  const panelA = await openPanel(tabA);

  await step("capture is opt-in: disabled site sends nothing and the panel shows empty/off states", async () => {
    const res = await t.mcp.call("list_sessions");
    assert.equal(res.isError, false);
    assert.equal(res.data.sessions.length, 0, "no session is created before capture is enabled");
    assert.ok(res.text.includes("No sessions captured yet."));
    const body = await panelA.locator("body").innerText();
    assert.ok(body.includes("Capture is off for this site"));
    const sw = panelA.getByRole("switch", { name: "Capture on this site" });
    assert.equal(await sw.getAttribute("aria-checked"), "false");
    assert.equal(await panelA.getByRole("button", { name: "Copy all" }).count(), 0, "nothing to copy");
    assert.equal(await panelA.getByRole("button", { name: "Clear" }).count(), 0, "nothing to clear");
    // Active checks are Phase 4: no button is offered, and the worker refuses the request.
    assert.equal(await panelA.getByRole("button", { name: "Run checks" }).count(), 0);
    const run = await panelA.evaluate((tabId) => chrome.runtime.sendMessage({ type: "inspect:run-checks", tabId }), tabA);
    assert.deepEqual([run.ok, run.error], [false, "NOT_AVAILABLE"]);
  });

  // ---------- enable capture, fresh load of fixture ----------
  await step("enabling capture registers hooks and a fresh fixture load produces grouped errors + masked findings", async () => {
    const sw = panelA.getByRole("switch", { name: "Capture on this site" });
    await sw.click();
    await waitFor(async () => (await sw.getAttribute("aria-checked")) === "true", "capture switch on");
    await waitFor(async () => !(await panelA.locator("body").innerText()).includes("Capture is off for this site"), "capture banner gone");
    await sleep(500); // let the first page-scan of /api/items settle (no findings there)

    await pageA.goto(`${mainOrigin}/`);
    await pageA.waitForLoadState("load");
    await sleep(900); // warnings at 120/240/360ms, rejection at 400ms, profile scan
    await pageA.locator("#apply-coupon").click();
    await sleep(1600); // POST 500 + 150ms delayed TypeError + response scans

    const errRes = await waitFor(async () => {
      const res = await t.mcp.call("get_errors");
      const groups = res.data.groups || [];
      const events = groups.reduce((n, g) => n + (g.count || 0), 0);
      return !res.isError && groups.length === 5 && events === 7 ? res : null;
    }, "5 error groups / 7 events via MCP", 10000);
    const findRes = await waitFor(async () => {
      const res = await t.mcp.call("get_security_findings");
      return !res.isError && res.data.totalFindings === 4 ? res : null;
    }, "4 findings via MCP", 10000);

    const sessions = await waitFor(async () => {
      const res = await t.mcp.call("list_sessions");
      const s = sessionForOrigin(res, mainOrigin);
      return s && s.counts.groups === 5 && s.counts.errors === 7 && s.counts.findings === 4 ? res : null;
    }, "session summary via MCP");
    const sess = sessionForOrigin(sessions, mainOrigin);
    assert.match(sess.id, new RegExp(`^[0-9a-f]{16}:${tabA}:[0-9a-f]{6}$`));
    assert.equal(sess.title, "Inspect fixture — broken checkout");
    assert.equal(sess.counts.highOrCriticalFindings, 3);
    assert.ok(sessions.text.includes("5 groups / 7 errors / 4 findings"));

    const groups = errRes.data.groups;
    const byTitle = (needle) => groups.find((g) => g.title.includes(needle));
    const typeErr = byTitle("Uncaught TypeError: Cannot read properties of undefined (reading 'total')");
    const post500 = byTitle("POST /api/cart/apply-coupon → 500");
    const rejection = byTitle("Uncaught (in promise) Error: inventory sync failed");
    const asset404 = byTitle("Failed to load img");
    const warning = byTitle('Warning: Each child in a list should have a unique "key" prop.');
    assert.ok(typeErr && post500 && rejection && asset404 && warning, "all planted fixture error groups present");
    assert.equal(warning.count, 3, "three identical warnings are grouped with count 3");
    assert.equal(warning.severity, "low");
    assert.equal(typeErr.severity, "high");
    assert.equal(post500.severity, "high");
    assert.ok(typeErr.location && String(typeErr.location.file).endsWith("/cart.js") && typeErr.location.line === 17, "TypeError location is cart.js:17");
    assert.ok(typeErr.trigger && String(typeErr.trigger.type) === "click" && String(typeErr.trigger.label).includes("Apply coupon"), "click trigger recorded");
    assert.ok(typeErr.relatedGroupIds.includes(post500.id) && post500.relatedGroupIds.includes(typeErr.id), "exception is linked to the preceding 500");
    assert.ok(post500.request && post500.request.status === 500 && String(post500.request.responseBodyPreview).includes("coupon_expired"));
    assert.ok(String(post500.request.responseBodyPreview).includes("at applyCoupon"), "redacted response preview keeps the debug stack");

    const rules = findRes.data.findings.map((f) => f.ruleId).sort();
    assert.deepEqual(rules, [
      "disclosure.sensitive-json-field",
      "disclosure.verbose-stacktrace",
      "secret.generic-assignment",
      "secret.stripe-live-secret",
    ]);
    assert.deepEqual(findRes.data.counts, { critical: 2, high: 1, medium: 1, low: 0, info: 0 });
    const fStripe = findRes.data.findings.find((f) => f.ruleId === "secret.stripe-live-secret");
    const fGeneric = findRes.data.findings.find((f) => f.ruleId === "secret.generic-assignment");
    const fJson = findRes.data.findings.find((f) => f.ruleId === "disclosure.sensitive-json-field");
    const fVerbose = findRes.data.findings.find((f) => f.ruleId === "disclosure.verbose-stacktrace");
    assert.equal(fStripe.severity, "critical");
    assert.equal(fStripe.mode, "observed");
    assert.equal(fStripe.confidence, "certain");
    assert.equal(fStripe.maskedEvidence, `sk_live_${MASK.repeat(8)}0001`);
    assert.equal(fStripe.where.location, "inline-script");
    assert.equal(fStripe.where.line, 13, "inline script finding keeps delivered-HTML line number");
    assert.equal(fStripe.where.column, 38);
    assert.equal(fGeneric.severity, "high");
    assert.equal(fGeneric.maskedEvidence, `f3a9${MASK.repeat(8)}9788`);
    assert.ok(String(fGeneric.where.url).endsWith("/app.js") && fGeneric.where.line === 5);
    assert.equal(fGeneric.where.location, "script");
    assert.equal(fJson.severity, "critical");
    assert.equal(fJson.where.field, "password_hash");
    assert.ok(String(fJson.where.url).endsWith("/api/profile"));
    assert.equal(fVerbose.severity, "medium");
    assert.ok(String(fVerbose.where.url).endsWith("/api/cart/apply-coupon"));
    assert.ok(findRes.text.includes("Active probes are not available in this build"));
    assert.equal(findRes.text.includes(AWS_EXAMPLE), false, "AWS example key must not appear or be flagged");
    assert.equal(findRes.text.includes("pk_live_TESTONLYpublishable000"), false, "publishable key must not be flagged");
    assert.equal(JSON.stringify(findRes.data.findings).toLowerCase().includes("aws"), false, "no AWS finding for the EXAMPLE value");
    assertNoSecrets(errRes, "get_errors output");
    assertNoSecrets(findRes, "get_security_findings output");

    // get_error detail keeps the masked/redacted invariants too.
    const detail = await t.mcp.call("get_error", { errorId: typeErr.id });
    assert.equal(detail.isError, false);
    assert.ok(detail.text.includes("applyCoupon") || detail.text.includes("cart.js"), "detail names the error location");
    assertNoSecrets(detail, "get_error output");

    await waitFor(async () => (await panelA.locator("body").innerText()).includes("5 errors, seen 7 times"), "panel summary 5 errors / 7 times");
    const panelBody = await panelA.locator("body").innerText();
    assert.equal(await panelA.getByRole("listitem").filter({ has: panelA.locator("[data-severity]") }).count(), 5, "every error is listed");
    const crash = panelA.getByRole("button", { name: /reading 'total'/ });
    if ((await crash.getAttribute("aria-expanded")) !== "true") await crash.click();
    const steps = await panelA.getByRole("list", { name: "What happened" }).innerText();
    assert.match(steps, /You clicked[\s\S]*Request failed\s+POST \/api\/cart\/apply-coupon returned 500[\s\S]*Then this error\s+\/cart\.js:17/);
    await panelA.getByRole("button", { name: "Exposure 4" }).click();
    assert.equal(await panelA.getByRole("listitem").count(), 4, "every finding is listed");
    for (const row of await panelA.getByRole("listitem").getByRole("button").all()) {
      await row.click();
      assertNoSecrets(await panelA.locator("body").innerText(), "expanded finding");
      if ((await row.innerText()).includes("Stripe")) assert.ok((await panelA.locator("body").innerText()).includes(`sk_live_${MASK.repeat(8)}0001`));
    }
    assert.ok((await panelA.locator("body").innerText()).includes("4 findings, 2 critical"));
    await panelA.getByRole("button", { name: "Errors 5" }).click();
    assertNoSecrets(panelBody, "panel text");
    const badge = await panelA.evaluate(async (id) => ({
      text: await chrome.action.getBadgeText({ tabId: id }),
      title: await chrome.action.getTitle({ tabId: id }),
    }), tabA);
    assert.equal(badge.text, "8");
    assert.equal(badge.title, "Inspect — 5 error groups, 4 findings (capture on)");
    return sess.id;
  });

  // ---------- copy report ----------
  await step("Copy report writes the masked markdown report to the clipboard (no raw values/token)", async () => {
    await panelA.evaluate(() => {
      const w = window;
      try {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: { writeText: async (text) => { w.__inspectCopied = text; } },
        });
      } catch {
        navigator.clipboard.writeText = async (text) => { w.__inspectCopied = text; };
      }
    });
    await panelA.getByRole("button", { name: "Copy all" }).click();
    await waitFor(async () => (await panelA.locator("[data-testid=message]").innerText()).includes("Copied. Paste it into your agent."), "copied confirmation");
    const report = await panelA.evaluate(() => window.__inspectCopied || "");
    assert.ok(report.length > 200 && report.length <= 12000, "report is bounded");
    assert.ok(report.startsWith("# Inspect report — Inspect fixture — broken checkout"), "report header includes title");
    assert.ok(report.includes(`Page: ${mainOrigin}/`));
    assert.ok(report.includes("## Errors") && report.includes("## Exposure"));
    assert.ok(report.includes("Uncaught TypeError: Cannot read properties of undefined (reading 'total')"));
    assert.ok(report.includes("POST /api/cart/apply-coupon → 500"));
    assert.ok(report.includes('Warning: Each child in a list should have a unique "key" prop.'));
    assert.ok(report.includes("secret.stripe-live-secret") && report.includes(`sk_live_${MASK.repeat(8)}0001`));
    assert.ok(report.includes("secret.generic-assignment") && report.includes(`f3a9${MASK.repeat(8)}9788`));
    assert.ok(report.includes("disclosure.sensitive-json-field"));
    assert.ok(report.includes("Active probes were not run."));

    const crash = panelA.getByRole("button", { name: /reading 'total'/ });
    if ((await crash.getAttribute("aria-expanded")) !== "true") await crash.click();
    await panelA.getByRole("button", { name: "Copy this error" }).click();
    const one = await waitFor(() => panelA.evaluate((all) => (window.__inspectCopied !== all ? window.__inspectCopied : ""), report), "single error copied");
    assert.ok(one.includes("reading 'total'") && one.includes("before it: You clicked: Apply coupon"), "one error with what led to it");
    assert.equal(one.includes("inventory sync failed") || one.includes("## Exposure"), false, "nothing else is included");
    assertNoSecrets(one, "single error report");
    assertNoSecrets(report, "copied report");
    assert.equal(report.includes(AWS_EXAMPLE), false);
  });

  // ---------- reload delta ----------
  await step("reload delta marks non-repeated errors resolved, and repeating the action re-observes them", async () => {
    await pageA.reload();
    await pageA.waitForLoadState("load");
    const afterReload = await waitFor(async () => {
      const res = await t.mcp.call("get_errors");
      const d = res.data.delta;
      if (!d || !Array.isArray(d.resolved) || d.resolved.length < 2) return null;
      if (d.remaining !== 3 || !res.data.groups || res.data.groups.length !== 3) return null;
      return res;
    }, "delta.resolved after reload", 10000);
    const resolvedTitles = afterReload.data.delta.resolved.map((r) => r.title).join("\n");
    assert.ok(resolvedTitles.includes("Uncaught TypeError: Cannot read properties of undefined"), "TypeError is resolved since reload until repeated");
    assert.ok(resolvedTitles.includes("POST /api/cart/apply-coupon → 500"), "POST 500 is resolved since reload until repeated");
    assert.equal(afterReload.data.delta.remaining, 3, "rejection, asset 404 and warnings remain after reload");
    assert.equal(afterReload.data.groups.length, 3);
    assert.equal(afterReload.data.groups.some((g) => g.title.includes("apply-coupon → 500")), false);
    assertNoSecrets(afterReload, "get_errors after reload");

    await pageA.locator("#apply-coupon").click();
    await sleep(1600);
    const afterRepeat = await waitFor(async () => {
      const res = await t.mcp.call("get_errors");
      const d = res.data.delta;
      if (!res.isError && res.data.groups && res.data.groups.length === 5 && d && d.resolved.length === 0 && d.remaining === 5) return res;
      return null;
    }, "5 groups re-observed after repeating the action", 10000);
    assert.ok(afterRepeat.text.includes("POST /api/cart/apply-coupon → 500"));
    assert.ok(afterRepeat.text.includes("Uncaught TypeError"));
  });
  Object.assign(t, { pageA, panelA });
}
