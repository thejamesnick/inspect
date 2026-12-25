import { execFile } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { freePort, sleep, tempInspectHome } from "./helpers.js";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
const distEntry = resolve(here, "../dist/index.js");
const fixturesDir = resolve(repoRoot, "fixtures/broken-app");

const RAW_FIXTURE_VALUES = ["sk_live_TESTONLYfixtureKey0001", "f3a9c2e1b7d84f60a1c2e3d4b5a69788", "inspect-fixture-not-a-real-key-0000"];

function isAlive(pid: number | undefined | null): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(pred: () => boolean, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await sleep(50);
  }
  return pred();
}

interface ProxyHandle {
  client: Client;
  transport: StdioClientTransport;
}

describe("stdio proxy + shared daemon + replay CLI (built dist)", () => {
  let home: string;
  let port: number;
  const handles: ProxyHandle[] = [];

  const env = () => ({ ...process.env, INSPECT_HOME: home, INSPECT_BRIDGE_PORT: String(port), INSPECT_DEBUG: "0" }) as Record<string, string>;

  async function cli(args: string[]): Promise<{ stdout: string; stderr: string }> {
    return execFileAsync(process.execPath, [distEntry, ...args], { cwd: repoRoot, env: env() });
  }

  async function startProxy(name: string): Promise<ProxyHandle> {
    const transport = new StdioClientTransport({ command: process.execPath, args: [distEntry], cwd: repoRoot, env: env(), stderr: "pipe" });
    const client = new Client({ name, version: "0.0.0" });
    await client.connect(transport);
    const handle = { client, transport };
    handles.push(handle);
    return handle;
  }

  async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
    return (await client.callTool({ name, arguments: args })) as {
      content: Array<{ type: string; text?: string }>;
      structuredContent?: Record<string, any>;
      isError?: boolean;
    };
  }

  async function closeHandle(h: ProxyHandle): Promise<void> {
    try {
      await h.client.close();
    } catch {
      // proxy may already have exited after daemon stop
    }
    try {
      h.transport.close();
    } catch {
      // ignore
    }
  }

  afterAll(async () => {
    try {
      await cli(["daemon", "stop"]);
    } catch {
      // ignore
    }
    for (const h of handles) await closeHandle(h);
  });

  it("starts over stdio via a detached daemon, writes bridge.json (0600) with the daemon pid, and serves status", async () => {
    home = tempInspectHome();
    port = await freePort();
    const h = await startProxy("inspect-stdio-test");
    const proxyPid = h.transport.pid;

    const res = await call(h.client, "status");
    expect(res.isError).toBeFalsy();
    const d = res.structuredContent!;
    expect(d.serverVersion).toBe("0.1.0");
    expect(d.bridge).toMatchObject({ state: "listening", port, extensionConnected: false, pairingRequired: true });
    expect(d.capabilities).toEqual({ probes: false, sourceMaps: false });

    const cfgFile = resolve(home, "bridge.json");
    const cfg = JSON.parse(readFileSync(cfgFile, "utf8")) as { port: number; token: string; pid: number; startedAt: string };
    expect(cfg.port).toBe(port);
    expect(cfg.token.length).toBeGreaterThanOrEqual(48);
    expect(statSync(cfgFile).mode & 0o777).toBe(0o600);
    // The stdio process is only a proxy: pid in bridge.json belongs to the detached daemon.
    expect(cfg.pid).toBeTypeOf("number");
    expect(cfg.pid).not.toBe(proxyPid);
    expect(isAlive(cfg.pid)).toBe(true);

    const tools = await h.client.listTools();
    expect(tools.tools.map((t) => t.name)).toContain("get_errors");
    expect(tools.tools).toHaveLength(8);

    const status = await cli(["daemon", "status"]);
    expect(status.stderr).toBe("");
    const parsed = JSON.parse(status.stdout.trim()) as Record<string, unknown>;
    expect(parsed).toEqual({ running: true, reachable: true, port, pid: cfg.pid });
    expect(status.stdout).not.toContain(cfg.token);
  });

  it("the replay CLI injects fixtures through the daemon bridge and tools see them", async () => {
    const { stdout, stderr } = await cli(["replay", resolve(fixturesDir, "events.jsonl")]);
    expect(stderr).toBe("");
    expect(stdout.trim()).toBe("replayed session fixture:1: 10 events, 4 breadcrumbs, 6 findings");
    for (const raw of RAW_FIXTURE_VALUES) expect(stdout).not.toContain(raw);

    const h = handles[0]!;
    const errors = await call(h.client, "get_errors");
    expect(errors.isError).toBeFalsy();
    expect(errors.structuredContent!.groups).toHaveLength(5);
    expect(errors.structuredContent!.groups[0].title).toContain("reading 'total'");
    expect(errors.structuredContent!.groups[0].count).toBe(3);
    expect(errors.content[0]!.text).toContain("## Errors — http://127.0.0.1:5188/");

    const findings = await call(h.client, "get_security_findings");
    expect(findings.structuredContent!.totalFindings).toBe(6);
    const findingsBlob = JSON.stringify(findings.structuredContent);
    for (const raw of RAW_FIXTURE_VALUES) expect(findingsBlob).not.toContain(raw);

    // Second replay (nav 2) produces the evidence-based delta.
    await cli(["replay", resolve(fixturesDir, "events-after-reload.jsonl")]);
    const after = await call(h.client, "get_errors");
    expect(after.structuredContent!.delta.resolved).toHaveLength(1);
    expect(after.structuredContent!.delta.resolved[0].title).toContain("reading 'total'");
    expect(after.structuredContent!.delta.remaining).toBe(4);
    expect(after.structuredContent!.groups).toHaveLength(4);

    const status = await call(h.client, "status");
    expect(status.structuredContent!.bridge.extensionConnected).toBe(false);
    expect(status.structuredContent!.bridge.pairingRequired).toBe(false);
  });

  it("a second stdio proxy shares the same daemon/store (one daemon across OpenCode directories), and daemon stop disconnects proxies", async () => {
    const h1 = handles[0]!;
    const h2 = await startProxy("inspect-stdio-test-2");
    const st2 = await call(h2.client, "status");
    const d2 = st2.structuredContent!;
    expect(d2.bridge).toMatchObject({ state: "listening", port, pairingRequired: false });
    expect(d2.store.sessions).toBe(1);
    expect(d2.store.groups).toBeGreaterThan(0);
    expect(d2.store.findings).toBe(6);

    const errors1 = await call(h1.client, "get_errors");
    const errors2 = await call(h2.client, "get_errors");
    expect(errors2.structuredContent!.groups).toHaveLength(errors1.structuredContent!.groups.length);
    expect(errors2.structuredContent!.delta.resolved).toHaveLength(1);

    const cfg = JSON.parse(readFileSync(resolve(home, "bridge.json"), "utf8")) as { pid: number };
    const pid1 = h1.transport.pid;
    const pid2 = h2.transport.pid;
    const stopped = await cli(["daemon", "stop"]);
    expect(stopped.stdout).toContain(`stopped (pid ${cfg.pid})`);
    expect(stopped.stdout).not.toContain(JSON.parse(readFileSync(resolve(home, "bridge.json"), "utf8")).token);

    // Proxies exit when the daemon goes away, so OpenCode sees a disconnect instead of hanging.
    const exited = await waitUntil(() => !isAlive(pid1) && !isAlive(pid2), 4000);
    expect(exited).toBe(true);
    expect(isAlive(cfg.pid)).toBe(false);

    const status = await cli(["daemon", "status"]);
    expect(JSON.parse(status.stdout.trim())).toMatchObject({ running: false, reachable: false });
    const again = await cli(["daemon", "stop"]);
    expect(again.stdout).toContain("nothing to stop");
  });

  it("a fresh proxy respawns a daemon after the previous one was stopped (empty memory-only store)", async () => {
    const h3 = await startProxy("inspect-stdio-test-3");
    const st = await call(h3.client, "status");
    expect(st.structuredContent!.bridge).toMatchObject({ state: "listening", port, pairingRequired: true });
    expect(st.structuredContent!.store).toMatchObject({ sessions: 0, errors: 0, groups: 0, findings: 0 });
    const empty = await call(h3.client, "get_errors");
    expect(empty.isError).toBe(true);
    expect(empty.content[0]!.text).toMatch(/^NO_SESSIONS:/);
    const cfg = JSON.parse(readFileSync(resolve(home, "bridge.json"), "utf8")) as { pid: number; token: string };
    expect(isAlive(cfg.pid)).toBe(true);
    expect(st.structuredContent!.bridge.port).toBe(port);
    expect(JSON.stringify(st.structuredContent)).not.toContain(cfg.token);
  });
});
