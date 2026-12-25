// Live agent loop: a real MCP client (Claude Code) diagnoses and fixes a planted bug using only
// what the real extension captured. Manual proof, not part of `pnpm test`: it needs an installed,
// signed-in `claude` CLI and spends model usage.
//
// Run after `pnpm build`:  node packages/extension/tests/agent-loop.mjs
// Everything the agent can edit is a disposable copy of the synthetic fixture. Uses a temporary
// INSPECT_HOME, browser profile and ports; never touches ~/.inspect. The agent reaches Inspect
// through the normal stdio proxy, and may only use Inspect tools plus Read/Glob/Grep/Edit.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { chromium } from "playwright-core";
import { findChrome, freePort, spawnDaemon, startFixture, stopProc } from "./e2e/processes.mjs";
import { DAEMON_ENTRY, EXT_DIST, FIXTURE_ENTRY, assertNoSecrets, hideToken, sanitize, sleep, step, waitFor } from "./e2e/support.mjs";

const MODEL = process.env.INSPECT_AGENT_MODEL || "sonnet";
const dirs = [];
const temp = (name) => {
  const dir = mkdtempSync(join(tmpdir(), name));
  dirs.push(dir);
  return dir;
};
let ctx, daemon, fixture;

/** One fresh, non-interactive agent run. Returns its tool calls, tool output and final answer. */
function runAgent({ cwd, mcpConfig, prompt, tools }) {
  return new Promise((resolve, reject) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^CLAUDE(CODE|_CODE_(SESSION|ENTRYPOINT|CHILD))/.test(k)));
    const args = ["-p", "--model", MODEL, "--mcp-config", mcpConfig, "--strict-mcp-config", "--setting-sources", "project", "--no-session-persistence"];
    args.push("--max-budget-usd", "1", "--output-format", "stream-json", "--verbose", "--allowedTools", tools.join(","), "--disallowedTools", "Bash,Write,WebFetch,WebSearch,Agent");
    const proc = spawn("claude", args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    proc.stdout.on("data", (d) => (out += d));
    proc.stderr.on("data", (d) => (err += d));
    const timer = setTimeout(() => proc.kill("SIGTERM"), 240_000);
    proc.once("error", reject);
    proc.once("close", (code) => {
      clearTimeout(timer);
      const messages = out.split("\n").filter(Boolean).map((line) => JSON.parse(line));
      const result = messages.find((m) => m.type === "result");
      if (code !== 0 || !result || result.is_error) return reject(new Error(`agent exited ${code}: ${sanitize(result?.result ?? err).slice(0, 400)}`));
      const calls = messages.filter((m) => m.type === "assistant").flatMap((m) => m.message.content.filter((c) => c.type === "tool_use").map((c) => c.name));
      const toolOutput = JSON.stringify(messages.filter((m) => m.type === "user").map((m) => m.message.content));
      resolve({ calls, toolOutput, answer: result.result });
    });
    proc.stdin.end(prompt);
  });
}

