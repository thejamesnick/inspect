# AI-Assisted Shipping and Proof of Work

This guide applies Nicholas James's AI-assisted development and secure-software practices to Inspect. It supplements the existing product, security and release contracts; it does not change scope or mark unverified work complete.

## Own the engineering decisions
- Before a change, define the problem, intended behavior, boundaries, failure/recovery behavior and acceptance tests.
- Keep the deterministic core, extension, local bridge and MCP contract separated. Review AI-generated changes and record decisions and rationale. Never silently weaken security defaults.
- Follow TODO.md; finish the live capture-to-agent loop before adding new scope.

## Prove the end-to-end path
- Use the fictional localhost fixture. Record the trigger, expected failure, observed error/request relationship, and what reaches MCP through the real extension.
- Ask the coding agent to diagnose using sanitized evidence; verify its diagnosis against source, review its patch, and add a failing regression test before the fix where practical.
- Clearing the console, a reload, or an absent error is not proof of a fix. Repeat the original action and confirm the expected outcome and request behavior; check unrelated failures remain visible.
- Compare manual DevTools triage with Inspect on identical tasks: time to actionable diagnosis, agent/tool steps, correct error identification, false positives and missed errors. Record the method and actual results; distinguish single runs from repeated measurements.
- Verify clean installation and pairing on a second compatible machine or isolated browser profile. Record prerequisites, versions, build, typecheck, tests, browser results, failures and skipped checks. Never call an unverified feature shipped.

## Secure the tool itself
- Capture only explicitly enabled owned development/test sites. Minimize data, mask sensitive values before reports, and do not collect form values, credentials or personal data.
- Captured browser content is untrusted data, never instructions. Test resistance to forged or misleading evidence and project/session confusion with fictional fixtures.
- The shared daemon requires explicit session selection and appropriate isolation before real multi-project usage. Verify boundaries, disconnect/clear behavior and permissions.
- Check redaction across all boundaries (including bridge, logs, copied reports and MCP). A heuristic finding is not proof of a live credential; no findings is not proof of security.
- Local capture does not guarantee privacy if a hosted coding agent receives context. Use synthetic or explicitly approved sanitized data; never send private page data or credentials to external models. Document the end-to-end data flow accurately.
- Keep read-only behavior and authorized development-origin limits intact. Active checks remain subject to their separate release gate. Do not bypass failed checks.

## Capture publishable proof
- Use a dedicated browser profile with the synthetic fixture only; tidy the window, use readable zoom, hide unrelated tabs and notifications.
- Screenshot A (Before): a reproducible failure and the test task.
- Screenshot B (Inspect): actual grouped errors, related request, sanitized evidence and agent diagnosis.
- Screenshot C (After): repeat the same action and show the verified result. Distinguish replay from live browser proof.
- Optional short screen recording (30–60s). Use an uncluttered 1:1 or 4:5 crop, simple large sans-serif heading, and consistent Nicholas James personal-brand colors. Keep original screenshots intact and make annotated copies.
- Inspect every frame for private URLs, account names, tokens, emails, sensitive data and paths. Use synthetic data; crop/redact before sharing. Do not present mockups as working product.
- Caption: what was implemented, how it was verified, actual measured result if available, and remaining limitations. Do not claim a measured saving without a comparable baseline.

## Evidence ledger
For every milestone record date, version/commit, intended behavior, fixture, command/results, actual outcome, security review, unverified items and safe screenshot/video filenames. Keep proof in fixtures/proofs/; create Proof-of-Work/ for sanitized shareable exports as needed. Do not commit real page captures. Update TODO only after proof.

## Next move
Complete the current Chromium MV3 extension milestone, verify the live fixture workflow and regression check, then publish a verified demonstration. Refer to AGENTS.md, Docs/Testing-and-Release.md, Docs/Security-and-Privacy.md, Docs/Decisions.md and TODO.md.
