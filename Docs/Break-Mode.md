# Break Mode — Controlled Failure Testing

**Status:** accepted feature direction, follow-on after the verified live debugging loop and safety gates. Not implemented. Initially a development-only feature for Nicholas's own disposable test apps. No external intrusion or production mutation.

## Why

Inspect currently observes failures that happen naturally. Break mode adds deliberate, repeatable resilience tests: simulate adverse conditions in a safe environment, capture evidence, find gaps, fix and verify. A passing test is evidence for only the scenario tested, not a guarantee the application is secure.

## Experience

1. Choose an explicitly enabled localhost test fixture or isolated staging environment owned and authorized by the developer. Start with disposable data and a dedicated browser profile.
2. Select a clearly described test scenario and preview exactly what will be simulated. No actions on production or third-party origins; require explicit confirmation for a selected run.
3. Run one bounded scenario. Inspect collects sanitized network and error evidence, expected versus observed behavior, a run ID, timestamps and affected test path.
4. The coding agent reads the report and proposes a fix. The developer reviews the patch; rerun the identical scenario and ordinary happy path, compare results, record pass/fail and remaining limitations.
5. Stop or reset at any time; restore the isolated environment. No persistent interception, automatic retry storms or leaked data.

## Initial scenario catalog (proposed)

| Scenario | Safe method | Expected check |
| --- | --- | --- |
| Slow/unavailable network | Simulate latency/offline in the disposable test browser | Loading states, timeout, retry behavior and recovery |
| Unexpected server response | Mock a 4xx/5xx or malformed response inside the fixture/test harness | Meaningful user error, no crash or corrupted state |
| Missing/invalid input | Synthetic fixture form inputs, validation test only | Rejected safely, helpful feedback, no real writes |
| Expired session / permission | Dedicated test account or mocked auth response in the fixture | Access denied, controlled recovery, no unintended disclosure |
| Repeat action / stale state | Simulated or test-only actions with synthetic data | Idempotency/clear retry UX; no real charges or duplicate live requests |
| Regression | Repeat the recorded trigger and baseline success path | Reproduce original failure, then verify intended outcome after fix |

No arbitrary exploit generation, credential guessing, website scanning, production mutation, weakening authentication or unlimited traffic. Existing observed exposure checks and allowlisted GET/HEAD probes are separate. Do not promote the exploratory API Workbench or change existing read-only defaults.

## Implementation and evidence

- A bounded scenario runner separate from page capture; fixed local fixtures/mocks or an isolated browser harness. Never add a universal arbitrary request/replay primitive. For first proof, use local mock response/simulation only; staging expansion requires separate scope and safety review.
- Explicit per-run authorization, clear origin and scenario, timeout/stop controls, bounded counts, cleanup, test origin validation and no external network. Verify mock failures cannot escape the fixture.
- Mark resulting events as simulated with scenario/run IDs; show baseline, expected, observed, severity, result, sanitized evidence, reproducibility steps and the measured regression check.
- UI: a separate Break tab or action in the React extension when implemented; preview, running, stopped, result and cleanup states. MCP initially exposes read-only results, not unrestricted test execution. Any future agent-initiated tests require the same explicit scope and controls.
- Tests: positive and negative scenario tests, non-authorized/production origin refused before action, no cross-origin traffic, no actual state mutation on real apps, stop/reset/recovery, redaction before each boundary, and replay determinism.
- Release gate: run the same benign failure twice on the synthetic localhost fixture; verify it exposes the expected defect and produces a useful report, fix the source and rerun the same case plus normal behavior. Record exact results, safety evidence and a safe before/after demonstration. No claim of broader security coverage.

See [Tech-Stack-and-Engineering-Plan.md](Tech-Stack-and-Engineering-Plan.md), [Security-and-Privacy.md](Security-and-Privacy.md), [Testing-and-Release.md](Testing-and-Release.md), and [../TODO.md](../TODO.md).
