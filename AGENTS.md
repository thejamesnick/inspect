# Inspect — guidance for every coding agent

Read `README.md`, `Docs/Tech-Stack-and-Engineering-Plan.md`, `Docs/Product-Requirements.md`, `Docs/Security-and-Privacy.md` and `TODO.md` before editing anything. Inspect is a personal, local-first developer tool; do not rename or overwrite sibling projects.

## Ground rules

- **Docs are the contract.** Build what is documented here. If implementation needs a different shape, update the relevant doc and `Docs/Decisions.md` first, then code.
- **Evidence only.** Do not tick a TODO item or claim a capability works without a command, test output or recorded proof. Record what was verified, what was not, and why.
- **No false claims about security.** A rule that has a false positive is a documented limitation, not a pass. Every finding carries `confidence`, `mode` and redacted evidence.
- **Local only.** No network calls beyond loopback (`127.0.0.1`). No telemetry, no analytics, no external APIs, no fonts/CDNs in extension UI.
- **No raw secrets anywhere.** Never store, log, print, copy or send the raw value of a detected secret. Tests use obviously fake fixtures (invalid checksums / revoked-format examples), never live credentials.
- **Read-only towards inspected apps.** Inspect must not mutate app state, replay POST/PUT/PATCH/DELETE, bypass authentication beyond the documented credential-stripped GET/HEAD check, or follow cross-origin redirects during probes.
- **Active probes require the allowlist.** Code must refuse a probe target unless the origin is in the allowlist and matches the expected origin. Default allowlist is localhost only. Do not add production origins as defaults.
- **Keep `@inspect/core` pure.** No browser or Node globals in the core package; it is shared by the extension and MCP server and must be deterministic/testable.
- **Never weaken redaction to make a test pass.** If a golden test fails, fix the parser or rule, not the mask.
- **Do not commit build output, `node_modules`, tokens, `~/.inspect` data or real page captures.**
- **No code file over 500 lines** (source, tests, CSS; D-027). `pnpm lint` enforces it for TS/JS. Split by responsibility into clearly named modules, never into arbitrary parts, and do not raise or disable the limit.
- **Small changes, clear reasons.** When proposing changes include reason, files touched, tests run, privacy impact and remaining uncertainties.

## Build order expectations

1. Core pure functions with golden tests first.
2. MCP server + bridge + fixture replay, wired into OpenCode, proven with an agent loop.
3. Extension capture into the same store.
4. Active probes last, behind allowlist enforcement and rate limits.
5. Copyable report and UI polish alongside, not ahead of, the loop.

## Required workflow for every ticket

1. Read the acceptance criteria in the docs (and write them down if missing).
2. Implement the smallest change that satisfies them.
3. Run unit/golden tests, MCP contract tests and any relevant fixture proof.
4. Inspect the diff for secret leakage, raw values in logs, and scope creep.
5. Record evidence and unverified items; update `TODO.md` only when proof exists.

For each release, also follow Docs/AI-Assisted-Shipping-and-Proof-of-Work.md for independent verification, privacy boundaries and safe public proof.

Break mode is a follow-on feature per Docs/Break-Mode.md; never use it on unauthorized or production targets, perform uncontrolled probes, weaken security, or mutate real customer data. Preserve existing read-only defaults. Start with isolated synthetic localhost scenarios only.
