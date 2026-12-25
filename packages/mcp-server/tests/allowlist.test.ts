import { describe, expect, it } from "vitest";
import { isOriginAllowed, loadAllowlist, normalizeOrigin, parseAllowlistEntry } from "../src/allowlist.js";
import { tempInspectHome } from "./helpers.js";

describe("allowlist", () => {
  it("defaults to loopback wildcard ports only and matches scheme/host/port", () => {
    process.env.INSPECT_HOME = tempInspectHome();
    const list = loadAllowlist();
    expect(list.entries).toEqual(["http://localhost:*", "http://127.0.0.1:*", "http://[::1]:*"]);
    expect(isOriginAllowed("http://localhost:5188", list)).toBe(true);
    expect(isOriginAllowed("http://localhost:80", list)).toBe(true);
    expect(isOriginAllowed("http://127.0.0.1:3000", list)).toBe(true);
    expect(isOriginAllowed("http://[::1]:5188", list)).toBe(true);
    expect(isOriginAllowed("https://localhost:5188", list)).toBe(false);
    expect(isOriginAllowed("http://localhost.evil.test:5188", list)).toBe(false);
    expect(isOriginAllowed("http://192.168.1.5:5188", list)).toBe(false);
    expect(isOriginAllowed("https://example.com", list)).toBe(false);
    expect(normalizeOrigin("http://localhost:5188/")).toBe("http://localhost:5188");
    expect(normalizeOrigin("javascript:alert(1)")).toBeNull();
    expect(normalizeOrigin("http://user:pw@localhost:5188")).toBeNull();
  });
  it("rejects wildcard ports on non-loopback entries and accepts exact user entries", () => {
    expect(parseAllowlistEntry("https://staging.example.test:*")).toBeNull();
    expect(parseAllowlistEntry("https://staging.example.test")).toEqual({ scheme: "https", hostname: "staging.example.test", port: "443" });
    expect(parseAllowlistEntry("http://localhost:3000/path")).toBeNull();
    expect(parseAllowlistEntry("ftp://localhost:21")).toBeNull();
    expect(isOriginAllowed("https://staging.example.test", ["https://staging.example.test"])).toBe(true);
    expect(isOriginAllowed("https://staging.example.test:444", ["https://staging.example.test"])).toBe(false);
    expect(isOriginAllowed("http://staging.example.test", ["https://staging.example.test"])).toBe(false);
  });
});
