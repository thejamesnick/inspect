# UX and Workflows

The extension UI is intentionally small: capture control, live counts, copy, clear, findings, pairing. The agent is the primary consumer; UI exists so Nick can see what Inspect sees and fall back to copy/paste.

## Extension surfaces (Chromium MV3, plain HTML/CSS/TS, no framework, no remote fonts)

### Toolbar badge
- Number = high/critical findings + non-noise error groups for the active tab (e.g. `5`), colour amber; red if a critical finding; empty when capture disabled for the site.
- Tooltip: `Inspect — 3 error groups, 2 findings (capture on)`.

### Popup (click toolbar icon) — ~360 px wide
1. **Header**: Inspect, capture toggle for this site (`Capture on this site` switch). When off: hooks inactive, message "Turn on to capture errors on this site."
2. **Connection state**: `Connected to agent` / `Extension not paired — paste token from ~/.inspect/bridge.json` (link to Options) / `MCP server not running — start OpenCode or run inspect-mcp`.
3. **Summary cards**: Errors — `3 groups · 59 events · top: HIGH ×47`; Exposure — `3 findings (1 critical)`.
4. **Buttons**: `Copy report` (primary), `Run checks` (enabled only when this page's origin is allowlisted or loopback; tooltip explains allowlist otherwise), `Clear`.
5. **Mini list**: top 3 error groups (`[1] HIGH TypeError… ×47`) and top 1–2 findings (`CRITICAL Stripe live secret in app.js:1`) with masked evidence only.
6. Empty states: "No errors captured on this page." / "No exposure findings."

`Copy report` copies the full markdown report from `Error-Report-Format.md` and shows `Copied — paste into your agent` for 2 s.

### Options page
- **Pairing**: paste bridge token (`~/.inspect/bridge.json`); shows server version + connected status. Never displays the stored token except as `••••` with a Replace action.
- **Sites with capture enabled**: list + remove; toggle for "Ask per new site" (default per Q2 decision).
- **Allowlist**: shows `~/.inspect/allowlist.json` entries; add origin (user-only action, validates URL); remove; note that the agent can't add origins. Default entries shown as fixed `loopback (built-in)`.
- **Exposure checks**: toggles for "Strict localhost header checks" (default off), "Passive script scanning" (default on when capture on), "Include info-level findings" (default off).
- **Replay/tests**: no UI.

### In-page indicators
- None by default (no content overlay). Capture is invisible to the page besides the hooks.

### Permission notice
Install screen will say "Read and change all your data on all websites" because hooks run at `document_start` for http/https; explain in README: only sites where capture is enabled are processed; all data stays local, only reaches `127.0.0.1` bridge. (If Q2 changes to always-on, same permission.)

## Agent workflows to support (and test)

### W1 — "Something is broken"
1. Nick reproduces in his browser; says "check Inspect".
2. Agent: `inspect_status` → connected; `inspect_get_errors` → ranked list. If empty: `inspect_list_sessions` → confirm page/site enabled.
3. Agent: `inspect_get_error` on top group for frames/request/breadcrumbs; fixes code.
4. Nick reloads/reproduces. Agent: `inspect_wait_for_errors({afterSeq})` → sees resolved/no new error; or new delta.
5. Agent reports what changed.

### W2 — "Before I ship, check for leaks"
1. Agent: `inspect_get_security_findings` → masked findings with location, confidence, mode.
2. If origin is allowlisted (or Nick adds it), agent may call `inspect_run_probes({origin, confirmOrigin: origin})` → probed findings appended.
3. Agent explains findings, where, what to fix; never asks for raw values; offers rotation guidance for leaked secrets (rotate first, then remove from client).

### W3 — "No MCP running" fallback
Nick clicks **Copy report** and pastes into chat. Agent reads the same markdown section format; no tools needed.

### W4 — Agent prepares a clean slate
Agent calls `inspect_clear_errors` before asking Nick to reload to see what changed. (Explain in text: "I cleared prior errors; reload the page and reproduce once.")

## Error and edge states (UI copy)

| Situation | Where | Copy |
| --- | --- | --- |
| Extension never paired | Popup | "Paste your pairing token from `~/.inspect/bridge.json`" + button Options |
| Wrong token | Popup/Options | "Token rejected — copy the current token from `~/.inspect/bridge.json`" |
| Server not running | Popup badge grey | "Agent bridge offline — open OpenCode to start the Inspect server" |
| Port in use | MCP `status` + popup | "Another Inspect server is already using port 43190" |
| Site capture off | Popup | "Capture is off for this site" + switch |
| Origin not allowlisted | Popup Run checks tooltip / MCP error | "Active checks need this origin in ~/.inspect/allowlist.json (Options → Allowlist)" |
| Rate limited | Popup toast / MCP error | "Probe limit reached — try again in N s" |
| No errors but findings | Popup | Card shows findings only |
| Replay injector active | `status` | `bridge.extensionConnected:false, sessions include "replay" labelled sessions` |

## Tone and wording

- Findings say "check"/"likely"/"detected in delivered content", not "you are hacked". Severity + confidence carry the claim.
- Hints are always prefixed `hint (heuristic):`.
- Remediation (secret leaked) always includes "rotate the secret" before "remove it from client".
