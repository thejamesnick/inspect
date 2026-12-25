import { describe, expect, it } from "vitest";
import { decodeBase64Url, maskSecret, redactUrl, safeSerializeArg, sha256Hex, shannonEntropy } from "../src/index.js";

describe("sha256Hex", () => {
  it("matches known vectors", () => {
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("hello world")).toBe("b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9");
  });
});

describe("maskSecret", () => {
  it("keeps provider prefix and at most 40% visible", () => {
    const raw = "sk_live_TESTONLYfixtureKey0001";
    const masked = maskSecret(raw);
    expect(masked.startsWith("sk_live_")).toBe(true);
    expect(masked).not.toContain(raw);
    expect(masked).not.toContain("TESTONLY");
    expect(masked.length).toBeLessThanOrEqual(raw.length + 2);
    const visible = masked.replace(/•/g, "").length;
    expect(visible).toBeLessThanOrEqual(Math.max(1, Math.floor(raw.length * 0.4)));
  });
  it("does not expose suffix for short values", () => {
    const masked = maskSecret("abcdefghijkl"); // 12 chars (<16) → no suffix
    expect(masked.includes("ijkl")).toBe(false);
    expect(masked).toContain("•");
  });
});

describe("redactUrl", () => {
  it("masks credentials and sensitive query params", () => {
    const out = redactUrl("https://user:supersecret@example.test/cb?token=abc123&page=2&api_key=zzz");
    expect(out).not.toContain("supersecret");
    expect(out).not.toContain("abc123");
    expect(out).not.toContain("zzz");
    expect(out).toContain("page=2");
  });
});

describe("safeSerializeArg", () => {
  it("redacts sensitive keys and secret shapes", () => {
    const out = safeSerializeArg({ password: "hunter2", nested: { apiKey: "f3a9c2e1b7d84f60a1c2e3d4b5a69788" }, err: "sk_live_TESTONLYfixtureKey0001" });
    expect(out).not.toContain("hunter2");
    expect(out).not.toContain("f3a9c2e1b7d84f60a1c2e3d4b5a69788");
    expect(out).not.toContain("TESTONLY");
  });
});

describe("entropy + base64url", () => {
  it("entropy distinguishes random from words", () => {
    expect(shannonEntropy("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).toBe(0);
    expect(shannonEntropy("f3a9c2e1b7d84f60a1c2e3d4b5a69788")).toBeGreaterThan(3);
  });
  it("decodes base64url JWT payload", () => {
    const payload = Buffer.from(JSON.stringify({ role: "service_role" })).toString("base64url");
    expect(decodeBase64Url(payload)).toContain("service_role");
  });
});
