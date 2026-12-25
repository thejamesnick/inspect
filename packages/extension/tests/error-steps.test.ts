import { describe, expect, it } from "vitest";
import { errorSteps, shortUrl } from "../src/lib/error-steps.js";
import { Mirror } from "../src/lib/mirror.js";

const PAGE = "http://127.0.0.1:5188/";
const at = (s: number): string => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();

function mirrorWithClick(): Mirror {
  const m = new Mirror();
  m.applyPageLoad("s", "l", { url: PAGE, ts: at(0) });
  m.applyBreadcrumb("s", "l", { id: "r0", ts: at(1), type: "request", method: "GET", url: `${PAGE}api/items`, navId: 1 });
  m.applyBreadcrumb("s", "l", { id: "c", ts: at(2), type: "click", selector: "#apply", label: "Apply coupon", navId: 1 });
  m.applyBreadcrumb("s", "l", { id: "r1", ts: at(3), type: "request", method: "POST", url: `${PAGE}api/coupon?password=canaryvalue`, navId: 1 });
  return m;
}

describe("error trail", () => {
  it("starts at the user's last action and leaves out earlier activity", () => {
    const m = mirrorWithClick();
    m.applyEvent("s", "l", { ts: at(4), navId: 1, category: "exception", level: "error", message: "boom", pageUrl: PAGE, breadcrumbIds: [] });
    const st = m.sessions.get("s")!;
    const steps = errorSteps(st, [...st.groups.values()][0]!);
    expect(steps.map((s) => s.label)).toEqual(["You clicked", "Request sent"]);
    expect(steps[0]).toMatchObject({ text: "Apply coupon", code: false });
    expect(steps[1]!.text).toContain("POST /api/coupon");
    expect(JSON.stringify(steps)).not.toContain("canaryvalue");
  });

  it("falls back to the page load, and caps long trails while keeping the first step", () => {
    const m = new Mirror();
    m.applyPageLoad("s", "l", { url: PAGE, ts: at(0) });
    for (let i = 1; i <= 8; i++) m.applyBreadcrumb("s", "l", { id: `r${i}`, ts: at(i), type: "request", method: "GET", url: `${PAGE}r${i}`, navId: 1 });
    m.applyEvent("s", "l", { ts: at(9), navId: 1, category: "exception", level: "error", message: "boom", pageUrl: PAGE, breadcrumbIds: [] });
    const st = m.sessions.get("s")!;
    expect(errorSteps(st, [...st.groups.values()][0]!).map((s) => s.text)).toEqual(["/", "GET /r6", "GET /r7", "GET /r8"]);
  });

  it("shortens same-site URLs only", () => {
    expect(shortUrl(`${PAGE}a?b=1`, PAGE)).toBe("/a?b=1");
    expect(shortUrl("https://cdn.example.test/x.js?v=2", PAGE)).toBe("https://cdn.example.test/x.js");
    expect(shortUrl("<anonymous>", "")).toBe("<anonymous>");
  });
});
