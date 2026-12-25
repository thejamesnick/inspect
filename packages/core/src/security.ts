// Observed exposure rules. See Docs/Security-Checks.md.
// Invariant: raw secret values never appear in a returned finding.

import { decodeBase64Url, shortHash } from "./hash.js";
import { isPlaceholderValue, looksHighEntropy, maskSecret, scrubKnownSecrets } from "./redact.js";
import type {
  Confidence,
  FindingWhere,
  ResponseScanInput,
  SecurityCategory,
  SecurityFinding,
  SecurityScanContext,
  Severity,
} from "./types.js";

export function isLoopbackUrl(raw: string): boolean {
  try {
    const h = new URL(raw).hostname.toLowerCase();
    return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]" || h.endsWith(".localhost");
  } catch {
    return false;
  }
}

function lineColumnAt(text: string, index: number): { line: number; column: number } {
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, column: index - lineStart + 1 };
}

interface FindingParts {
  maskedEvidence: string;
  hashInput: string;
  valueLength?: number;
  line?: number;
  column?: number;
  field?: string;
  whereLocation?: FindingWhere["location"];
  confidence?: Confidence;
  severity?: Severity;
}

interface RuleMeta {
  ruleId: string;
  title: string;
  category: SecurityCategory;
  severity: Severity;
  confidence: Confidence;
  description: string;
  remediation: string;
}

function buildFinding(meta: RuleMeta, ctx: Pick<SecurityScanContext, "sessionId" | "url" | "origin" | "location" | "field" | "requestMethod" | "ts" | "salt">, parts: FindingParts): SecurityFinding {
  const evidenceHash = shortHash(`${ctx.salt ?? ""}|${parts.hashInput}`, 16);
  const field = parts.field ?? ctx.field;
  const where: FindingWhere = {
    url: ctx.url,
    origin: ctx.origin,
    line: parts.line,
    column: parts.column,
    location: parts.whereLocation ?? ctx.location,
    field,
    requestMethod: ctx.requestMethod,
  };
  const dedupeKey = [meta.ruleId, ctx.url, where.location, field ?? "", evidenceHash].join("|");
  const id = `f${shortHash(dedupeKey, 12)}`;
  return {
    id,
    sessionId: ctx.sessionId,
    ruleId: meta.ruleId,
    title: meta.title,
    category: meta.category,
    severity: parts.severity ?? meta.severity,
    confidence: parts.confidence ?? meta.confidence,
    mode: "observed",
    where,
    maskedEvidence: parts.maskedEvidence,
    evidenceHash,
    valueLength: parts.valueLength,
    description: meta.description,
    remediation: meta.remediation,
    affectsOrigin: ctx.origin,
    ts: ctx.ts,
  };
}

function ctxFromScan(ctx: SecurityScanContext): Pick<SecurityScanContext, "sessionId" | "url" | "origin" | "location" | "field" | "requestMethod" | "ts" | "salt"> {
  return {
    sessionId: ctx.sessionId,
    url: ctx.url,
    origin: ctx.origin,
    location: ctx.location,
    field: ctx.field,
    requestMethod: ctx.requestMethod,
    ts: ctx.ts,
    salt: ctx.salt,
  };
}

// ---------- Secret pattern rules ----------

interface SecretMatch {
  ruleId: string;
  start: number;
  end: number;
  value: string; // raw value used only for hashing right here; never returned
  maskedEvidence: string;
  title: string;
  severity: Severity;
  confidence: Confidence;
  description: string;
  remediation: string;
  priority: number;
}

const REMEDIATE_SECRET = "Rotate the secret first, then remove it from anything delivered to the client and keep it server-side.";
const REMEDIATE_TOKEN = "Revoke/rotate this token with the provider, then remove it from client-delivered content.";

interface PatternRule {
  ruleId: string;
  title: string;
  severity: Severity;
  confidence: Confidence;
  description: string;
  remediation: string;
  priority: number;
  regex: RegExp;
  /** Which capture group (default 0) is the secret value; used for hashing/masking/position. */
  valueGroup?: number;
  validate?: (value: string, match: RegExpExecArray) => boolean;
  mask?: (value: string, match: RegExpExecArray) => string;
  evidence?: (value: string, match: RegExpExecArray) => string;
}

