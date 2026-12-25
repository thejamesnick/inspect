// Final scan of everything that crossed the bridge or was logged or stored.

import assert from "node:assert/strict";
import { AWS_EXAMPLE, MASK, assertNoFixtureSecrets, assertNoSecrets, step } from "./support.mjs";

/** Runs last so it covers the traffic of every step. */
export async function leakScanStep(t) {
  const { logs, options, proxy } = t;

  // ---------- bridge frame + log inspection ----------
  await step("no raw fixture secret value appears in any bridge frame, daemon/fixture log, or MCP output", async () => {
    assert.ok(proxy.frames.length > 20, "frame recorder saw bridge traffic");
    const frameText = proxy.frames.join("\n");
    assert.equal(frameText.includes('"role":"extension"'), true, "extension hello frame was recorded");
    assert.equal(frameText.includes('"type":"events"'), true, "event batches were recorded");
    assertNoFixtureSecrets(frameText, "bridge frames");
    assert.ok(frameText.includes(`sk_live_${MASK.repeat(8)}0001`), "masked Stripe evidence crossed the bridge");
    assert.ok(frameText.includes(`f3a9${MASK.repeat(8)}9788`), "masked generic key evidence crossed the bridge");
    assert.equal(frameText.includes(AWS_EXAMPLE), false, "AWS example value is not sent");
    assertNoFixtureSecrets(logs.daemon.join(""), "daemon logs");
    assertNoSecrets(logs.daemon.join(""), "daemon logs");
    assertNoFixtureSecrets(logs.fixture.join(""), "fixture logs");
    const stored = await options.evaluate(async () => JSON.stringify(await chrome.storage.local.get(null)));
    assertNoFixtureSecrets(stored, "extension storage");
  });
}
