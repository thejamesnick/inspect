// Secret-shaped value detection in delivered text. See Docs/Security-Checks.md.

import { decodeBase64Url } from "../hash.js";
import { isPlaceholderValue, looksHighEntropy, maskSecret, scrubKnownSecrets } from "../redact.js";
import type { Confidence, SecurityFinding, SecurityScanContext, Severity } from "../types.js";
import { buildFinding, ctxFromScan, lineColumnAt } from "./common.js";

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

/** Scan a URL string (request URL & query) for embedded secrets/credentials. */
export function scanUrlForSecrets(rawUrl: string, ctx: SecurityScanContext): SecurityFinding[] {
  const findings = scanText(rawUrl, { ...ctx, location: "request-url" });
  return findings;
}
