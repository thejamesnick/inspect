import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { clipboardCommands } from "../src/token.js";
import { freePort, tempInspectHome } from "./helpers.js";

const entry = resolve(dirname(fileURLToPath(import.meta.url)), "../dist/index.js");

describe.skipIf(process.platform === "win32")("inspect-mcp token (built dist)", () => {
  let env: NodeJS.ProcessEnv = {};
  const run = (...args: string[]) => spawnSync(process.execPath, [entry, ...args], { env, encoding: "utf8", timeout: 15_000 });

  /** PATH holds only this folder, so the real clipboard is never touched. */
  async function setup(withClipboard: boolean): Promise<{ home: string; copied: string }> {
    const home = tempInspectHome();
    const bin = join(home, "bin");
    const copied = join(home, "copied.txt");
    mkdirSync(bin);
    if (withClipboard) {
      const tool = join(bin, clipboardCommands(process.platform)[0]![0]!);
      writeFileSync(tool, `#!/bin/sh\n/bin/cat > "${copied}"\n`);
      chmodSync(tool, 0o755);
    }
    env = { ...process.env, PATH: bin, INSPECT_HOME: home, INSPECT_BRIDGE_PORT: String(await freePort()) };
    return { home, copied };
  }

  afterEach(() => void run("daemon", "stop"));

  it("starts Inspect, copies the token and never prints it", async () => {
    const { home, copied } = await setup(true);
    const result = run("token");
    expect(result.status).toBe(0);
    const { token } = JSON.parse(readFileSync(join(home, "bridge.json"), "utf8")) as { token: string };
    expect(readFileSync(copied, "utf8")).toBe(token);
    expect(result.stdout).toContain("Token copied");
    expect(result.stdout + result.stderr).not.toContain(token);
  });

  it("points to the file, without the token, when there is no clipboard", async () => {
    const { home, copied } = await setup(false);
    const result = run("token");
    expect(result.status).toBe(1);
    expect(existsSync(copied)).toBe(false);
    expect(result.stderr).toContain("~/.inspect/bridge.json");
    const { token } = JSON.parse(readFileSync(join(home, "bridge.json"), "utf8")) as { token: string };
    expect(result.stdout + result.stderr).not.toContain(token);
  });
});
