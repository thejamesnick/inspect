# Next UI Iteration — Tailwind CSS

**Status:** implemented 25 December 2026 (D-028, D-029): popup by default, optional per-tab sidebar. Evidence and what is still unverified: [`fixtures/proofs/ui-refresh.md`](../fixtures/proofs/ui-refresh.md).

## Scope

Keep React and TypeScript. Finish and verify the current Chromium MV3 live-capture milestone using the existing local CSS before changing the styling system. In the next iteration, adopt Tailwind to make the popup, options and future debugging panel visually consistent and quicker to iterate.

## Implementation checklist

- [x] Select a compatible pinned Tailwind version and build-time integration after checking the existing esbuild pipeline and package lockfile.
- [x] Define shared design tokens for color, spacing, typography, border radius and error/finding severity. Include readable light/dark states, contrast, keyboard focus and accessible labels.
- [x] Migrate React components incrementally; preserve behavior, capture permissions, connection states, redaction, copy/clear and session scoping.
- [x] Compile and package CSS locally within extension assets. No CDN, remote fonts, runtime dependency or relaxed MV3 content security policy. Keep capture/core/transport independent of the styling layer.
- [x] Run production build, typecheck, unit and browser regression tests. Check popup at intended width, options layout, error/empty/disconnected states, keyboard usage, bundle size, and visual screenshots.
- [x] Update README and final build instructions to match the actual implementation only after proof. Record results in the evidence ledger.

This change is a UI refinement, not a core architecture rewrite.


## Visual direction — bright, precise developer tools

Reference studied: Wappalyzer upgraded page (https://www.wappalyzer.com/upgraded), 25 Dec 2026. Its rendered typography was Averta with system fallback; primary text #25222C, secondary #67636D, purple #4608AD, soft section #F6F4FA, white cards, 6px buttons and 12px cards. Borrow the hierarchy, whitespace and restraint, not its brand assets, proprietary font or visual identity.

### Inspect's own proposed light tokens

| Token | Value | Use |
| --- | --- | --- |
| canvas | #FFFFFF | True white main reading surface; no warm beige cast |
| surface-subtle | #F7F8FA | Inset fields, background groups, selected row when appropriate |
| border | #E2E6EA | Hairline separators; stronger accessible borders for form controls/focus where needed |
| ink | #18222C | Primary readable text |
| muted | #556370 | Secondary metadata with contrast |
| accent | #1F5F5B | Retain Inspect's existing deep teal identity for action/selection; not Wappalyzer purple |
| critical/high | #B42318 | Actual error/high-severity labels, paired with text/icon |
| warning | #8F4D00 (#A85B00 was below 4.5:1 on its own tint) | Warning label, not decoration |
| success | #1C6B4B | Confirmed connection/result only |

Respect system light/dark preference; dark mode uses a neutral dark canvas, subtle surfaces, clear contrast, brighter teal and accessible severity variants, not simply inverted white. Test contrast for normal text, controls and states. Use color as a supplement, never sole status signal.

### Typography and density

- UI: locally bundled Inter (license and asset provenance verified before inclusion), fallback system-ui / SF-style system sans. Main popup title 16–18px semibold; section labels 13–14px semibold; reading text 13–14px with 1.45–1.55 line height; metadata at least 12px where practical. Settings may use 14–15px body. Avoid tiny gray text.
- Code/evidence: JetBrains Mono (only if locally bundled and license verified; otherwise ui-monospace, SFMono-Regular, Menlo, Consolas, monospace). Use it for stack frames, paths, event IDs, network methods/status and code snippets. Do not use monospace for every UI label. Tabular numerals for counts/latency.
- Use 4/8/12/16/24px spacing multiples; 8–12px cards, 6–8px controls; subtle borders rather than nested shadows; default popup approx 360–400px based on real legibility tests.
- Top hierarchy: connection + site and capture toggle, then summary (error groups/events and findings), then ranked issue rows, then expandable details. Highlight one primary action; separate secondary copy, clear and settings controls. A clear state must not be labeled a verified fix.
- Keep cards mostly flat white; tinted chips only where semantically meaningful. Constrain line length, wrap long code paths responsibly, and keep controls/readouts aligned.
- Original Inspect wordmark/icon; no Wappalyzer logos, screenshots or assets shipped. No remote font CDN. If license or bundle is an issue, system fonts are preferred over a network dependency.

### Acceptance

Capture clean light/dark screenshots of popup, options, real fixture findings, expanded technical evidence, empty and disconnected states. Check small-popup legibility, no horizontal overflow, keyboard/tab focus, severity text contrast, reduced-motion and high-DPI. Confirm background capture, pairing, queue/reconnect, reports, redaction and session scoping still pass.