const SECRET_PATTERN_RULES: PatternRule[] = [
  {
    ruleId: "secret.pem-private-key",
    title: "Private key block in delivered content",
    severity: "critical",
    confidence: "certain",
    description: "A PEM private key block is present in client-delivered content. Whoever loads the page can use it.",
    remediation: REMEDIATE_SECRET,
    priority: 100,
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/g,
    mask: () => "-----BEGIN PRIVATE KEY----- ••••",
    evidence: () => "-----BEGIN PRIVATE KEY----- (block redacted)",
  },
  {
    ruleId: "secret.stripe-live-secret",
    title: "Stripe live secret key in delivered content",
    severity: "critical",
    confidence: "certain",
    description: "A live Stripe secret key can create charges and read account data.",
    remediation: "Roll the key in the Stripe dashboard, remove it from client code, and keep secret keys server-side only.",
    priority: 90,
    regex: /\b(?:sk|rk)_live_[0-9a-zA-Z]{16,}\b/g,
    validate: (v) => !isPlaceholderValue(v),
  },
  {
    ruleId: "secret.aws-access-key-id",
    title: "AWS access key ID in delivered content",
    severity: "critical",
    confidence: "likely",
    description: "An AWS access key ID is exposed to the client. Combined with its secret key it grants cloud account access.",
    remediation: REMEDIATE_SECRET,
    priority: 85,
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    validate: (v) => !/EXAMPLE$/i.test(v) && !isPlaceholderValue(v),
  },
  {
    ruleId: "secret.aws-secret-access-key",
    title: "AWS secret access key in delivered content",
    severity: "critical",
    confidence: "possible",
    description: "A value shaped like an AWS secret access key appears beside an AWS secret-key label.",
    remediation: REMEDIATE_SECRET,
    priority: 84,
    regex: /(?:aws_secret_access_key|awsSecretAccessKey|AWS_SECRET_ACCESS_KEY)["']?\s*[:=]\s*["']?([A-Za-z0-9/+=]{40})["']?/g,
    valueGroup: 1,
    validate: (v) => looksHighEntropy(v, 40) && !isPlaceholderValue(v),
  },
  {
    ruleId: "secret.github-token",
    title: "GitHub token in delivered content",
    severity: "critical",
    confidence: "likely",
    description: "A GitHub personal access token is exposed to the client.",
    remediation: REMEDIATE_TOKEN,
    priority: 88,
    regex: /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/g,
    validate: (v) => !isPlaceholderValue(v),
  },
  {
    ruleId: "secret.slack-token",
    title: "Slack token in delivered content",
    severity: "critical",
    confidence: "likely",
    description: "A Slack API token is exposed to the client.",
    remediation: REMEDIATE_TOKEN,
    priority: 87,
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    validate: (v) => !isPlaceholderValue(v),
  },
  {
    ruleId: "secret.openai-style",
    title: "Provider API secret key in delivered content",
    severity: "critical",
    confidence: "likely",
    description: "An API secret key (sk-…) is exposed to the client.",
    remediation: REMEDIATE_TOKEN,
    priority: 86,
    regex: /\bsk-(?!live_|test_)(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/g,
    validate: (v) => !isPlaceholderValue(v),
  },
  {
    ruleId: "secret.connection-string",
    title: "Database/queue connection string with credentials in delivered content",
    severity: "high",
    confidence: "likely",
    description: "A connection string containing a password is exposed to the client.",
    remediation: REMEDIATE_SECRET,
    priority: 80,
    regex: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/([^:\s/@"']+):([^@\s/"']+)@([^\s"'`]+)/gi,
    valueGroup: 2,
    mask: (_v, m) => `${m[0]!.split("://")[0]}://${m[1]}••••@${m[3]!.split("/")[0]}`,
    evidence: (_v, m) => `${m[0]!.split("://")[0]}://${m[1]}:••••@${m[3]!.split("/")[0]}`,
    validate: (v) => v.length >= 4 && !isPlaceholderValue(v),
  },
  {
    ruleId: "secret.jwt-sensitive",
    title: "JWT with elevated role claims in delivered content",
    severity: "high",
    confidence: "possible",
    description: "A JWT exposed to the client carries privileged role claims.",
    remediation: REMEDIATE_TOKEN,
    priority: 75,
    regex: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    validate: (v) => {
      const payload = decodeBase64Url(v.split(".")[1] ?? "");
      if (!payload) return false;
      try {
        const json = JSON.parse(payload) as Record<string, unknown>;
        const role = String(json["role"] ?? "").toLowerCase();
        if (role === "service_role") return true;
        return ["admin", "internal", "superuser"].includes(role);
      } catch {
        return false;
      }
    },
  },
  {
    ruleId: "secret.basic-auth-url",
    title: "URL with embedded credentials",
    severity: "medium",
    confidence: "certain",
    description: "A URL with a username and password is present in client-delivered content.",
    remediation: "Remove the credentials from the URL and rotate the password.",
    priority: 70,
    regex: /\bhttps?:\/\/([^:\s/@"'`]+):([^@\s/"'`]+)@([^\s"'`]+)/g,
    valueGroup: 2,
    mask: (_v, m) => `https://${m[1]}••••@${m[3]!.split("/")[0]}`,
    evidence: (_v, m) => `https://${m[1]}:••••@${m[3]!.split("/")[0]}`,
    validate: (v) => v.length >= 3 && !isPlaceholderValue(v),
  },
  {
    ruleId: "secret.generic-assignment",
    title: "Hard-coded secret-like value in source",
    severity: "high",
    confidence: "possible",
    description: "A high-entropy value is assigned to a secret-looking name in client code.",
    remediation: "If this is a real credential, rotate it and move it server-side. If it is not, rename or replace with a placeholder.",
    priority: 40,
    regex: /\b(?:api[_-]?key|apikey|secret(?:[_-]?key)?|access[_-]?token|auth[_-]?token|token|client[_-]?secret|private[_-]?key|password|passwd|pwd|service[_-]?role[_-]?key)\b["']?\s*[:=]\s*["'`]([A-Za-z0-9_\-./+=]{24,})["'`]/gi,
    valueGroup: 1,
    validate: (v) => looksHighEntropy(v, 24) && !isPlaceholderValue(v),
  },
];

function collectSecretMatches(text: string): SecretMatch[] {
  const all: SecretMatch[] = [];
  for (const rule of SECRET_PATTERN_RULES) {
    const re = new RegExp(rule.regex.source, rule.regex.flags.includes("g") ? rule.regex.flags : `${rule.regex.flags}g`);
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex++;
        continue;
      }
      const groupIdx = rule.valueGroup ?? 0;
      const value = m[groupIdx];
      if (value === undefined) continue;
      if (rule.validate && !rule.validate(value, m)) continue;
      // position of the secret value within the full match
      const rel = groupIdx === 0 ? 0 : Math.max(0, m[0].indexOf(value));
      const start = m.index + rel;
      const end = start + value.length;
      let maskedEvidence: string;
      if (rule.evidence) {
        maskedEvidence = scrubKnownSecrets(rule.evidence(value, m));
      } else if (rule.mask) {
        maskedEvidence = rule.mask(value, m);
      } else {
        maskedEvidence = maskSecret(value);
      }
      all.push({
        ruleId: rule.ruleId,
        start,
        end,
        value,
        maskedEvidence,
        title: rule.title,
        severity: rule.severity,
        confidence: rule.confidence,
        description: rule.description,
        remediation: rule.remediation,
        priority: rule.priority,
      });
    }
  }
  // Deduplicate by ruleId + value position; drop weaker overlaps.
  all.sort((a, b) => b.priority - a.priority || a.start - b.start || b.end - a.end);
  const accepted: SecretMatch[] = [];
  const seen = new Set<string>();
  for (const cand of all) {
    const key = `${cand.ruleId}|${cand.start}|${cand.end}`;
    if (seen.has(key)) continue;
    if (accepted.some((a) => cand.start < a.end && a.start < cand.end)) continue;
    seen.add(key);
    accepted.push(cand);
  }
  return accepted.sort((a, b) => a.start - b.start);
}

/** Scan free text for secret-shaped values. Raw values never leave this function. */
export function scanText(text: string, ctx: SecurityScanContext): SecurityFinding[] {
  if (!text) return [];
  const findings: SecurityFinding[] = [];
  for (const m of collectSecretMatches(text)) {
    const pos = lineColumnAt(text, m.start);
    findings.push(
      buildFinding(
        {
          ruleId: m.ruleId,
          title: m.title,
          category: "secret-exposure",
          severity: m.severity,
          confidence: m.confidence,
          description: m.description,
          remediation: m.remediation,
        },
        ctxFromScan(ctx),
        {
          maskedEvidence: m.maskedEvidence,
          hashInput: `${m.ruleId}|${m.value}`,
          valueLength: m.value.length,
          line: pos.line,
          column: pos.column,
        },
      ),
    );
  }
  return findings;
}

// ---------- Response body + header rules ----------

const SENSITIVE_FIELD_DISPLAY = new Map<string, { label: string; critical: boolean }>();
for (const k of ["password", "passwd", "passwordhash", "passhash", "secret", "privatekey", "creditcard", "cvv", "ssn", "secretkey", "clientsecret"]) {
  SENSITIVE_FIELD_DISPLAY.set(k, { label: k, critical: true });
}
for (const k of ["apikey", "accesstoken", "refreshtoken", "sessiontoken", "authtoken", "secretaccesskey"]) {
  SENSITIVE_FIELD_DISPLAY.set(k, { label: k, critical: false });
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, "");
}

function walkJsonForSensitiveFields(root: unknown, text: string, ctx: SecurityScanContext, out: SecurityFinding[]): void {
  const seen = new Set<string>();
  let visited = 0;
  const visit = (node: unknown, depth: number): void => {
    if (visited > 2000 || depth > 8 || out.length >= 20) return;
    visited++;
    if (Array.isArray(node)) {
      for (const item of node.slice(0, 10)) visit(item, depth + 1);
      return;
    }
    if (node && typeof node === "object") {
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        const norm = normalizeKey(k);
        const spec = SENSITIVE_FIELD_DISPLAY.get(norm);
        const hasValue = v !== null && v !== undefined && v !== "";
        if (spec && hasValue && (typeof v === "string" || typeof v === "number" || typeof v === "boolean")) {
          const dedupe = `${norm}|${typeof v}`;
          if (!seen.has(dedupe)) {
            seen.add(dedupe);
            const rawStr = String(v);
            const idx = text.indexOf(`"${k}"`);
            const pos = idx >= 0 ? lineColumnAt(text, idx) : { line: undefined, column: undefined };
            const finding = buildFinding(
              {
                ruleId: "disclosure.sensitive-json-field",
                title: "Sensitive field returned in API response",
                category: "information-disclosure",
                severity: spec.critical ? "critical" : "high",
                confidence: "certain",
                description: `The response includes a sensitive field (${k}). Returning it to the client exposes it to anyone who can call this endpoint.`,
                remediation: "Remove the field from the API response (serializer allowlist) and rotate the exposed data if it is a credential.",
              },
              ctxFromScan({ ...ctx, location: "response-body", field: k }),
              {
                maskedEvidence: `"${k}": •••• (redacted${typeof v === "string" ? `, length ${rawStr.length}` : ""})`,
                hashInput: `sensitive-field|${norm}|${rawStr}`,
                valueLength: rawStr.length,
                ...(pos.line !== undefined ? { line: pos.line, column: pos.column } : {}),
              },
            );
            out.push(finding);
          }
        } else if (!spec) {
          visit(v, depth + 1);
        }
      }
    }
  };
  visit(root, 0);
}

const VERBOSE_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /\bat\s+[A-Za-z0-9_$.<>]+\s+\([^)]*:\d+:\d+\)/, label: "stack trace frames" },
  { re: /Traceback \(most recent call last\)/, label: "Python traceback" },
  { re: /SQLSTATE\[[0-9A-Z]+\]/, label: "database error code" },
  { re: /You have an error in your SQL syntax/i, label: "SQL error" },
  { re: /(?:Warning:\s*)?(?:mysqli?|pg_query|sqlite)_?\w*\(/i, label: "database warning" },
  { re: /Cannot read propert(?:y|ies) of (?:undefined|null)/, label: "JavaScript error detail" },
  { re: /ORA-\d{5}/, label: "Oracle error code" },
];

function scanResponseBodyText(text: string, ctx: SecurityScanContext, out: SecurityFinding[]): void {
  if (!text) return;
  // JSON parse for sensitive fields + secrets
  const trimmed = text.trim();
  let parsed: unknown;
  let parsedOk = false;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      parsed = JSON.parse(trimmed);
      parsedOk = true;
    } catch {
      parsedOk = false;
    }
  }
  if (parsedOk) walkJsonForSensitiveFields(parsed, text, ctx, out);

  // secret patterns anywhere in body
  out.push(...scanText(text, ctx));

  // verbose stack trace in body (only when it's not the secret pattern matched text)
  for (const { re, label } of VERBOSE_PATTERNS) {
    const m = re.exec(text);
    if (!m) continue;
    const idx = m.index;
    const pos = lineColumnAt(text, idx);
    const snippet = scrubKnownSecrets(text.slice(idx, idx + 80).replace(/\s+/g, " ")).trim();
    out.push(
      buildFinding(
        {
          ruleId: "disclosure.verbose-stacktrace",
          title: "Verbose error details in response body",
          category: "information-disclosure",
          severity: "medium",
          confidence: "likely",
          description: `An error response contains ${label}, which exposes internal paths or implementation details.`,
          remediation: "Return a generic error body in production; log details server-side only.",
        },
        ctxFromScan(ctx),
        {
          maskedEvidence: snippet,
          hashInput: `verbose|${snippet}`,
          line: pos.line,
          column: pos.column,
        },
      ),
    );
    break;
  }

  // .env / .git config exposure
  if (/\[core\][\s\S]{0,400}repositoryformatversion/i.test(text)) {
    out.push(
      buildFinding(
        {
          ruleId: "disclosure.git-or-env-served",
          title: "Git repository config served to the client",
          category: "information-disclosure",
          severity: "high",
          confidence: "likely",
          description: "Content shaped like .git/config was served by the server, exposing repository metadata.",
          remediation: "Block dotfiles and .git paths at the web server / framework level.",
        },
        ctxFromScan(ctx),
        { maskedEvidence: "[core] repository config served", hashInput: `gitconfig|${shortHash(text, 16)}` },
      ),
    );
  } else {
    const envLines = text.split(/\r?\n/).filter((l) => /^[A-Z][A-Z0-9_]{2,}=.+/.test(l));
    if (envLines.length >= 2 && !/<html/i.test(text)) {
      out.push(
        buildFinding(
          {
            ruleId: "disclosure.git-or-env-served",
            title: "Environment file content served to the client",
            category: "information-disclosure",
            severity: "high",
            confidence: "likely",
            description: "Content shaped like a .env file (KEY=VALUE lines) was served by the server.",
            remediation: "Block .env files at the web server / build step and rotate any secrets it contained.",
          },
          ctxFromScan(ctx),
          {
            maskedEvidence: `env-style content: ${envLines.length} KEY=VALUE lines (values hidden)`,
            hashInput: `env|${shortHash(text, 16)}`,
            valueLength: text.length,
          },
        ),
      );
    }
  }

  // sourceMappingURL in non-loopback content
  const sm = /\/\/[#@]\s*sourceMappingURL=([^\s'"`]+)/.exec(text);
  if (sm && ctx.isLoopback !== true) {
    const idx = sm.index;
    const pos = lineColumnAt(text, idx);
    out.push(
      buildFinding(
        {
          ruleId: "disclosure.sourcemap-public",
          title: "Source map reference in production-delivered script",
          category: "information-disclosure",
          severity: "low",
          confidence: "likely",
          description: "A shipped script references a source map; if the .map file is public it reveals original source code.",
          remediation: "Do not serve source maps publicly in production (or restrict them to error-reporting tooling).",
        },
        ctxFromScan(ctx),
        {
          maskedEvidence: `sourceMappingURL=${sm[1]}`,
          hashInput: `sourcemap|${sm[1]}`,
          line: pos.line,
          column: pos.column,
        },
      ),
    );
  }
}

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

function scanResponseHeaders(headers: Record<string, string | string[]>, url: string, bodyText: string | undefined, contentType: string | undefined, ctx: SecurityScanContext, out: SecurityFinding[]): void {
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

/** Scan a URL string (request URL & query) for embedded secrets/credentials. */
export function scanUrlForSecrets(rawUrl: string, ctx: SecurityScanContext): SecurityFinding[] {
  const findings = scanText(rawUrl, { ...ctx, location: "request-url" });
  return findings;
}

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

/** Aggregate finding counts by severity. */
export function countFindings(findings: SecurityFinding[]): Record<Severity, number> {
  const counts: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const f of findings) counts[f.severity] += 1;
  return counts;
}

export const FINDING_SEVERITY_ORDER: Severity[] = ["critical", "high", "medium", "low", "info"];
const CONFIDENCE_ORDER: Record<Confidence, number> = { certain: 0, likely: 1, possible: 2 };

export { maskSecret };
