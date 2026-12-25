# Inspect 🔎

**Let your coding agent see what broke in your browser.**

Something fails in your web app. Instead of copying red text out of DevTools, you tell your agent "check Inspect". It gets the real errors, ranked, with the clicks and failed requests that led to them, and goes straight to the file.

Inspect also points out what your site is exposing, such as secret keys in your JavaScript, risky CORS and unsafe cookies.

Everything stays on your computer. No account, no cloud, no telemetry.

<table>
  <tr>
    <th>What broke, and what led to it</th>
    <th>What your site is exposing</th>
  </tr>
  <tr valign="top">
    <td><picture>
      <source media="(prefers-color-scheme: dark)" srcset="Docs/images/errors-dark.png">
      <img src="Docs/images/errors-light.png" width="380" alt="The Inspect popup with five errors. The top one is open and shows the click, the failed request and the crash that followed.">
    </picture></td>
    <td><picture>
      <source media="(prefers-color-scheme: dark)" srcset="Docs/images/exposure-dark.png">
      <img src="Docs/images/exposure-light.png" width="380" alt="The Exposure view with four findings. The top one is a masked Stripe key, with why it matters and how to fix it.">
    </picture></td>
  </tr>
</table>

<sub>Captured from the demo shop in this repo. The keys are fake.</sub>

