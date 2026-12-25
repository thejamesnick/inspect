import { describe, expect, it } from "vitest";
import { redactBodyPreview, redactUrl, safeSerializeArg, scrubKnownSecrets } from "../src/index.js";

// Fake, low-entropy value: it is only masked if key-based redaction works.
const RAW = "canaryvalue";

describe("key-based redaction outside the query string and valid JSON", () => {
  it.each([
    ["OAuth fragment", `http://app.test/cb#access_token=${RAW}&token_type=bearer`, "token_type=bearer"],
    ["hash-route query", `http://app.test/#/reset?token=${RAW}&page=2`, "page=2"],
    ["relative URL", `/cb?next=/a?token=${RAW}&page=2`, "page=2"],
  ])("redactUrl masks %s", (_name, url, kept) => {
    const out = redactUrl(url);
    expect(out).not.toContain(RAW);
    expect(out).toContain(kept);
    expect(redactUrl(out)).toBe(out);
  });

  it("keeps ordinary fragments and params", () => {
    expect(redactUrl("http://app.test/docs?page=2#section-1")).toBe("http://app.test/docs?page=2#section-1");
  });

  it.each([
    ["form-encoded", `user=fixture&password=${RAW}&page=2`],
    ["nested form key", `user=fixture&login%5Bpassword%5D=${RAW}`],
    ["env-style lines", `user=fixture\nDB_PASSWORD=${RAW}`],
    ["malformed JSON", `{"user":"fixture","password":"${RAW}"`],
    ["cut-off JSON value", `{"user":"fixture","password":"${RAW}`],
    ["malformed nested JSON", `{"user":"fixture","auth":{"token" : "${RAW}"}`],
  ])("redactBodyPreview masks %s bodies", (_name, body) => {
    const out = redactBodyPreview(body)!;
    expect(out).not.toContain(RAW);
    expect(out).toContain("fixture");
    expect(redactBodyPreview(out)).toBe(out);
  });

  it("masks sensitive params in URLs embedded in free text", () => {
    const text = `load failed: http://app.test/cb?token=${RAW}&page=2 (retrying)`;
    for (const out of [scrubKnownSecrets(text), safeSerializeArg(text)]) {
      expect(out).not.toContain(RAW);
      expect(out).toContain("page=2 (retrying)");
    }
  });

  it("masks a secret that straddles the long-string cut in object previews", () => {
    const out = safeSerializeArg({ note: `${"x ".repeat(143)}sk_live_TESTONLYfixtureKey0001 ${"y".repeat(50)}` });
    expect(out).not.toContain("TEST");
  });
});
