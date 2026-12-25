# Proof — side panel and UI refresh (25 Dec 2026)

Base commit `96b65f3` plus uncommitted work. Synthetic fixture only; temporary profiles and `INSPECT_HOME`. Decisions: D-028, D-029.

## Results

| Check | Result |
| --- | --- |
| `pnpm build`, `pnpm typecheck` | exit 0 |
| `pnpm lint` | exit 0, 1 warning that was there before (`page-hook/errors.ts:54`) |
| `pnpm test` | core 47, mcp-server 32, extension 30 passed |
| Browser test, 17 steps | PASS in Chrome 159, Edge 155, Chrome for Testing 156 (417–419 frames scanned, no raw fixture value) |
| Live agent loop | PASS, before the popup became the default (D-029); capture and MCP code unchanged since |
| Lowest text contrast measured (disabled controls excluded) | panel errors view 5.75:1 light, 7.53:1 dark; settings 6.17:1 light, 8.39:1 dark |
| Horizontal overflow | none in the panel at 280, 320, 380 and 600 px, or in settings at 420 px |
| Fonts | Inter and JetBrains Mono load from the extension; asserted in the browser test |

Added size: `ui.css` about 17 KB, fonts 89 KB.

## Screenshots

`ui-refresh/before` (popup and options) and `ui-refresh/after` (popup, sidebar and settings), each in light and dark. Popup and sidebar images are `popup.html` and `panel.html` in ordinary tabs, not the browser's own side panel frame.

## Problems found and fixed on the way

- Chrome injects its own `body` font into extension pages, which beat Tailwind's layered styles, so Inter never loaded. The rule now sits outside the layer.
- Edge can show the first tab's page when the panel is opened on a second tab. A visible panel now always shows the active tab.
- `window.close()` did not reliably close the sidebar in Edge. The button now switches the panel off for that tab.

## Not verified

- Use by hand in a normal browser window: runs were headless, and the toolbar click was triggered through the browser's debugging protocol.
- Reading a copied report back from the real clipboard (the write is intercepted in the test).
- A screen reader, forced-colours mode, and large browser zoom.
- Known limit: Edge can keep the sidebar hidden after switching tabs until it is opened again from the popup.
- `pnpm audit` then reported 1 high (`zod`, GHSA-mrhx-c7xc-m3w5); fixed afterwards by moving to `zod` 4.x (D-030).
