import { describe, expect, it } from "vitest";
import { fingerprintEvent, normalizeMessage, normalizePath, normalizeVolatile, parseStack, requestSignature } from "../src/index.js";

describe("parseStack", () => {
  it("parses V8 frames and drops internal frames", () => {
    const stack = [
      "TypeError: Cannot read properties of undefined (reading 'total')",
      "    at applyCoupon (http://localhost:5188/cart.js:16:29)",
      "    at __inspectHook (chrome-extension://abc/inject.js:10:5)",
      "    at async handleClick (http://localhost:5188/app.js:25:3)",
    ].join("\n");
    const frames = parseStack(stack);
    expect(frames.length).toBe(2);
    expect(frames[0]).toMatchObject({ fn: "applyCoupon", file: "http://localhost:5188/cart.js", line: 16, column: 29 });
    expect(frames[1]).toMatchObject({ fn: "handleClick", line: 25 });
  });
  it("parses Firefox frames", () => {
    const frames = parseStack("applyCoupon@http://localhost:5188/cart.js:16:29\n@http://localhost:5188/app.js:1:1");
    expect(frames[0]).toMatchObject({ fn: "applyCoupon", file: "http://localhost:5188/cart.js", line: 16 });
    expect(frames[1]?.fn).toBeUndefined();
  });
});

describe("normalization", () => {
  it("normalizes volatile parts of messages for fingerprints only", () => {
    const a = normalizeVolatile("Request failed for user 12345 id 550e8400-e29b-41d4-a716-446655440000 at 2026-12-25T10:00:00Z");
    const b = normalizeVolatile("Request failed for user 99999 id 123e4567-e89b-12d3-a456-426614174000 at 2026-12-26T11:11:11Z");
    expect(a).toBe(b);
  });
  it("normalizes paths to route templates", () => {
    expect(normalizePath("http://localhost:5188/api/items/123")).toBe("/api/items/:id");
    expect(normalizePath("http://localhost:5188/api/items/550e8400-e29b-41d4-a716-446655440000?x=1")).toBe("/api/items/:id");
    expect(normalizePath("/api/cart/apply-coupon")).toBe("/api/cart/apply-coupon");
  });
  it("request signature groups by route template and status", () => {
    const s1 = requestSignature({ method: "post", url: "http://localhost:5188/api/items/1", status: 500 });
    const s2 = requestSignature({ method: "POST", url: "http://localhost:5188/api/items/2", status: 500 });
    const s3 = requestSignature({ method: "POST", url: "http://localhost:5188/api/items/1", status: 404 });
    expect(s1).toBe(s2);
    expect(s1).not.toBe(s3);
  });
  it("fingerprints identically for the same origin-location-message and differs across locations", () => {
    const base = {
      category: "exception" as const,
      message: "TypeError: Cannot read properties of undefined (reading 'total')",
      frames: [{ fn: "applyCoupon", file: "http://localhost:5188/cart.js?v=2", line: 16, column: 29 }],
    };
    const other = { ...base, frames: [{ fn: "applyCoupon", file: "http://localhost:5188/other.js", line: 16, column: 29 }] };
    expect(fingerprintEvent(base)).toBe(fingerprintEvent({ ...base, frames: [{ fn: "applyCoupon", file: "http://localhost:5188/cart.js?v=9", line: 16, column: 29 }] }));
    expect(fingerprintEvent(base)).not.toBe(fingerprintEvent(other));
    expect(fingerprintEvent(base)).toMatch(/^[0-9a-f]{12}$/);
  });
  it("truncates messages", () => {
    const long = "x".repeat(3000);
    expect(normalizeMessage(long).length).toBeLessThanOrEqual(2001);
  });
});
