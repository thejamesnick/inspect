// Steps on a disposable fixture copy: fix check, full capture surface with redaction canaries, worker termination.

import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { freePort, startFixture } from "./processes.mjs";
import { CANARIES, FIXTURE_ENTRY, assertNoSecrets, sleep, step, waitFor } from "./support.mjs";

/** Creates t.fixtureCopy and t.fixture3; the entry point cleans them up. */
export async function fixtureCopySteps(t) {
  const { ctx, findTabId, logs, openPanel, options, sessionForOrigin } = t;

  // ---------- fix verification: same trigger before and after a patch (disposable fixture copy) ----------
  t.fixtureCopy = mkdtempSync(join(tmpdir(), "inspect-e2e-fixture-"));
  cpSync(dirname(FIXTURE_ENTRY), t.fixtureCopy, { recursive: true });
  const fixturePort3 = await freePort();
  const copyOrigin = `http://127.0.0.1:${fixturePort3}`;
  t.fixture3 = startFixture(fixturePort3, logs.fixture, join(t.fixtureCopy, "server.mjs"));
  await waitFor(async () => (await fetch(`${copyOrigin}/api/items`)).ok, "fixture copy server");
  const pageD = await ctx.newPage();
  await pageD.goto(`${copyOrigin}/api/items`);
  const panelD = await openPanel(await findTabId(`${copyOrigin}/`));
  const swD = panelD.getByRole("switch", { name: "Capture on this site" });
  await swD.click();
  await waitFor(async () => (await swD.getAttribute("aria-checked")) === "true", "capture switch on (fixture copy)");
  let sessD = "";
  const TYPE_ERR = "Uncaught TypeError: Cannot read properties of undefined (reading 'total')";
  const POST_500 = "POST /api/cart/apply-coupon → 500";

  await step("fix check: the same click stops producing the TypeError after a patch, other failures stay visible, and reverting is detected", async () => {
    const pageErrors = [];
    pageD.on("pageerror", (e) => pageErrors.push(e.message));
    const cart = join(t.fixtureCopy, "public/cart.js");
    const broken = readFileSync(cart, "utf8");
    const fixed = broken.replace("const newTotal = data.cart.total;", "if (!data.cart) return;\n        const newTotal = data.cart.total;");
    assert.notEqual(fixed, broken, "patch applies to the fixture copy");

    // Load the page, wait for its timers, click, and return what MCP reports once the POST of this navigation is in.
    async function trigger(navId) {
      pageErrors.length = 0;
      await pageD.goto(`${copyOrigin}/`);
      const posted = pageD.waitForResponse((r) => r.url().endsWith("/api/cart/apply-coupon"));
      await sleep(700);
      await pageD.locator("#apply-coupon").click();
      assert.equal((await posted).status(), 500);
      await sleep(700); // past the page's 150 ms delayed callback
      return waitFor(async () => {
        sessD = sessionForOrigin(await t.mcp.call("list_sessions"), copyOrigin)?.id ?? "";
        const res = await t.mcp.call("get_errors", { sessionId: sessD });
        const post = (res.data.groups || []).find((g) => g.title.includes(POST_500));
        return post && post.count === navId && res.data.groups.some((g) => g.title.includes("inventory sync failed")) ? res : null;
      }, `POST 500 observed ${navId}x`);
    }
    const has = (res) => res.data.groups.some((g) => g.title.includes(TYPE_ERR));

    const before = await trigger(1);
    assert.equal(has(before), true, "before: TypeError reported");
    assert.equal(before.data.groups.find((g) => g.title.includes(TYPE_ERR)).location.line, 17);
    assert.ok(pageErrors.some((m) => m.includes("reading 'total'")), "before: browser confirms the TypeError");

    writeFileSync(cart, fixed);
    const after = await trigger(2);
    assert.equal(has(after), false, "after: TypeError no longer reported for the same click");
    assert.equal(pageErrors.some((m) => m.includes("reading 'total'")), false, "after: browser confirms no TypeError");
    assert.deepEqual(after.data.delta.resolved.map((r) => r.title), [TYPE_ERR], "only the patched error is resolved");
    assert.equal(after.data.groups.length, 4, "the 500, rejection, asset 404 and warning are still visible");

    writeFileSync(cart, broken);
    const reverted = await trigger(3);
    assert.equal(has(reverted), true, "reverting the patch is detected as a regression");
    assert.equal(reverted.data.delta.resolved.length, 0);
  });

  // ---------- remaining capture surface + redaction canaries ----------
  await step("console.error, XHR, network failure, CSP, submit and route are captured with sensitive values redacted", async () => {
    const closedPort = await freePort();
    await pageD.evaluate(async ({ c, deadUrl }) => {
      const quiet = (p) => p.then(() => {}, () => {});
      const xhr = (body, path) => new Promise((done) => {
        const x = new XMLHttpRequest();
        x.open("POST", path);
        x.onloadend = () => done();
        x.send(body);
      });
      await quiet(fetch(`/api/me?access_token=${c.query}`, { headers: { Authorization: `Bearer ${c.header}` } }));
      await xhr(`user=fixture&password=${c.form}`, "/api/missing-form");
      await xhr(`{"user":"fixture","password":"${c.brokenJson}"`, "/api/missing-broken");
      await quiet(fetch("/api/missing-json", { method: "POST", body: JSON.stringify({ user: "fixture", password: c.json }) }));
      await quiet(fetch(deadUrl));
      console.error("fixture console object", { token: c.consoleObject });
      console.error(`fixture console url http://fixture.invalid/cb?token=${c.consoleUrl}`);
      localStorage.setItem("fixture.note", c.storage);
      const meta = document.createElement("meta");
      meta.httpEquiv = "Content-Security-Policy";
      meta.content = "img-src 'self'";
      document.head.append(meta);
      const img = new Image();
      img.src = `http://blocked.invalid/p.png?token=${c.csp}`;
      document.body.append(img);
      history.pushState({}, "", `/checkout#access_token=${c.fragment}`);
      const form = document.createElement("form");
      form.id = "fixture-login";
      form.innerHTML = '<input id="fixture-pw" type="password" aria-label="Fixture password"><button>Sign in</button>';
      form.addEventListener("submit", (e) => e.preventDefault());
      document.body.append(form);
    }, { c: CANARIES, deadUrl: `http://127.0.0.1:${closedPort}/down` });
    await pageD.locator("#fixture-pw").fill(CANARIES.input);
    await pageD.getByRole("button", { name: "Sign in" }).click();

    const expected = [
      "GET /api/me → 401",
      "POST /api/missing-form → 404",
      "POST /api/missing-broken → 404",
      "POST /api/missing-json → 404",
      "GET /down failed",
      "fixture console object",
      "fixture console url",
      "CSP violation: img-src",
    ];
    let missing = expected;
    const errs = await waitFor(async () => {
      const res = await t.mcp.call("get_errors", { sessionId: sessD, limit: 50 });
      missing = expected.filter((t) => !(res.data.groups || []).some((g) => g.title.includes(t)));
      return missing.length ? null : res;
    }, "capture surface groups").catch((e) => {
      throw new Error(`${e.message}; missing: ${missing.join(", ")}`);
    });
    assertNoSecrets(errs, "capture-surface get_errors");
    const form = errs.data.groups.find((g) => g.title.includes("missing-form"));
    assert.ok(form.request.requestBodyPreview.includes("user=fixture"), "XHR body preview keeps harmless fields");
    for (const g of errs.data.groups) assertNoSecrets(await t.mcp.call("get_error", { sessionId: sessD, errorId: g.id }), "capture-surface get_error");

    const crumbs = await waitFor(async () => {
      const res = await t.mcp.call("get_breadcrumbs", { sessionId: sessD, limit: 200 });
      const text = JSON.stringify(res.data);
      return text.includes('"submit"') && text.includes("fixture-login") && text.includes('"route"') ? res : null;
    }, "submit and route breadcrumbs");
    assertNoSecrets(crumbs, "breadcrumbs");
    const finds = await waitFor(async () => {
      const res = await t.mcp.call("get_security_findings", { sessionId: sessD });
      return (res.data.findings || []).some((f) => f.where.location === "storage") ? res : null;
    }, "masked storage finding");
    assertNoSecrets(finds, "capture-surface findings");
  });

  // ---------- MV3 worker termination ----------
  await step("a terminated service worker wakes on the next page event, re-pairs from storage and keeps capturing", async () => {
    const cdp = await ctx.newCDPSession(options);
    await cdp.send("ServiceWorker.enable");
    const marker = "fixture error after worker stop";
    await cdp.send("ServiceWorker.stopAllWorkers");
    await waitFor(async () => (await t.mcp.call("status")).data.bridge.extensionConnected === false, "extension disconnected after worker stop", 5000, 20);
    await pageD.evaluate((m) => console.error(m), marker);
    const res = await waitFor(async () => {
      const r = await t.mcp.call("get_errors", { sessionId: sessD, limit: 50 });
      return (r.data.groups || []).some((g) => g.title.includes(marker)) ? r : null;
    }, "event captured after worker restart", 20000);
    assertNoSecrets(res, "get_errors after worker restart");
    assert.equal(res.data.groups.find((g) => g.title.includes(marker)).count, 1);
    assert.ok(res.data.groups.some((g) => g.title.includes("fixture console object")), "errors from the same page load are still current");
    const session = await options.evaluate(async () => JSON.stringify(await chrome.storage.session.get(null)));
    assert.match(session, /"nav:/);
    assertNoSecrets(session, "session storage");
    assert.equal(session.includes("http"), false, "session storage holds no URLs or captured data");
    assert.equal((await t.mcp.call("status")).data.bridge.extensionConnected, true);
  });
}
