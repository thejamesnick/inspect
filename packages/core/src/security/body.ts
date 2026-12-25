// Response body rules: sensitive JSON fields, verbose errors, served config files, source maps.

import { shortHash } from "../hash.js";
import { scrubKnownSecrets } from "../redact.js";
import type { SecurityFinding, SecurityScanContext } from "../types.js";
import { buildFinding, ctxFromScan, lineColumnAt } from "./common.js";
import { scanText } from "./secrets.js";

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

export function scanResponseBodyText(text: string, ctx: SecurityScanContext, out: SecurityFinding[]): void {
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