try {
  const home = temp("inspect-agent-home-");
  const app = temp("inspect-agent-app-");
  // Only what a developer would have in the app folder: no fixture notes, recordings or replay files.
  cpSync(FIXTURE_ENTRY, join(app, "server.mjs"));
  cpSync(join(dirname(FIXTURE_ENTRY), "public"), join(app, "public"), { recursive: true });
  const cart = join(app, "public/cart.js");
  const original = readFileSync(cart, "utf8");
  const [appPort, bridgePort] = [await freePort(), await freePort()];
  const origin = `http://127.0.0.1:${appPort}`;
  fixture = startFixture(appPort, [], join(app, "server.mjs"));
  daemon = spawnDaemon(home, bridgePort, []);
  await waitFor(() => existsSync(join(home, "bridge.json")), "daemon");
  const { token } = JSON.parse(readFileSync(join(home, "bridge.json"), "utf8"));
  hideToken(token);
  const mcpConfig = join(home, "mcp.json");
  writeFileSync(
    mcpConfig,
    JSON.stringify({ mcpServers: { inspect: { command: process.execPath, args: [DAEMON_ENTRY], env: { INSPECT_HOME: home, INSPECT_BRIDGE_PORT: String(bridgePort) } } } }),
  );

  ctx = await chromium.launchPersistentContext(temp("inspect-agent-profile-"), {
    executablePath: findChrome(),
    headless: true,
    ignoreDefaultArgs: ["--disable-extensions"],
    args: ["--enable-unsafe-extension-debugging", "--no-first-run"],
  });
  const cdp = await ctx.browser().newBrowserCDPSession();
  const { id } = await cdp.send("Extensions.loadUnpacked", { path: EXT_DIST });
  const ui = await ctx.newPage();
  await ui.goto(`chrome-extension://${id}/options.html`);
  const send = (msg) => ui.evaluate((m) => chrome.runtime.sendMessage(m), msg);
  await send({ type: "inspect:set-port", port: bridgePort });
  await send({ type: "inspect:set-token", token });
  await waitFor(async () => (await send({ type: "inspect:get-options" })).connection.state === "connected", "extension paired");
  await send({ type: "inspect:set-capture", origin, enabled: true });

  const page = await ctx.newPage();
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  const reproduce = async () => {
    pageErrors.length = 0;
    await page.goto(`${origin}/`);
    await sleep(800);
    await page.locator("#apply-coupon").click();
    await sleep(1500);
    return pageErrors.some((m) => m.includes("reading 'total'"));
  };
  const INSPECT_READ = ["status", "list_sessions", "get_errors", "get_error", "get_breadcrumbs"].map((n) => `mcp__inspect__${n}`);

  await step("the page crashes before the agent starts", async () => assert.equal(await reproduce(), true));

  await step("the agent finds and fixes the crash from live Inspect data", async () => {
    const run = await runAgent({
      cwd: app,
      mcpConfig,
      tools: [...INSPECT_READ, "Read", "Glob", "Grep", "Edit"],
      prompt:
        "I was testing this shop page in my browser with Inspect capturing, and something broke. Use the Inspect tools to see what happened, then fix the crash in the browser code. Leave the server alone. Finish with a two-sentence summary of cause and fix.",
    });
    process.stdout.write(`     tools: ${run.calls.join(", ")}\n     agent: ${sanitize(run.answer).replace(/\s+/g, " ")}\n`);
    assert.ok(run.calls.includes("mcp__inspect__get_errors"), "agent read the errors from Inspect");
    assert.ok(run.calls.findIndex((c) => c.startsWith("mcp__inspect__get_error")) < run.calls.indexOf("Edit"), "agent read Inspect before editing");
    assert.notEqual(readFileSync(cart, "utf8"), original, "agent changed cart.js");
    assertNoSecrets(run.answer, "agent answer");
  });

  await step("the browser confirms the same click no longer crashes", async () => assert.equal(await reproduce(), false));

  await step("a second agent confirms the fix from Inspect alone", async () => {
    const run = await runAgent({
      cwd: home,
      mcpConfig,
      tools: INSPECT_READ,
      prompt:
        "A crash reading 'total' in cart.js was just patched, then I reloaded and repeated the same click. Use only the Inspect tools. Does Inspect still report that crash on the latest page load, and what else is still failing? Start your answer with exactly FIXED or NOT FIXED.",
    });
    process.stdout.write(`     tools: ${run.calls.join(", ")}\n     agent: ${sanitize(run.answer).replace(/\s+/g, " ")}\n`);
    assert.match(run.answer.trim().replace(/^\*+/, ""), /^FIXED/);
    assertNoSecrets(run.toolOutput, "Inspect output read by the agent");
    assertNoSecrets(run.answer, "agent answer");
  });
  process.stdout.write("\nAGENT LOOP PASS\n");
} catch (err) {
  process.stdout.write(`\nAGENT LOOP FAIL: ${sanitize(err?.message ?? err)}\n`);
  process.exitCode = 1;
} finally {
  await ctx?.close().catch(() => {});
  await stopProc(daemon);
  await stopProc(fixture);
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
}
