// Live browser E2E: synthetic localhost fixture → unpacked MV3 extension → authenticated
// bridge (proxied for frame inspection) → daemon store → MCP JSON-RPC tools.
//
// Run from the repo root:  pnpm -C packages/extension test:e2e
// Default browser: newest Chrome for Testing/Chromium in the Playwright cache. Set
// INSPECT_E2E_BROWSER=chrome|edge for the installed branded browser, or INSPECT_E2E_CHROME=<path>.
// The unpacked extension is loaded over CDP (Extensions.loadUnpacked) because branded Chrome
// ignores --load-extension. To run several browsers at once, build first, then run
// `node packages/extension/tests/e2e.mjs` per browser (test:e2e rebuilds dist each time).
// Uses temporary INSPECT_HOME/browser profile and free ports; never touches ~/.inspect.
// This file must never print raw fixture values, bridge tokens or captured frames.
// Steps live in ./e2e/ and run in order; they share the mutable context `t`.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { captureSteps } from "./e2e/capture-steps.mjs";
import { fixtureCopySteps } from "./e2e/fixture-copy-steps.mjs";
import { leakScanStep } from "./e2e/leak-scan-step.mjs";
import { openMcp } from "./e2e/mcp-client.mjs";
import { optionsSteps } from "./e2e/options-steps.mjs";
import { findChrome, freePort, spawnDaemon, startFixture, startWsProxy, stopProc } from "./e2e/processes.mjs";
import { daemonRestartStep, sessionSteps } from "./e2e/session-steps.mjs";
import { sidePanelStep } from "./e2e/side-panel-step.mjs";
import { DAEMON_ENTRY, EXT_DIST, FIXTURE_ENTRY, hideToken, sanitize, steps, waitFor } from "./e2e/support.mjs";

const logs = { fixture: [], daemon: [] };
/** Shared by all steps; processes and temp folders are kept here so `finally` can always clean them up. */
const t = { logs };

try {
  // ---------- prerequisites ----------
  for (const [label, path] of [
    ["extension bundle", EXT_DIST],
    ["mcp-server bundle", DAEMON_ENTRY],
    ["fixture server", FIXTURE_ENTRY],
  ]) {
    assert.equal(existsSync(path), true, `${label} missing at ${path}; run pnpm build first`);
  }
  const chromePath = findChrome();
  const fixturePort = await freePort();
  const fixturePort2 = await freePort();
  const daemonPort = await freePort();
  const home = t.home = mkdtempSync(join(tmpdir(), "inspect-e2e-home-"));
  t.userDataDir = mkdtempSync(join(tmpdir(), "inspect-e2e-profile-"));
  const mainOrigin = `http://127.0.0.1:${fixturePort}`;
  const secondOrigin = `http://127.0.0.1:${fixturePort2}`;

  t.fixture1 = startFixture(fixturePort, logs.fixture);
  t.fixture2 = startFixture(fixturePort2, logs.fixture);
  for (const origin of [mainOrigin, secondOrigin]) {
    await waitFor(async () => {
      try {
        const res = await fetch(`${origin}/api/items`);
        return res.ok;
      } catch {
        return false;
      }
    }, `fixture server ${origin}`);
  }
  t.daemon = spawnDaemon(home, daemonPort, logs.daemon);
  await waitFor(() => existsSync(join(home, "bridge.json")), "bridge.json written");
  const rawToken = () => JSON.parse(readFileSync(join(home, "bridge.json"), "utf8")).token;
  const token = rawToken();
  hideToken(token);
  assert.match(token, /^[A-Za-z0-9_-]{24,}$/);
  t.proxy = await startWsProxy(daemonPort);
  t.mcp = await openMcp(daemonPort, token);

  const ctx = t.ctx = await chromium.launchPersistentContext(t.userDataDir, {
    executablePath: chromePath,
    headless: true,
    ignoreDefaultArgs: ["--disable-extensions"],
    args: [
      "--enable-unsafe-extension-debugging",
      "--no-first-run",
      "--disable-default-apps",
      // Lets the negative test reach the local fixture through a non-allowlisted hostname.
      "--host-resolver-rules=MAP fixture.test 127.0.0.1",
    ],
  });
  const browserCdp = await ctx.browser().newBrowserCDPSession();
  await browserCdp.send("Extensions.loadUnpacked", { path: EXT_DIST });
  const { product } = await browserCdp.send("Browser.getVersion");
  process.stdout.write(`browser: ${chromePath.split("/").pop()} (${product})\n`);
  let workers = ctx.serviceWorkers();
  if (!workers.length) workers = [await ctx.waitForEvent("serviceworker", { timeout: 15000 })];
  const sw = workers[0];
  const extId = new URL(sw.url()).host;
  const extBase = `chrome-extension://${extId}`;
  const options = await ctx.newPage();
  await options.goto(`${extBase}/options.html`);

  const connCopy = (page) => page.locator("[data-testid=connection]").innerText();
  const allowPanelOf = (page) => page.getByRole("region", { name: "Allowlist" });

  async function findTabId(prefix) {
    return waitFor(
      async () =>
        options.evaluate(async (p) => {
          const tabs = await chrome.tabs.query({});
          const found = tabs.find((t) => typeof t.url === "string" && t.url.startsWith(p));
          return found?.id ?? null;
        }, prefix),
      `tab id for ${prefix}`,
    );
  }

  async function openPanel(tabId) {
    const p = await ctx.newPage();
    await p.goto(`${extBase}/panel.html?tabId=${tabId}`);
    await p.getByRole("switch", { name: "Capture on this site" }).waitFor();
    return p;
  }

  const sessionForOrigin = (res, origin) => (res.data.sessions || []).find((s) => typeof s.url === "string" && s.url.startsWith(origin));

  Object.assign(t, { allowPanelOf, browserCdp, connCopy, daemonPort, extBase, findTabId, fixturePort, mainOrigin, openPanel, options, rawToken, secondOrigin, sessionForOrigin, token });

  await optionsSteps(t);
  await captureSteps(t);
  await sessionSteps(t);
  await daemonRestartStep(t);
  await sidePanelStep(t);
  await fixtureCopySteps(t);
  await leakScanStep(t);

  process.stdout.write(`\nE2E PASS — ${steps.filter((s) => s.ok).length} steps, ${t.proxy.frames.length} bridge frames scanned\n`);
} catch (err) {
  process.stdout.write(`\nE2E FAIL: ${sanitize(err && err.message ? err.message : String(err))}\n`);
  process.exitCode = 1;
} finally {
  try {
    t.mcp?.close();
  } catch {
    // ignore
  }
  try {
    await t.ctx?.close();
  } catch {
    // ignore
  }
  try {
    await t.proxy?.close();
  } catch {
    // ignore
  }
  await stopProc(t.daemon);
  await stopProc(t.fixture1);
  await stopProc(t.fixture2);
  await stopProc(t.fixture3);
  if (process.env.INSPECT_E2E_KEEP !== "1") {
    for (const dir of [t.home, t.userDataDir, t.fixtureCopy]) {
      if (!dir) continue;
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}
