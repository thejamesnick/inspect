// Options page: pairing, allowlist editing and settings.

import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DEFAULTS, MASK, step, waitFor } from "./support.mjs";

/** Unpaired → rejected token → paired, then allowlist and settings. */
export async function optionsSteps(t) {
  const { allowPanelOf, connCopy, home, options, proxy, token } = t;

  // ---------- options: unpaired → rejected → paired ----------
  await step("options shows unpaired state and stored-token masking after a rejected wrong token", async () => {
    await options.getByRole("heading", { name: "Pairing" }).waitFor();
    await waitFor(async () => (await connCopy(options)).includes("Not paired yet"), "unpaired copy");
    assert.equal(await options.locator("#bridge-port").inputValue(), "43190");
    const body = await options.evaluate(async () => {
      await document.fonts.ready;
      return { size: getComputedStyle(document.body).fontSize, fonts: [...document.fonts].map((f) => `${f.family.replace(/"/g, "")} ${f.status}`) };
    });
    assert.deepEqual(body, { size: "14px", fonts: ["Inter loaded", "JetBrains Mono loaded"] }, "bundled fonts are used, not Chrome's extension-page default");
    // Pair over the recording proxy so every extension→daemon frame can be scanned later.
    await options.locator("#bridge-port").fill(String(proxy.port));
    await options.getByRole("button", { name: "Save port" }).click();
    await waitFor(async () => (await options.locator("#bridge-port").inputValue()) === String(proxy.port), "port saved");
    await waitFor(async () => (await options.locator("[data-testid=bridge-address]").innerText()).includes(String(proxy.port)), "connection detail port");

    const wrongToken = "b".repeat(48);
    await options.locator("#bridge-token").fill(wrongToken);
    await options.getByRole("button", { name: "Pair" }).click();
    await waitFor(async () => (await connCopy(options)).includes("Token rejected"), "rejected copy", 12000);
    const text = await options.locator("body").innerText();
    assert.equal(text.includes(wrongToken), false, "stored wrong token must never be rendered");
    assert.ok(text.includes(`${MASK.repeat(20)}`), "token is shown as a fixed mask");
    assert.equal(await allowPanelOf(options).getByText("Allowlist unavailable").count(), 1);
    assert.equal(existsSync(join(home, "allowlist.json")), false, "no allowlist file is created just by pairing");
    const status = await t.mcp.call("status");
    assert.equal(status.data.bridge.extensionConnected, false, "wrong token must not count as a connected extension");
  });

  await step("options pairs with the real token, hides it, and shows loopback allowlist defaults", async () => {
    await options.getByRole("button", { name: "Replace" }).click();
    await options.locator("#bridge-token").waitFor();
    await options.locator("#bridge-token").fill(token);
    await options.getByRole("button", { name: "Save token" }).click();
    await waitFor(async () => (await connCopy(options)).includes("Inspect is running"), "connected copy", 12000);
    await waitFor(async () => (await options.locator("[data-testid=bridge-address]").innerText()).includes("v0.1.0"), "server version shown");
    const body = await options.locator("body").innerText();
    assert.equal(body.includes(token), false, "stored token must never be rendered");
    assert.equal(await options.locator("#bridge-token").count(), 0, "pairing form closes once connected");
    await waitFor(async () => (await allowPanelOf(options).getByText("Built in").count()) === 3, "built-in allowlist rows");
    assert.equal(await allowPanelOf(options).getByText("Allowlist unavailable").count(), 0);
    const status = await waitFor(async () => {
      const res = await t.mcp.call("status");
      return res.data.bridge && res.data.bridge.extensionConnected === true ? res : null;
    }, "extension connected in MCP status");
    assert.equal(status.data.bridge.pairingRequired, false);
    assert.deepEqual(status.data.allowlist, DEFAULTS);
  });

  // ---------- options: allowlist over authenticated bridge (D-024) ----------
  await step("options validates allowlist input, persists user entries only (0600), and removes them", async () => {
    const panel = allowPanelOf(options);
    const input = panel.locator("#allow-origin");
    await input.fill("https://user:pw-should-not-echo@staging.example.test");
    await panel.getByRole("button", { name: "Add site" }).click();
    await waitFor(async () => (await panel.locator("[data-testid=field-error]").count()) > 0, "allowlist validation error");
    const errText = await panel.locator("[data-testid=field-error]").innerText();
    assert.ok(errText.length > 0);
    assert.equal(errText.includes("pw-should-not-echo"), false, "validation error must not echo the submitted value");
    assert.equal(existsSync(join(home, "allowlist.json")), false, "invalid entry must not write the allowlist");

    await input.fill("https://staging.example.test");
    await panel.getByRole("button", { name: "Add site" }).click();
    await waitFor(async () => (await panel.locator("code").allInnerTexts()).includes("https://staging.example.test"), "valid allowlist entry visible");
    const file = join(home, "allowlist.json");
    await waitFor(() => existsSync(file), "allowlist.json written");
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { origins: ["https://staging.example.test"] });
    assert.equal(statSync(file).mode & 0o777, 0o600, "allowlist.json must be user-only (0600)");
    const status = await t.mcp.call("status");
    assert.deepEqual(status.data.allowlist, [...DEFAULTS, "https://staging.example.test"]);
    assert.equal(await panel.getByText("Built in").count(), 3, "built-in defaults stay fixed alongside user entries");

    const row = panel.getByRole("listitem").filter({ hasText: "https://staging.example.test" });
    await row.getByRole("button", { name: "Remove" }).click();
    await waitFor(async () => !(await panel.locator("code").allInnerTexts()).includes("https://staging.example.test"), "allowlist entry removed");
    await waitFor(() => JSON.parse(readFileSync(file, "utf8")).origins.length === 0, "user allowlist cleared on disk");
    assert.deepEqual((await t.mcp.call("status")).data.allowlist, DEFAULTS);
  });

  await step("options exposure-check settings persist across a page reload", async () => {
    await options.getByRole("heading", { name: "Pairing" }).waitFor();
    const includeInfo = options.locator("#include-info");
    await waitFor(async () => (await includeInfo.isChecked()) === false, "includeInfo default off");
    await includeInfo.press("Space");
    await waitFor(async () => (await includeInfo.isChecked()) === true, "includeInfo on");
    await options.reload();
    await options.getByRole("heading", { name: "Pairing" }).waitFor();
    await waitFor(async () => (await options.locator("#include-info").isChecked()) === true, "includeInfo persisted after reload");
    await options.locator("#include-info").press("Space");
    await waitFor(async () => (await options.locator("#include-info").isChecked()) === false, "includeInfo off again");
    // Controls exposed to assistive tech.
    const strict = options.locator("#strict-localhost");
    assert.equal(await strict.getAttribute("type"), "checkbox");
    assert.equal(await options.getByText("Check headers on localhost").count(), 1);
    assert.equal(await options.getByText("Scan scripts for secrets").count(), 1);
  });
}
