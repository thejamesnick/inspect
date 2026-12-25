// Shared constants, fake values, step runner and redaction assertions for the browser E2E.
// Nothing here may print raw fixture values, bridge tokens or captured frames.

import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../../../..");
export const EXT_DIST = join(REPO, "packages/extension/dist");
export const DAEMON_ENTRY = join(REPO, "packages/mcp-server/dist/index.js");
export const FIXTURE_ENTRY = join(REPO, "fixtures/broken-app/server.mjs");
export const DEFAULTS = ["http://localhost:*", "http://127.0.0.1:*", "http://[::1]:*"];
export const MASK = "\u2022";

// Deliberately fake values from fixtures/broken-app/FAKE_VALUES.md. They must never be
// transmitted over the bridge or appear in reports/MCP output.
export const RAW_FIXTURE_VALUES = [
  "sk_live_TESTONLYfixtureKey0001",
  "pk_live_TESTONLYpublishable000",
  "f3a9c2e1b7d84f60a1c2e3d4b5a69788",
  "inspect-fixture-not-a-real-key-0000",
  "fixture-token-not-real",
  "$2b$12$fixturefixturefixturefixturefixturefixturefixturefixturefixtu",
];
// Fake values typed/sent by the capture-surface step below. Short, low-entropy words on purpose:
// they only disappear if key-based redaction works, not because a generic token mask caught them.
export const CANARIES = {
  query: "canaryqueryvalue",
  header: "canaryheadervalue",
  form: "canaryformvalue",
  json: "canaryjsonvalue",
  brokenJson: "canarybrokenvalue",
  consoleObject: "canaryobjectvalue",
  consoleUrl: "canarytextvalue",
  fragment: "canaryfragmentvalue",
  input: "canaryinputvalue",
  csp: "canarycspvalue",
  storage: "sk_live_TESTONLYstorageKey0002",
};
RAW_FIXTURE_VALUES.push(...Object.values(CANARIES));
export const AWS_EXAMPLE = "AKIAIOSFODNN7EXAMPLE";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const steps = [];
let secretToHide = "";
/** Register the live bridge token so it is masked in output and rejected by assertNoSecrets. */
export function hideToken(token) {
  secretToHide = token;
}

export function sanitize(text) {
  let out = String(text ?? "");
  for (const raw of RAW_FIXTURE_VALUES) out = out.split(raw).join("[REDACTED-FIXTURE-VALUE]");
  if (secretToHide) out = out.split(secretToHide).join("[REDACTED-TOKEN]");
  return out;
}

export async function waitFor(fn, label, timeout = 10000, interval = 100) {
  const started = Date.now();
  let lastErr;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastErr = err;
    }
    if (Date.now() - started > timeout) {
      throw new Error(`timed out waiting for ${label}${lastErr ? ` (${sanitize(lastErr.message || lastErr)})` : ""}`);
    }
    await sleep(interval);
  }
}

export function assertNoFixtureSecrets(value, label) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const raw of RAW_FIXTURE_VALUES) {
    const canary = Object.keys(CANARIES).find((k) => CANARIES[k] === raw);
    assert.equal(text.includes(raw), false, `${label} must not contain a raw fixture secret value${canary ? ` (canary: ${canary})` : ""}`);
  }
}

export function assertNoSecrets(value, label) {
  assertNoFixtureSecrets(value, label);
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (secretToHide) assert.equal(text.includes(secretToHide), false, `${label} must not contain the bridge token`);
}

export async function step(name, fn) {
  const started = Date.now();
  try {
    const value = await fn();
    steps.push({ name, ok: true, ms: Date.now() - started });
    process.stdout.write(`ok   ${name} (${Date.now() - started}ms)\n`);
    return value;
  } catch (err) {
    steps.push({ name, ok: false, ms: Date.now() - started });
    const message = sanitize(err && err.message ? err.message : String(err));
    process.stdout.write(`FAIL ${name} (${Date.now() - started}ms): ${message}\n`);
    throw new Error(`${name}: ${message}`);
  }
}
