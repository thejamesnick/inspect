// Response header, cookie and CORS rules.

import type { Confidence, SecurityCategory, SecurityFinding, SecurityScanContext, Severity } from "../types.js";
import { buildFinding, ctxFromScan } from "./common.js";

interface HeaderRuleSpec {
  ruleId: string;
  title: string;
  severity: Severity;
  confidence: Confidence;
  description: string;
  remediation: string;
  category: SecurityCategory;
  check: (h: Record<string, string | string[]>, url: string, text: string | undefined) => boolean;
  evidence: (h: Record<string, string | string[]>) => string;
}

function headerStr(h: Record<string, string | string[]>, name: string): string | undefined {
  const v = h[name];
  if (v === undefined) return undefined;
  return Array.isArray(v) ? v.join(", ") : String(v);
}

function isHttps(url: string): boolean {
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
}

function looksLikeHtml(contentType: string | undefined, text: string | undefined): boolean {
  if (contentType && /text\/html/i.test(contentType)) return true;
  return !!text && /^\s*(?:<!doctype html|<html)/i.test(text);
}

const HEADER_RULES: HeaderRuleSpec[] = [
  {
    ruleId: "headers.missing-csp",
    title: "No Content-Security-Policy on page response",
    severity: "medium",
    confidence: "certain",
    description: "Without a Content-Security-Policy the browser has no restriction on script sources or inline scripts.",
    remediation: "Send a restrictive Content-Security-Policy header from the server.",
    category: "headers",
    check: (h, _u, text) => !headerStr(h, "content-security-policy") && looksLikeHtml(headerStr(h, "content-type"), text),
    evidence: () => "response has no Content-Security-Policy header",
  },
  {
    ruleId: "headers.missing-hsts",
    title: "No Strict-Transport-Security on HTTPS response",
    severity: "low",
    confidence: "certain",
    description: "Without HSTS the first visit can be downgraded to plain HTTP.",
    remediation: "Send Strict-Transport-Security with an appropriate max-age on HTTPS responses.",
    category: "headers",
    check: (h, u) => isHttps(u) && !headerStr(h, "strict-transport-security"),
    evidence: () => "response has no Strict-Transport-Security header",
  },
  {
    ruleId: "headers.missing-xcto",
    title: "No X-Content-Type-Options: nosniff",
    severity: "low",
    confidence: "certain",
    description: "Browsers may sniff content types when nosniff is missing.",
    remediation: "Send X-Content-Type-Options: nosniff.",
    category: "headers",
    check: (h) => !/nosniff/i.test(headerStr(h, "x-content-type-options") ?? ""),
    evidence: () => "response has no X-Content-Type-Options: nosniff header",
  },
  {
    ruleId: "headers.missing-frame-protection",
    title: "Page can be framed (no frame protection)",
    severity: "medium",
    confidence: "certain",
    description: "Neither X-Frame-Options nor a CSP frame-ancestors directive is set, so the page can be embedded in iframes (clickjacking risk).",
    remediation: "Send X-Frame-Options: DENY (or SAMEORIGIN) and/or CSP frame-ancestors.",
    category: "headers",
    check: (h, _u, text) => looksLikeHtml(headerStr(h, "content-type"), text) && !headerStr(h, "x-frame-options") && !/frame-ancestors/i.test(headerStr(h, "content-security-policy") ?? ""),
    evidence: () => "no X-Frame-Options and no CSP frame-ancestors",
  },
  {
    ruleId: "headers.missing-referrer-policy",
    title: "No Referrer-Policy header",
    severity: "low",
    confidence: "certain",
    description: "Without Referrer-Policy, full URLs may leak to other origins via the Referer header.",
    remediation: "Send Referrer-Policy: strict-origin-when-cross-origin (or stricter).",
    category: "headers",
    check: (h) => !headerStr(h, "referrer-policy"),
    evidence: () => "response has no Referrer-Policy header",
  },
  {
    ruleId: "headers.missing-permissions-policy",
    title: "No Permissions-Policy header",
    severity: "info",
    confidence: "certain",
    description: "Without Permissions-Policy, powerful browser features keep their defaults for embedded content.",
    remediation: "Send a Permissions-Policy disabling features the app does not use.",
    category: "headers",
    check: (h) => !headerStr(h, "permissions-policy"),
    evidence: () => "response has no Permissions-Policy header",
  },
];

