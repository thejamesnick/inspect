// Shared setup for the MCP contract tests: in-memory MCP transport + real loopback bridge.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Bridge, loadOrCreateBridgeConfig } from "../src/bridge.js";
import { parseReplay } from "../src/replay.js";
import { Store } from "../src/store.js";
import { createInspectServer } from "../src/tools.js";
import { freePort, tempInspectHome } from "./helpers.js";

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

export function replayFixture(name: string) {
  const file = resolve(fixturesDir, name);
  return parseReplay(readFileSync(file, "utf8"), { baseDir: dirname(file) });
}

export interface ToolCallResult {
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export const dataOf = (res: ToolCallResult) => res.structuredContent as Record<string, any>;
export const textOf = (res: ToolCallResult) => res.content.map((c) => c.text ?? "").join("\n");

/** Starts a bridge + server + client on a temporary INSPECT_HOME. Every call() result is kept for the redaction invariant. */
export async function startContract(fixedNow: string) {
  const outputs: Array<{ label: string; result: unknown }> = [];
  const home = tempInspectHome();
  process.env.INSPECT_HOME = home;
  process.env.INSPECT_RESET_TOKEN = "1";
  const port = await freePort();
  const { token } = loadOrCreateBridgeConfig(port);
  delete process.env.INSPECT_RESET_TOKEN;
  const store = new Store(() => fixedNow);
  const bridge = new Bridge(store, port, token);
  expect(await bridge.start()).toBe("listening");
  const server = createInspectServer({ store, bridge, now: () => fixedNow });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "inspect-contract-test", version: "0.0.0" });
  await client.connect(clientTransport);

  async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolCallResult> {
    const res = (await client.callTool({ name, arguments: args })) as ToolCallResult;
    outputs.push({ label: `${name} ${JSON.stringify(args)}`, result: res });
    return res;
  }

  async function stop(): Promise<void> {
    try {
      await client.close();
    } catch {
      // ignore
    }
    await bridge.stop();
    delete process.env.INSPECT_HOME;
  }

  return { home, port, token, store, bridge, client, outputs, call, stop };
}

export type Contract = Awaited<ReturnType<typeof startContract>>;

/** Redaction invariant: no raw fixture secret appears in any collected tool output. */
export function expectNoRawSecrets(outputs: Contract["outputs"]): void {
  for (const { label, result } of outputs) assertNoRawSecrets(result, label);
  const all = JSON.stringify(outputs);
  for (const raw of FORBIDDEN) expect(all).not.toContain(raw);
}
