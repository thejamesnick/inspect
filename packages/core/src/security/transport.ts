// Transport rules: mixed content and plain HTTP.

import type { SecurityFinding } from "../types.js";
import { buildFinding, ctxFromScan, isLoopbackUrl } from "./common.js";

/** Transport checks observed from page + request URLs (mixed content / plain HTTP to non-loopback). */
export function scanTransport(input: {
  sessionId: string;
  pageUrl: string;
  requestUrl: string;
  ts: string;
  salt?: string;
}): SecurityFinding[] {
  const out: SecurityFinding[] = [];
  let page: URL;
  let req: URL;
  try {
    page = new URL(input.pageUrl);
    req = new URL(input.requestUrl);
  } catch {
    return out;
  }
  const ctxBase = {
    sessionId: input.sessionId,
    url: input.requestUrl,
    origin: req.origin,
    location: "request-url" as const,
    ts: input.ts,
    salt: input.salt,
  };
  if (page.protocol === "https:" && req.protocol === "http:" && !isLoopbackUrl(input.requestUrl)) {
    out.push(
      buildFinding(
        {
          ruleId: "transport.mixed-content",
          title: "HTTP request from an HTTPS page (mixed content)",
          category: "transport",
          severity: "high",
          confidence: "certain",
          description: "An HTTPS page loaded an insecure HTTP resource/request.",
          remediation: "Serve all subresources over HTTPS.",
        },
        ctxFromScan(ctxBase),
        { maskedEvidence: `https page → ${req.protocol}//${req.host}${req.pathname}`, hashInput: `mixed|${input.requestUrl}` },
      ),
    );
  }
  if (page.protocol === "https:" && req.protocol === "ws:") {
    out.push(
      buildFinding(
        {
          ruleId: "transport.mixed-content",
          title: "Insecure WebSocket from an HTTPS page (mixed content)",
          category: "transport",
          severity: "high",
          confidence: "certain",
          description: "An HTTPS page opened an insecure ws:// connection.",
          remediation: "Use wss:// for WebSockets on HTTPS pages.",
        },
        ctxFromScan(ctxBase),
        { maskedEvidence: `https page → ws://${req.host}${req.pathname}`, hashInput: `mixed-ws|${input.requestUrl}` },
      ),
    );
  }
  if (page.protocol === "http:" && !isLoopbackUrl(input.pageUrl) && req.origin === page.origin) {
    out.push(
      buildFinding(
        {
          ruleId: "transport.plain-http",
          title: "Page served over plain HTTP",
          category: "transport",
          severity: "medium",
          confidence: "likely",
          description: "A non-localhost page is served over unencrypted HTTP in an authenticated context.",
          remediation: "Serve the app over HTTPS and redirect HTTP to HTTPS.",
        },
        ctxFromScan({ ...ctxBase, url: input.pageUrl, origin: page.origin, location: "other" }),
        { maskedEvidence: `http://${page.host}${page.pathname}`, hashInput: `plain-http|${page.origin}` },
      ),
    );
  }
  return out;
}
