# UX and Workflows

The extension UI is intentionally small: capture control, live counts, copy, clear, findings, pairing. The agent is the primary consumer; UI exists so the user can see what Inspect sees and fall back to copy/paste.

## Extension surfaces (Chromium MV3, React + TypeScript + Tailwind compiled at build time)

React components exchange typed messages with the service worker. Capture, bridge and shared core stay outside React. All assets are bundled locally; no remote scripts, unsafe eval or remote fonts. See D-022 and D-028. Design tokens live in `packages/extension/src/styles/ui.css`.

### Toolbar badge
- Number = high/critical findings + non-noise error groups for the active tab (e.g. `5`), colour amber; red if a critical finding; empty when capture disabled for the site.
- Tooltip: `Inspect — 3 error groups, 2 findings (capture on)`.

### Popup (click toolbar icon) and optional sidebar
The icon always opens the popup (380 px wide, up to 600 px tall). "Open as sidebar" shows the same view beside the page, on that tab only; "Close sidebar" closes it (D-029).
1. **Header**: Inspect, Settings, and Open as sidebar / Close sidebar.
2. **Site row**: site address, connection state (`Inspect is running` / `Connecting…` / `Not paired yet` / `Token rejected` / `Inspect isn’t running`) and the `Capture` switch for this site. A notice says what to do when something is wrong; captured data stays visible.
3. **First run**: pairing form, with `Continue without an agent`.
4. **Two views**: `Errors N` and `Exposure N`, each with a one-line total (`5 errors, seen 7 times`, `4 findings, 2 critical`) and every item ranked. The top error starts open.
5. **Open item**: errors show what happened (`You clicked` → `Request failed` → `Then this error`), the redacted response and a possible cause; findings show masked evidence, why it matters, the fix and how sure Inspect is. `Copy this error` / `Copy this finding` copies just that item.
6. **Footer** (only when there is data): `Copy all`, `Clear`. `Copy all` copies the full markdown report from `Error-Report-Format.md`; confirmation shows for 2 s.
7. **Empty states**: capture off, no errors so far, nothing exposed so far (which says it is not proof of security), and not a website.

There is no "Run checks" button until probes ship (Phase 4).

### Options page
- **Pairing**: paste the token (`pnpm pair` copies it from `~/.inspect/bridge.json`); shows server version + connected status. Never displays the stored token except as `••••` with a Replace action.
- **Sites with capture enabled**: list + remove. Capture is always opt-in per site (D-018 / Q2): hooks are only registered on origins you explicitly enabled; there is no capture-all switch.
- **Allowlist**: shows `~/.inspect/allowlist.json` entries; add a site (user-only action, validates URL); remove; note that the agent can't add sites. Default entries shown as fixed `Built in`. Edits go through the authenticated bridge (D-024); when the bridge is offline the section says so and cannot be edited.
- **Exposure checks**: toggles for "Scan scripts for secrets" (default on when capture on), "Check headers on localhost" (default off), "Show minor findings" (default off). These are read by the relay/background when scanning.
- **Bridge port** (advanced): numeric override (default 43190) for a daemon started with `INSPECT_BRIDGE_PORT`.
- **Replay/tests**: no UI.

### In-page indicators
- None by default (no content overlay). Capture is invisible to the page besides the hooks.

### Permission notice
Install screen will say "Read and change all your data on all websites" because hooks run at `document_start` for http/https; explain in README: only sites where capture is enabled are processed; all data stays local, only reaches `127.0.0.1` bridge. (If Q2 changes to always-on, same permission.)

## Agent workflows to support (and test)

### W1 — "Something is broken"
1. The user reproduces it in their browser; says "check Inspect".
2. Agent: `inspect_status` → connected; `inspect_get_errors` → ranked list. If empty: `inspect_list_sessions` → confirm page/site enabled.
3. Agent: `inspect_get_error` on top group for frames/request/breadcrumbs; fixes code.
4. The user reloads/reproduces. Agent: `inspect_wait_for_errors({afterSeq})` → sees resolved/no new error; or new delta.
5. Agent reports what changed.

### W2 — "Before I ship, check for leaks"
1. Agent: `inspect_get_security_findings` → masked findings with location, confidence, mode.
2. If origin is allowlisted (or the user adds it), agent may call `inspect_run_probes({origin, confirmOrigin: origin})` → probed findings appended.
3. Agent explains findings, where, what to fix; never asks for raw values; offers rotation guidance for leaked secrets (rotate first, then remove from client).

### W3 — "No MCP running" fallback
The user clicks **Copy all** (or **Copy this error**) and pastes into chat. Agent reads the same markdown section format; no tools needed.

### W4 — Agent prepares a clean slate
Agent calls `inspect_clear_errors` before asking the user to reload to see what changed. (Explain in text: "I cleared prior errors; reload the page and reproduce once.")

## Error and edge states (UI copy)

| Situation | Where | Copy |
| --- | --- | --- |
| Never paired | Panel | "Connect Inspect to your coding agent" + token form |
| Wrong token | Panel/Settings | "Token rejected" / "Run pnpm pair in the Inspect folder to copy the current one, then paste it again." |
| Server not running | Panel/Settings | "Inspect isn’t running" + "Open your coding agent to start it. Capture keeps working and catches up when it’s back." |
| Port in use | MCP `status` | "Another Inspect server is already using port 43190" |
| Site capture off | Panel | "Capture is off for this site" + "Turn on capture" |
| Not a website | Panel | "Open a website to start" |
| Origin not allowlisted | MCP error (Phase 4) | "Active checks need this origin in ~/.inspect/allowlist.json (Settings → Allowlist)" |
| Rate limited | MCP error (Phase 4) | "Probe limit reached — try again in N s" |
| Replay injector active | `status` | `bridge.extensionConnected:false, sessions include "replay" labelled sessions` |

## Tone and wording

- Findings say "check"/"likely"/"detected in delivered content", not "you are hacked". Severity + confidence carry the claim.
- Hints are prefixed `hint (heuristic):` in reports and MCP, and `Possible cause:` in the panel.
- UI text uses plain words and does not assume a particular agent.
- Remediation (secret leaked) always includes "rotate the secret" before "remove it from client".
