// Toolbar icon opens the popup; the sidebar opens only from the popup's button, for that one tab (D-029).

import assert from "node:assert/strict";
import { sleep, step, waitFor } from "./support.mjs";

/** Triggers the extension's toolbar action on a page's tab, like a click on the icon. */
async function clickToolbarIcon(t, page) {
  const cdp = await t.ctx.newCDPSession(page);
  const { targetInfo } = await cdp.send("Target.getTargetInfo");
  const { targetInfos } = await t.browserCdp.send("Target.getTargets", { filter: [{ type: "tab" }] });
  const tab = targetInfos.find((x) => x.url === targetInfo.url);
  await t.browserCdp.send("Extensions.triggerAction", { id: new URL(t.extBase).host, targetId: tab.targetId });
}

/** Open popups or side panels: tab, whether on screen, and text. Ordinary tabs showing the same pages are left out. */
const views = (t, type) =>
  t.options.evaluate(async (contextType) => {
    const urls = new Set((await chrome.runtime.getContexts({ contextTypes: [contextType] })).map((c) => c.documentUrl));
    const tabs = new Set(chrome.extension.getViews({ type: "tab" }));
    return chrome.extension
      .getViews()
      .filter((v) => !tabs.has(v) && urls.has(v.location.href))
      .map((v) => ({ tabId: Number(new URL(v.location.href).searchParams.get("tabId")), visible: v.document.visibilityState === "visible", text: v.document.body.innerText, height: v.innerHeight, width: v.innerWidth }));
  }, type);
const popups = (t) => views(t, "POPUP");
const sidebars = (t) => views(t, "SIDE_PANEL");

/** Presses "Open as sidebar" in the popup as a real user gesture (side panels may only open during one). */
async function pressOpenAsSidebar(t) {
  const { targetInfos } = await t.browserCdp.send("Target.getTargets", { filter: [{}] });
  const target = targetInfos.find((x) => x.url.startsWith(`${t.extBase}/popup.html`));
  assert.ok(target, "popup target found");
  const { sessionId } = await t.browserCdp.send("Target.attachToTarget", { targetId: target.targetId, flatten: false });
  const expression = `document.querySelector('button[aria-label="Open as sidebar"]').click()`;
  await t.browserCdp.send("Target.sendMessageToTarget", { sessionId, message: JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, userGesture: true } }) });
}

/** Presses "Close sidebar" in the sidebar that is on screen. */
const pressCloseSidebar = (t) =>
  t.options.evaluate(() => {
    const tabs = new Set(chrome.extension.getViews({ type: "tab" }));
    const shown = chrome.extension.getViews().filter((v) => !tabs.has(v) && v.document.visibilityState === "visible" && v.document.body.dataset.view === "sidebar");
    shown[0].document.querySelector('button[aria-label="Close sidebar"]').click();
  });

export async function sidePanelStep(t) {
  const { ctx, findTabId, mainOrigin, secondOrigin, pageA } = t;

  await step("the toolbar icon opens the popup; the sidebar opens only from its button, on that tab only", async () => {
    const tabA = await findTabId(`${mainOrigin}/`);
    const [hostA, hostB] = [new URL(mainOrigin).host, new URL(secondOrigin).host];
    await pageA.bringToFront();
    await clickToolbarIcon(t, pageA);
    const popup = await waitFor(async () => (await popups(t)).find((p) => p.text.includes(hostA)), "popup open on tab A");
    assert.ok(popup.width === 380 && popup.height <= 600, `popup fits Chrome's limit (${popup.width}x${popup.height})`);
    await sleep(400);
    assert.equal((await sidebars(t)).length, 0, "no sidebar unless asked for");

    await pressOpenAsSidebar(t);
    const shown = await waitFor(async () => (await sidebars(t)).find((p) => p.visible && p.text.includes(hostA)), "sidebar open on tab A");
    assert.equal(shown.tabId, tabA);
    await waitFor(async () => (await popups(t)).length === 0, "popup closes once the sidebar is open");

    const pageB = await ctx.newPage();
    await pageB.goto(`${secondOrigin}/api/items`);
    await pageB.bringToFront();
    await waitFor(async () => (await sidebars(t)).every((p) => !p.visible), "sidebar hidden on another tab");
    await clickToolbarIcon(t, pageB);
    await waitFor(async () => (await popups(t)).some((p) => p.text.includes(hostB) && !p.text.includes(hostA)), "popup on tab B shows tab B's site");
    await pressOpenAsSidebar(t);
    await waitFor(async () => (await sidebars(t)).some((p) => p.visible && p.text.includes(hostB) && !p.text.includes(hostA)), "sidebar on tab B shows tab B's site");

    await pressCloseSidebar(t);
    await waitFor(async () => (await sidebars(t)).every((p) => !p.visible), "Close sidebar closes it");
    await clickToolbarIcon(t, pageB);
    await waitFor(async () => (await popups(t)).some((p) => p.text.includes(hostB)), "the icon still opens the popup afterwards");
    await pressOpenAsSidebar(t);
    await waitFor(async () => (await sidebars(t)).some((p) => p.visible && p.text.includes(hostB)), "the sidebar can be opened again");
    await pageB.close();
  });
}
