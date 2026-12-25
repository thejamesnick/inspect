import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { FindingList } from "../src/ui/issue-list.js";
import { PanelView } from "../src/panel-view.js";
import { OptionsView } from "../src/options-view.js";
import type { OptionsState, PanelState } from "../src/lib/ui-types.js";
import { DEFAULT_ALLOWLIST_ENTRIES, DEFAULT_SETTINGS } from "../src/lib/protocol.js";

function panelState(overrides: Partial<PanelState> = {}): PanelState {
  return {
    ok: true,
    version: "0.1.0",
    tab: {
      id: 7,
      url: "http://127.0.0.1:5188/",
      title: "Fixture",
      origin: "http://127.0.0.1:5188",
      isHttp: true,
      enabled: false,
      isLoopback: true,
    },
    connection: { state: "connected", lastError: null, serverVersion: "0.1.0", port: 43190 },
    summary: {
      groups: 0,
      events: 0,
      topGroup: null,
      findings: 0,
      criticalFindings: 0,
      highOrCritical: 0,
      badgeCount: 0,
      hasCritical: false,
      counts: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
    },
    groups: [],
    findings: [],
    allowlist: {
      originAllowed: true,
      entries: [],
      defaults: [...DEFAULT_ALLOWLIST_ENTRIES],
      effective: [...DEFAULT_ALLOWLIST_ENTRIES],
      known: true,
    },
    settings: { ...DEFAULT_SETTINGS },
    ...overrides,
  };
}

function optionsState(overrides: Partial<OptionsState> = {}): OptionsState {
  return {
    ok: true,
    version: "0.1.0",
    tokenSet: false,
    port: 43190,
    connection: { state: "unpaired", lastError: null, serverVersion: null, port: 43190 },
    sites: [],
    settings: { ...DEFAULT_SETTINGS },
    allowlist: { entries: [], defaults: [...DEFAULT_ALLOWLIST_ENTRIES], effective: [...DEFAULT_ALLOWLIST_ENTRIES], known: false },
    ...overrides,
  };
}

function withData(): PanelState {
  const base = panelState();
  return {
    ...base,
    tab: { ...base.tab, enabled: true },
    summary: {
      ...base.summary,
      groups: 5,
      events: 7,
      findings: 4,
      criticalFindings: 2,
      counts: { critical: 2, high: 1, medium: 1, low: 0, info: 0 },
    },
    groups: [
      {
        rank: 1,
        id: "g1",
        severity: "high",
        category: "exception",
        title: "<img src=x onerror=alert(1)>",
        count: 3,
        location: { fn: "applyCoupon", file: "/cart.js", line: 17 },
        hint: "Value may not be loaded yet",
        request: null,
        steps: [{ label: "You clicked", text: "Apply coupon", code: false }],
      },
    ],
    findings: [
      {
        id: "f1",
        severity: "critical",
        ruleId: "secret.stripe-live-secret",
        title: "Stripe live secret key in delivered content",
        maskedEvidence: "sk_live_••••••••0001",
        where: { url: "http://127.0.0.1:5188/", origin: "http://127.0.0.1:5188", location: "inline-script", line: 13 },
        path: "/",
        description: "",
        remediation: "Rotate it",
        confidence: "certain",
      },
    ],
  };
}

const conn = (state: PanelState["connection"]["state"]): PanelState["connection"] => ({ state, lastError: null, serverVersion: null, port: 43190 });

describe("PanelView rendering", () => {
  it("starts with pairing when nothing is set up, without blocking use without an agent", () => {
    const html = renderToStaticMarkup(<PanelView state={panelState({ connection: conn("unpaired") })} />);
    expect(html).toContain("Connect Inspect to your coding agent");
    expect(html).toContain('type="password"');
    expect(html).toContain("Continue without an agent");
    const rejected = renderToStaticMarkup(<PanelView state={panelState({ connection: conn("rejected") })} />);
    expect(rejected).toContain("That token didn’t work");
  });

  it("keeps captured data on screen when pairing is lost or Inspect is not running", () => {
    for (const state of ["unpaired", "rejected", "offline"] as const) {
      const html = renderToStaticMarkup(<PanelView state={{ ...withData(), connection: conn(state) }} />);
      expect(html, state).toContain("5 errors, seen 7 times");
      expect(html, state).toMatch(/>Copy all<\/button>/);
      expect(html, state).not.toContain("Inspect is running");
    }
    expect(renderToStaticMarkup(<PanelView state={{ ...withData(), connection: conn("offline") }} />)).toContain("Open your coding agent to start it.");
  });

  it("shows capture off, empty and non-website states with no report actions", () => {
    const off = renderToStaticMarkup(<PanelView state={panelState()} />);
    expect(off).toContain("Capture is off for this site");
    expect(off).toMatch(/role="switch" aria-checked="false" aria-label="Capture on this site"/);
    const empty = renderToStaticMarkup(<PanelView state={panelState({ tab: { ...panelState().tab, enabled: true } })} />);
    expect(empty).toContain("No errors so far");
    const browserPage = renderToStaticMarkup(
      <PanelView state={panelState({ tab: { id: 1, url: "chrome://extensions", title: "Extensions", origin: null, isHttp: false, enabled: false, isLoopback: false } })} />,
    );
    expect(browserPage).toContain("Open a website to start");
    expect(browserPage).toMatch(/<button[^>]*role="switch"[^>]*disabled=""/);
    for (const html of [off, empty, browserPage]) expect(html).not.toContain("Copy all");
  });

  it("opens the top error with its trail and never injects HTML from captured text", () => {
    const html = renderToStaticMarkup(<PanelView state={withData()} />);
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain("You clicked");
    expect(html).toContain("/cart.js:17 in applyCoupon");
    expect(html).toContain("3 times");
    expect(html).toContain("Value may not be loaded yet");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toContain("<img src=x onerror=alert(1)>");
    expect(renderToStaticMarkup(<PanelView state={withData()} copied="all" />)).toContain("Copied. Paste it into your agent.");
  });

  it("renders findings with masked evidence, place, fix and confidence", () => {
    const html = renderToStaticMarkup(<FindingList findings={withData().findings} openId="f1" onToggle={() => {}} />);
    expect(html).toContain("sk_live_••••••••0001");
    expect(html).toContain("Inline script");
    expect(html).toContain("Rotate it");
    expect(html).toContain("Matches a known pattern exactly.");
  });
});