export function scanResponseHeaders(headers: Record<string, string | string[]>, url: string, bodyText: string | undefined, contentType: string | undefined, ctx: SecurityScanContext, out: SecurityFinding[]): void {
  const h: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(headers)) h[k.toLowerCase()] = v;

  // CORS misconfiguration (observed)
  const acao = headerStr(h, "access-control-allow-origin");
  const acac = (headerStr(h, "access-control-allow-credentials") ?? "").toLowerCase();
  if (acao !== undefined && acao.trim() === "*" && acac === "true") {
    out.push(
      buildFinding(
        {
          ruleId: "headers.dangerous-cors",
          title: "CORS allows any origin with credentials",
          category: "cors",
          severity: "medium",
          confidence: "certain",
          description: "Access-Control-Allow-Origin: * combined with Allow-Credentials: true indicates an overly permissive CORS design.",
          remediation: "Allowlist trusted origins explicitly; never combine wildcard origin with credentials.",
        },
        ctxFromScan(ctx),
        { maskedEvidence: "Access-Control-Allow-Origin: * · Access-Control-Allow-Credentials: true", hashInput: `cors|${url}` },
      ),
    );
  }

  // Session-cookie flags
  const rawCookies = h["set-cookie"];
  const cookies = rawCookies === undefined ? [] : Array.isArray(rawCookies) ? rawCookies : [String(rawCookies)];
  for (const c of cookies) {
    const parts = String(c).split(";");
    const first = parts[0] ?? "";
    const eq = first.indexOf("=");
    const name = (eq > 0 ? first.slice(0, eq) : first).trim();
    if (!/(session|sid|token|auth|jwt|connect\.sid)/i.test(name)) continue;
    const lower = parts.slice(1).map((p) => p.trim().toLowerCase());
    const missing: string[] = [];
    if (isHttps(url) && !lower.some((p) => p === "secure" || p.startsWith("secure="))) missing.push("Secure");
    if (!lower.includes("httponly")) missing.push("HttpOnly");
    if (!lower.some((p) => p.startsWith("samesite"))) missing.push("SameSite");
    if (!missing.length) continue;
    out.push(
      buildFinding(
        {
          ruleId: "cookies.insecure-session-cookie",
          title: "Session cookie missing security flags",
          category: "cookies",
          severity: "medium",
          confidence: "certain",
          description: `A session-like cookie (${name}) is set without ${missing.join(", ")}.`,
          remediation: "Set Secure, HttpOnly and SameSite on session cookies.",
        },
        ctxFromScan({ ...ctx, location: "cookie", field: `Set-Cookie: ${name}` }),
        {
          maskedEvidence: `cookie "${name}" missing flags: ${missing.join(", ")}`,
          hashInput: `cookie|${name}|${missing.join(",")}|${url}`,
        },
      ),
    );
  }

  // Server version disclosure
  const server = headerStr(h, "server");
  const poweredBy = headerStr(h, "x-powered-by");
  if ((server && /\d+\.\d+/.test(server)) || poweredBy) {
    const ev = poweredBy ? `X-Powered-By: ${poweredBy}` : `Server: ${server}`;
    out.push(
      buildFinding(
        {
          ruleId: "disclosure.server-version",
          title: "Server software/version disclosed in response headers",
          category: "information-disclosure",
          severity: "info",
          confidence: "certain",
          description: "Response headers reveal server software or version details.",
          remediation: "Disable the Server version / X-Powered-By headers.",
        },
        ctxFromScan({ ...ctx, location: "header" }),
        { maskedEvidence: ev.slice(0, 120), hashInput: `server|${ev}` },
      ),
    );
  }

  // Header hygiene rules skipped on loopback by default.
  if (ctx.isLoopback !== true) {
    for (const rule of HEADER_RULES) {
      if (!rule.check(h, url, bodyText)) continue;
      out.push(
        buildFinding(
          {
            ruleId: rule.ruleId,
            title: rule.title,
            category: rule.category,
            severity: rule.severity,
            confidence: rule.confidence,
            description: rule.description,
            remediation: rule.remediation,
          },
          ctxFromScan({ ...ctx, location: "header" }),
          { maskedEvidence: rule.evidence(h), hashInput: `${rule.ruleId}|${url}` },
        ),
      );
    }
  }
}
