// Observed exposure rules: public entry point. See Docs/Security-Checks.md.
// Rule implementations live in ./security/.

import { maskSecret } from "./redact.js";
import { scanResponseBodyText } from "./security/body.js";
import { isLoopbackUrl } from "./security/common.js";
import { scanResponseHeaders } from "./security/headers.js";
import type { ResponseScanInput, SecurityFinding, SecurityScanContext, Severity } from "./types.js";

export { isLoopbackUrl } from "./security/common.js";
export { scanText, scanUrlForSecrets } from "./security/secrets.js";
export { scanTransport } from "./security/transport.js";

/** Scan an HTTP response (headers + body) for observed exposure rules. */
export function scanResponse(input: ResponseScanInput): SecurityFinding[] {
  const out: SecurityFinding[] = [];
  let origin = "";
  try {
    origin = new URL(input.url).origin;
  } catch {
    origin = input.url;
  }
  const isLoopback = input.isLoopback ?? isLoopbackUrl(input.url);
  const ctx: SecurityScanContext = {
    sessionId: input.sessionId,
    url: input.url,
    origin,
    location: "response-body",
    requestMethod: input.method,
    isLoopback,
    ts: input.ts,
    salt: input.salt,
  };
  if (input.headers) scanResponseHeaders(input.headers, input.url, input.bodyText, input.contentType, ctx, out);
  if (input.bodyText) scanResponseBodyText(input.bodyText, ctx, out);
  return out;
}

/** Aggregate finding counts by severity. */
export function countFindings(findings: SecurityFinding[]): Record<Severity, number> {
  const counts: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const f of findings) counts[f.severity] += 1;
  return counts;
}

export const FINDING_SEVERITY_ORDER: Severity[] = ["critical", "high", "medium", "low", "info"];

export { maskSecret };
