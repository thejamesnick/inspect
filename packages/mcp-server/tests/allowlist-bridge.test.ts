import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Bridge } from "../src/bridge.js";
import { loadAllowlist, saveUserAllowlist } from "../src/allowlist.js";
import { Store } from "../src/store.js";
import { TestBridgeClient } from "./bridge-client.js";
import { freePort, tempInspectHome } from "./helpers.js";

const DEFAULTS = ["http://localhost:*", "http://127.0.0.1:*", "http://[::1]:*"];

describe("allowlist over the authenticated bridge (D-024)", () => {
  let home: string;
  let port: number;
  let token: string;
  let bridge: Bridge;
  let previousHome: string | undefined;

  beforeAll(async () => {
    previousHome = process.env.INSPECT_HOME;
    home = tempInspectHome();
    process.env.INSPECT_HOME = home;
    port = await freePort();
    token = "a".repeat(48);
    bridge = new Bridge(new Store(), port, token);
    expect(await bridge.start()).toBe("listening");
  });

  afterAll(async () => {
    await bridge?.stop();
    if (previousHome === undefined) delete process.env.INSPECT_HOME;
    else process.env.INSPECT_HOME = previousHome;
  });

  it("lets an extension-role client read defaults without creating a user file", async () => {
    const ext = await TestBridgeClient.paired(port, token);
    ext.send({ type: "allowlist.get", requestId: 1 });
    const reply = await ext.next((m) => m.type === "allowlist" && m.requestId === 1);
    expect(reply).toMatchObject({ ok: true, entries: [], defaults: DEFAULTS, effective: DEFAULTS });
    expect(existsSync(join(home, "allowlist.json"))).toBe(false);
    await ext.close();
  });

  it("accepts validated user entries, writes the user list atomically (0600), and never stores built-in defaults as user entries", async () => {
    const ext = await TestBridgeClient.paired(port, token);
    ext.send({
      type: "allowlist.set",
      requestId: 2,
      entries: ["http://localhost:*", " https://staging.example.test ", "https://staging.example.test", "https://other.example.test:8443"],
    });
    const reply = await ext.next((m) => m.type === "allowlist" && m.requestId === 2);
    expect(reply).toMatchObject({
      ok: true,
      entries: ["https://staging.example.test", "https://other.example.test:8443"],
      defaults: DEFAULTS,
      effective: [...DEFAULTS, "https://staging.example.test", "https://other.example.test:8443"],
    });
    const file = join(home, "allowlist.json");
    expect(existsSync(file)).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ origins: ["https://staging.example.test", "https://other.example.test:8443"] });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(loadAllowlist().entries).toEqual([...DEFAULTS, "https://staging.example.test", "https://other.example.test:8443"]);

    // Removing a built-in default from the submitted list cannot remove it from the effective allowlist.
    ext.send({ type: "allowlist.set", requestId: 3, entries: ["https://staging.example.test"] });
    const reply2 = await ext.next((m) => m.type === "allowlist" && m.requestId === 3);
    expect(reply2).toMatchObject({ ok: true, entries: ["https://staging.example.test"], defaults: DEFAULTS, effective: [...DEFAULTS, "https://staging.example.test"] });
    await ext.close();
  });

  it("rejects invalid entries without echoing submitted values and leaves the file unchanged", async () => {
    const file = join(home, "allowlist.json");
    const before = readFileSync(file, "utf8");
    const ext = await TestBridgeClient.paired(port, token);
    const badEntries = [
      "https://user:super-secret-pw@staging.example.test",
      "https://staging.example.test/path?token=abc",
      "https://staging.example.test:*",
      "ftp://localhost:21",
      "javascript:alert(1)",
      "",
    ];
    let id = 10;
    for (const entry of badEntries) {
      ext.send({ type: "allowlist.set", requestId: ++id, entries: [entry] });
      const reply = await ext.next((m) => m.type === "allowlist" && m.requestId === id);
      expect(reply).toMatchObject({ ok: false });
      const serialized = JSON.stringify(reply);
      expect(serialized).toContain("invalid allowlist entry");
      expect(serialized).not.toContain("super-secret-pw");
      expect(serialized).not.toContain("staging.example.test");
      expect(serialized).not.toContain("javascript");
    }
    expect(readFileSync(file, "utf8")).toBe(before);
    await ext.close();
  });

  it("gives role:mcp connections no allowlist read or write path", async () => {
    const file = join(home, "allowlist.json");
    const before = readFileSync(file, "utf8");
    const mcp = await TestBridgeClient.open(port);
    mcp.send({ type: "hello", token, role: "mcp", extensionVersion: "0.1.0-test", browser: { name: "Test", version: "1" }, instanceId: "mcp-test" });
    const ready = await mcp.next((m) => m.type === "mcp-ready" || m.type === "error");
    expect(ready.type).toBe("mcp-ready");
    mcp.send({ type: "allowlist.get", requestId: 100 });
    mcp.send({ type: "allowlist.set", requestId: 101, entries: ["https://evil.example.test"] });
    await expect(mcp.next((m) => m.type === "allowlist", 250)).rejects.toThrow(/timed out/);
    expect(readFileSync(file, "utf8")).toBe(before);
    await mcp.close();
  });
});

describe("saveUserAllowlist validation", () => {
  it("rejects non-arrays, non-strings, oversized lists and long entries", () => {
    process.env.INSPECT_HOME = tempInspectHome();
    expect(saveUserAllowlist("not-an-array")).toMatchObject({ ok: false });
    expect(saveUserAllowlist([42])).toMatchObject({ ok: false });
    expect(saveUserAllowlist([`https://${"a".repeat(220)}.example.test`])).toMatchObject({ ok: false });
    expect(saveUserAllowlist(Array.from({ length: 101 }, (_, i) => `https://s${i}.example.test`))).toMatchObject({ ok: false });
    // An empty list is valid and clears user entries while keeping defaults.
    const cleared = saveUserAllowlist([]);
    expect(cleared.ok).toBe(true);
    if (cleared.ok) {
      expect(cleared.allowlist.userEntries).toEqual([]);
      expect(cleared.allowlist.entries).toEqual(DEFAULTS);
    }
  });
});