> **Early version (0.1.0).** It works in Chrome and Edge, and you install it from source. See [what works today](#what-works-today).

## How it works

```
your browser  →  Inspect extension  →  Inspect on your computer  →  your coding agent
                 captures and masks     sorts, groups and ranks      reads it and fixes the code
```

There are two parts: a **browser extension** that watches the sites you choose, and a small **local program** your agent talks to over [MCP](https://modelcontextprotocol.io). Your agent starts the local program for you.

## Set it up

You need [Node.js 24](https://nodejs.org), [pnpm](https://pnpm.io/installation), and Chrome or Edge (version 116 or newer).

### 1. Get the code and build it

```sh
git clone https://github.com/thejamesnick/inspect.git
cd inspect
pnpm install
pnpm build
```

### 2. Connect your coding agent

Run the line for your agent from inside the `inspect` folder:

```sh
# Claude Code
claude mcp add inspect --scope user -- node "$PWD/packages/mcp-server/dist/index.js"

# Codex
codex mcp add inspect -- node "$PWD/packages/mcp-server/dist/index.js"

# OpenCode
opencode mcp add inspect --global -- node "$PWD/packages/mcp-server/dist/index.js"
```

Using another agent that supports MCP? Add a local (stdio) server that runs `node /full/path/to/inspect/packages/mcp-server/dist/index.js`.

Then start a new agent session so it picks Inspect up.

### 3. Add the extension to your browser

1. Open `chrome://extensions` (or `edge://extensions`).
2. Turn on **Developer mode**.
3. Click **Load unpacked** and choose the `packages/extension/dist` folder.
4. Pin Inspect so its icon stays in the toolbar.

### 4. Pair them with your token

The token is a private code that lets your extension, and nothing else in your browser, talk to Inspect. It is created for you. To copy it:

```sh
pnpm pair
```

Click the Inspect icon, paste the token and press **Connect**. You should see **Inspect is running**. You only do this once.

<p align="center">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="Docs/images/pairing-dark.png">
      <img src="Docs/images/pairing-light.png" width="380" alt="The first-run screen, with a box for the pairing token and a Connect button.">
    </picture>
</p>

## Use it on your project

There is nothing to add to your project's code.

1. Run your site as usual and open it in the browser.
2. Click the Inspect icon and turn on **Capture** for that site.
3. Use the site until something breaks. The icon shows how many errors there are.
4. Ask your agent, in that project:

   > Check Inspect and fix the top error.

5. Reload the page, repeat what broke it, and ask:

   > Check Inspect again. Is it fixed?

Before you ship, try: *"Check Inspect for anything we're exposing."*

**No agent open?** Press **Copy this error** or **Copy all** and paste the report anywhere.

**Want it beside the page?** Press the sidebar button at the top right of the popup. It stays on that tab only.

**Want to change something?** Settings has your paired connection, the sites with capture on, and which exposure checks run.

<p align="center">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="Docs/images/settings-dark.png">
      <img src="Docs/images/settings-light.png" width="760" alt="The settings page: pairing, sites with capture on, allowlist, exposure checks and port.">
    </picture>
</p>

### Try it on the demo first

The repo has a small shop that is broken on purpose, using fake keys:

```sh
pnpm fixture
```

Open <http://127.0.0.1:5188>, turn on Capture, reload, and click **Apply coupon**.

## What it catches

**Errors**
- Uncaught errors and unhandled promise rejections
- `console.error` and `console.warn`
- Failed requests, with a masked preview of the response
- Content Security Policy violations
- What you did just before: clicks, form submits, page changes and requests

Repeats are grouped and counted, and the most serious come first.

**Exposure**
- Secret keys in your site's scripts and responses (Stripe, AWS, GitHub, Slack, OpenAI-style, private keys, connection strings and more)
- Dangerous CORS settings
- Missing security headers
- Session cookies without protection
- Insecure or mixed HTTP content

These checks only look at what your browser already loaded. An empty list means Inspect saw nothing, not that your site is secure.

## Privacy and safety

- **Local only.** The extension talks only to `127.0.0.1`. Your agent may send what it reads to its own AI provider, as it does with your code.
- **Off until you turn it on.** The extension asks for access to all sites so that it can start with a page, but it captures only sites where you switch Capture on.
- **Secrets are masked in the browser.** Detected keys, sensitive headers and sensitive fields are hidden before anything reaches the local program or your agent. Masking works by patterns, so an unusual secret or personal text could get through. Prefer test data.
- **It doesn't change your app.** It never clicks or submits anything. It may re-read your site's own scripts once per page load to look for keys, and you can turn that off in Settings.
- **Nothing you capture is saved to disk.** Stopping Inspect or closing the browser clears it.

More detail: [Security and privacy](Docs/Security-and-Privacy.md).

## If something isn't working

| You see | Do this |
| --- | --- |
| **Inspect isn't running** | Open your coding agent, or run `pnpm pair`, which also starts it. |
| **Token rejected** | Run `pnpm pair` again and paste the new one in Settings. |
| `pnpm pair` can't reach the clipboard | Open `~/.inspect/bridge.json` and copy the `token` value. On Linux, installing `wl-clipboard` or `xclip` fixes it. |
| No errors showing | Check that Capture is on for this site, then reload the page. |
| Your agent doesn't know about Inspect | Start a new session, then check `claude mcp list`, `codex mcp list` or `opencode mcp list`. |
| You updated the code | Run `pnpm install && pnpm build`, run `node packages/mcp-server/dist/index.js daemon stop`, press reload on Inspect in `chrome://extensions`, and start a new agent session. |

Treat the token like a password. Don't paste it into chats, issues or screenshots.

## What works today

| | |
| --- | --- |
| Chrome and Edge on macOS | Tested automatically |
| Other Chromium browsers, Windows, Linux | Should work, not tested |
| Claude Code | Found and fixed a real crash in the demo from live capture |
| OpenCode | Connects and reads recorded errors; live capture not tested |
| Codex, other MCP agents | Should work, not tested |
| Firefox and Safari | Not supported |

**Coming next:** more exposure checks, original file names through source maps, and optional active checks on sites you allow. See the [roadmap](Docs/Roadmap.md).

Inspect is not a penetration testing tool. It doesn't attack sites, and it doesn't write fixes itself. It gives your agent the evidence.

## What your agent can do

| Tool | What it does |
| --- | --- |
| `status` | Is Inspect running and paired? |
| `list_sessions` | Lists captured tabs |
| `get_errors` | Ranked, grouped errors |
| `get_error` | One error in full |
| `wait_for_errors` | Waits for something new to break |
| `get_breadcrumbs` | What happened on the page, in order |
| `get_security_findings` | Exposure findings, masked |
| `clear_errors` | Clears captured errors |

Full details: [MCP contract](Docs/MCP-Contract.md).

## Working on Inspect

```sh
pnpm build
pnpm typecheck
pnpm lint
pnpm test
pnpm -C packages/extension test:e2e   # real browser test, needs a Chromium browser
```

| Folder | What's inside |
| --- | --- |
| `packages/core` | Masking, grouping, ranking, exposure rules and reports. Pure TypeScript. |
| `packages/mcp-server` | The local program and its MCP tools |
| `packages/extension` | The browser extension: React, TypeScript and Tailwind |
| `fixtures/broken-app` | The broken demo shop |
| `Docs` | Plans, decisions and contracts |

Read [AGENTS.md](AGENTS.md) before changing anything; it applies to people as well as agents. Good places to start are the [architecture](Docs/Architecture-and-Data.md), the [decision log](Docs/Decisions.md), [testing](Docs/Testing-and-Release.md) and the [open tasks](TODO.md). Use fake keys only in tests and issues.

## Licence

[MIT](LICENSE). The bundled Inter and JetBrains Mono fonts use the SIL Open Font License 1.1.