describe("OptionsView rendering", () => {
  it("never displays a stored token and shows Replace/Remove actions", () => {
    const token = "a".repeat(48);
    const html = renderToStaticMarkup(
      <OptionsView
        state={optionsState({
          tokenSet: true,
          connection: { state: "connected", lastError: null, serverVersion: "0.1.0", port: 43190 },
          allowlist: { entries: [], defaults: [...DEFAULT_ALLOWLIST_ENTRIES], effective: [...DEFAULT_ALLOWLIST_ENTRIES], known: true },
        })}
      />,
    );
    expect(html).toContain("Inspect is running");
    expect(html).toContain("••••••••••••••••••••");
    expect(html).toContain("Replace");
    expect(html).toContain("Remove");
    expect(html).not.toContain(token);
    expect(html).not.toContain('type="password"');
  });

  it("shows the pairing form when unpaired and rejects token display for empty state", () => {
    const html = renderToStaticMarkup(<OptionsView state={optionsState()} />);
    expect(html).toContain('id="bridge-token"');
    expect(html).toContain('type="password"');
    expect(html).toContain("Not paired yet");
    expect(html).toContain(">Pair</button>");
  });

  it("shows fixed loopback defaults, removable user entries, and an unavailable allowlist when offline", () => {
    const online = renderToStaticMarkup(
      <OptionsView
        state={optionsState({
          tokenSet: true,
          allowlist: {
            entries: ["https://staging.example.test"],
            defaults: [...DEFAULT_ALLOWLIST_ENTRIES],
            effective: [...DEFAULT_ALLOWLIST_ENTRIES, "https://staging.example.test"],
            known: true,
          },
        })}
      />,
    );
    expect(online).toContain("Built in");
    expect(online).toContain("https://staging.example.test");
    expect(online).toContain("Add site");
    expect(online).not.toContain("Allowlist unavailable");
    // Three built-in rows are labelled fixed; only user entries get a Remove button in the allowlist panel.
    const allowPanel = online.slice(online.indexOf('id="allowlist-heading"'), online.indexOf('id="checks-heading"'));
    expect((allowPanel.match(/>Built in</g) ?? []).length).toBe(3);
    expect((allowPanel.match(/>Remove<\/button>/g) ?? []).length).toBe(1);

    const offline = renderToStaticMarkup(<OptionsView state={optionsState()} />);
    const offlinePanel = offline.slice(offline.indexOf('id="allowlist-heading"'), offline.indexOf('id="checks-heading"'));
    expect(offlinePanel).toContain("Allowlist unavailable");
    expect(offlinePanel).toMatch(/<input[^>]*id="allow-origin"[^>]*disabled=""/);
    expect(offlinePanel).toContain("Built in");
  });

  it("renders the three exposure toggles and capture sites with remove actions", () => {
    const html = renderToStaticMarkup(
      <OptionsView
        state={optionsState({
          sites: ["http://127.0.0.1:5188"],
          settings: { strictLocalhost: false, passiveScriptScan: true, includeInfo: false },
        })}
      />,
    );
    expect(html).toContain('id="strict-localhost"');
    expect(html).toContain('id="passive-script-scan"');
    expect(html).toContain('id="include-info"');
    expect(html).toContain("Check headers on localhost");
    expect(html).toContain("Scan scripts for secrets");
    expect(html).toContain("Show minor findings");
    expect(html).toContain("http://127.0.0.1:5188");
    expect(html).toMatch(/<input[^>]*id="passive-script-scan"[^>]*checked=""/);
    expect(html.toLowerCase()).toContain("no remote assets");
    expect(html).not.toMatch(/(?:src|href)="https?:\/\//);
  });
});

describe("popup and sidebar", () => {
  it("offers the sidebar from the popup and a close button in the sidebar", () => {
    const popup = renderToStaticMarkup(<PanelView state={withData()} surface="popup" />);
    expect(popup).toContain('aria-label="Open as sidebar"');
    expect(popup).not.toContain("Close sidebar");
    const sidebar = renderToStaticMarkup(<PanelView state={withData()} surface="sidebar" />);
    expect(sidebar).toContain('aria-label="Close sidebar"');
    expect(sidebar).not.toContain("Open as sidebar");
  });
});
