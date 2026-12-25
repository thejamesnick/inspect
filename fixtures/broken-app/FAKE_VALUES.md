# Fixture fake values (NOT real credentials)

Every secret-shaped value below is deliberately fake, test-only and non-functional. Never replace them with real credentials.

| Value | Where | Purpose |
| --- | --- | --- |
| `sk_live_TESTONLYfixtureKey0001` | `public/index.html` inline script | Stripe-live-secret-shaped positive fixture → must be flagged masked |
| `pk_live_TESTONLYpublishable000` | `public/index.html` inline script | Publishable key → must NOT be flagged |
| `f3a9c2e1b7d84f60a1c2e3d4b5a69788` | `public/app.js` `apiKey` assignment | Generic high-entropy assignment positive |
| `AKIAIOSFODNN7EXAMPLE` | `public/app.js` `awsExample` | AWS documentation example → must NOT be flagged |
| `$2b$12$fixture…` | `/api/profile` `password_hash` | Sensitive JSON field positive (scanning rule) |
| `fixture-token-not-real` | `/api/me` Bearer check | Auth-required endpoint for API tests |
| `inspect-fixture-not-a-real-key-0000` | `/.env` endpoint | Dummy value for exposure path probe tests |

If a test detects any of these raw values in Inspect output/logs where masking is expected, the test fails.
