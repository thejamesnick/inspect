import { describe, expect, it } from "vitest";
import {
  browserInfoFromUA,
  isHttpUrl,
  isLoopbackOrigin,
  isOriginInAllowlist,
  originOf,
  parseAllowEntry,
  validateAllowOrigin,
} from "../src/lib/util.js";
import { connectionHelp, connectionText, connectionTone, needsPairing } from "../src/ui/connection.js";
import { errorMessage, isErrorResponse } from "../src/ui/api.js";

describe("URL and allowlist helpers", () => {
  it("extracts http(s) origins only", () => {
    expect(originOf("http://127.0.0.1:5188/checkout?x=1")).toBe("http://127.0.0.1:5188");
    expect(originOf("https://example.test/a")).toBe("https://example.test");
    expect(originOf("chrome://extensions")).toBeNull();
    expect(originOf("file:///tmp/x.html")).toBeNull();
    expect(originOf("not a url")).toBeNull();
    expect(isHttpUrl("http://localhost")).toBe(true);
    expect(isHttpUrl("javascript:alert(1)")).toBe(false);
  });

  it("recognizes loopback hosts only", () => {
    expect(isLoopbackOrigin("http://localhost:5188")).toBe(true);
    expect(isLoopbackOrigin("http://127.0.0.1:5188")).toBe(true);
    expect(isLoopbackOrigin("http://[::1]:5188")).toBe(true);
    expect(isLoopbackOrigin("http://app.localhost:5188")).toBe(true);
    expect(isLoopbackOrigin("http://localhost.evil.test:5188")).toBe(false);
    expect(isLoopbackOrigin("https://example.test")).toBe(false);
    expect(isLoopbackOrigin(null)).toBe(false);
  });

  it("mirrors the daemon allowlist parser: exact origins, wildcard ports only for loopback", () => {
    expect(parseAllowEntry("http://localhost:*")).toEqual({ scheme: "http", hostname: "localhost", port: "*" });
    expect(parseAllowEntry("https://staging.example.test")).toEqual({ scheme: "https", hostname: "staging.example.test", port: "443" });
    expect(parseAllowEntry("http://localhost:3000/")).toEqual({ scheme: "http", hostname: "localhost", port: "3000" });
    expect(parseAllowEntry("https://staging.example.test:*")).toBeNull();
    expect(parseAllowEntry("https://user:pw@staging.example.test")).toBeNull();
    expect(parseAllowEntry("https://staging.example.test/path")).toBeNull();
    expect(parseAllowEntry("ftp://localhost:21")).toBeNull();

    const defaults = ["http://localhost:*", "http://127.0.0.1:*", "http://[::1]:*"];
    expect(isOriginInAllowlist("http://localhost:5188", defaults)).toBe(true);
    expect(isOriginInAllowlist("http://127.0.0.1:5188", defaults)).toBe(true);
    expect(isOriginInAllowlist("https://localhost:5188", defaults)).toBe(false);
    expect(isOriginInAllowlist("http://localhost.evil.test:5188", defaults)).toBe(false);
    expect(isOriginInAllowlist("http://127.0.0.1:5188", [...defaults, "https://staging.example.test"])).toBe(true);
    expect(isOriginInAllowlist("https://staging.example.test", [...defaults, "https://staging.example.test"])).toBe(true);
    expect(isOriginInAllowlist("https://staging.example.test:444", [...defaults, "https://staging.example.test"])).toBe(false);
    expect(isOriginInAllowlist(null, defaults)).toBe(false);
  });

  it("validates origin input for the options page and normalises it", () => {
    expect(validateAllowOrigin("https://staging.example.test")).toEqual({ ok: true, origin: "https://staging.example.test" });
    expect(validateAllowOrigin("https://staging.example.test/")).toEqual({ ok: true, origin: "https://staging.example.test" });
    expect(validateAllowOrigin("https://staging.example.test:8443/path")).toMatchObject({ ok: false });
    expect(validateAllowOrigin("https://user:pw@staging.example.test")).toMatchObject({ ok: false });
    expect(validateAllowOrigin("https://staging.example.test?x=1")).toMatchObject({ ok: false });
    expect(validateAllowOrigin("ftp://staging.example.test")).toMatchObject({ ok: false });
    expect(validateAllowOrigin("https://staging.example.test:*")).toMatchObject({ ok: false });
    expect(validateAllowOrigin("http://localhost:*")).toEqual({ ok: true, origin: "http://localhost:*" });
    expect(validateAllowOrigin("")).toMatchObject({ ok: false });
  });

  it("derives browser info from user agents", () => {
    expect(browserInfoFromUA("Mozilla/5.0 Chrome/159.0.0.0 Safari/537.36 Edg/155.0.0.0")).toEqual({ name: "Microsoft Edge", version: "155.0.0.0" });
    expect(browserInfoFromUA("Mozilla/5.0 Chrome/159.0.0.0 Safari/537.36")).toEqual({ name: "Google Chrome", version: "159.0.0.0" });
    expect(browserInfoFromUA("Mozilla/5.0")).toEqual({ name: "Chromium", version: "" });
  });
});

describe("connection and message helpers", () => {
  it("maps connection states to the documented copy and pairing prompt", () => {
    expect(connectionText({ state: "connected" })).toBe("Inspect is running");
    expect(connectionText({ state: "connecting" })).toBe("Connecting…");
    expect(connectionText({ state: "unpaired" })).toBe("Not paired yet");
    expect(connectionText({ state: "offline" })).toBe("Inspect isn’t running");
    expect(connectionText({ state: "rejected" })).toBe("Token rejected");
    expect(connectionHelp("connected")).toBeNull();
    expect(connectionHelp("offline")).toContain("Open your coding agent to start it.");
    expect(connectionHelp("rejected")).toContain("pnpm pair");
    expect(connectionTone("connected")).toBe("ok");
    expect(connectionTone("connecting")).toBe("idle");
    expect(connectionTone("unpaired")).toBe("warn");
    expect(connectionTone("offline")).toBe("bad");
    expect(needsPairing("unpaired")).toBe(true);
    expect(needsPairing("rejected")).toBe(true);
    expect(needsPairing("connected")).toBe(false);
    expect(needsPairing("offline")).toBe(false);
  });

  it("extracts the most useful error message without exposing internals", () => {
    expect(isErrorResponse({ ok: false, error: "x" })).toBe(true);
    expect(isErrorResponse({ ok: true })).toBe(false);
    expect(isErrorResponse(null)).toBe(false);
    expect(errorMessage({ ok: false, error: "NOT_AVAILABLE", message: "Active checks are not available" }, "fallback")).toBe("Active checks are not available");
    expect(errorMessage({ ok: false, error: "Agent bridge offline" }, "fallback")).toBe("Agent bridge offline");
    expect(errorMessage(undefined, "fallback")).toBe("fallback");
  });
});
