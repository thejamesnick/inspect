// Redaction and masking. Nothing in this module logs or retains raw secret values.
// See Docs/Security-and-Privacy.md.

import { shannonEntropy } from "./hash.js";

const BULLET = "•";

/** Header names whose values must never leave the page / be stored. */
const SENSITIVE_HEADER_RE =
  /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|api-key|apikey|.*(?:token|secret|password|passwd|session|credential).*)$/i;

export function isSensitiveHeaderName(name: string): boolean {
  return SENSITIVE_HEADER_RE.test(name.trim());
}

export function redactHeaderValue(name: string, value: string): string {
  if (!isSensitiveHeaderName(name)) return value.length > 512 ? `${value.slice(0, 512)}…` : value;
  if (name.toLowerCase() === "set-cookie") return `${BULLET.repeat(8)} (flags only)`;
  const scheme = /^(Bearer|Basic|Token|Digest|ApiKey)\s+/i.exec(value)?.[1];
  return scheme ? `${scheme} ${BULLET.repeat(4)}` : BULLET.repeat(6);
}

export function redactHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue;
    const raw = Array.isArray(v) ? v.join(", ") : String(v);
    out[k] = redactHeaderValue(k, raw);
  }
  return out;
}

/** Names of query parameters that are masked in displayed URLs. */
export const SENSITIVE_QUERY_KEYS = new Set([
  "token", "access_token", "refresh_token", "id_token", "key", "api_key", "apikey",
  "secret", "client_secret", "password", "passwd", "pwd", "auth", "authorization",
  "sig", "signature", "code", "session", "sessionid", "session_id", "jwt", "saml",
  "state", "nonce", "otp", "ticket",
]);

// `?key=value` / `&key=value` / `#key=value` for the keys above, wherever a URL appears in text.
const SENSITIVE_PAIR_RE = new RegExp(`([?&#;](?:${[...SENSITIVE_QUERY_KEYS].join("|")})=)[^&#\\s"'<>]+`, "gi");

function maskSensitivePairs(text: string): string {
  return text.replace(SENSITIVE_PAIR_RE, `$1${BULLET.repeat(4)}`);
}

/** Mask credentials in URLs: user:pass@host and sensitive query/fragment params. Never throws. */
export function redactUrl(raw: string): string {
  if (!raw) return raw;
  try {
    const u = new URL(raw);
    if (u.username || u.password) {
      u.username = u.username || "user";
      u.password = BULLET.repeat(4);
    }
    for (const key of u.searchParams.keys()) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) u.searchParams.set(key, BULLET.repeat(4));
    }
    // URL encodes bullets; decode the mask only.
    return maskSensitivePairs(u.toString().replaceAll(encodeURIComponent(BULLET.repeat(4)), BULLET.repeat(4)));
  } catch {
    return maskSensitivePairs(raw).replace(/\/\/([^:/@\s]+):([^@\s]+)@/g, `//$1:${BULLET.repeat(4)}@`);
  }
}

/** JS/JSON property names whose values are redacted in previews. */
const SENSITIVE_BODY_KEY_RE =
  /(?:pass(?:word|wd)?|pwd|secret|token|api[_-]?key|apikey|authorization|cookie|credential|private[_-]?key|session|jwt|ssn|credit[_-]?card|cvv|otp)/i;

export function isSensitiveBodyKey(key: string): boolean {
  return SENSITIVE_BODY_KEY_RE.test(key);
}

/** Scrub before cutting, so a secret straddling the cut is still recognised. */
function clipScrubbed(value: string): string {
  const out = scrubKnownSecrets(value);
  return out.length > 300 ? `${out.slice(0, 300)}…` : out;
}

/** Deep-redact a JSON-like value for safe previews. Bounded in depth/breadth/size. */
export function deepRedact(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[depth]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return clipScrubbed(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint" || typeof value === "symbol") return String(value);
  if (typeof value === "function") return "[function]";
  if (Array.isArray(value)) {
    const items = value.slice(0, 20).map((v) => deepRedact(v, depth + 1));
    if (value.length > 20) items.push(`… +${value.length - 20} more`);
    return items;
  }
  if (typeof value === "object") {
    if (value instanceof Error) {
      return { name: value.name, message: scrubKnownSecrets(String(value.message).slice(0, 300)), stack: "[stack]" };
    }
    const out: Record<string, unknown> = {};
    let n = 0;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (n++ > 40) {
        out["…"] = "more keys omitted";
        break;
      }
      out[k] = isSensitiveBodyKey(k) ? `${BULLET.repeat(6)} (redacted)` : deepRedact(v, depth + 1);
    }
    return out;
  }
  return String(value).slice(0, 100);
}

// Known secret shapes scrubbed from any preview string. Kept deliberately broad.
const SCRUB_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:sk|rk)_live_[A-Za-z0-9]{8,}\b/g,
  /\b(?:sk|rk)_test_[A-Za-z0-9]{8,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
];

/** Mask a known secret value. Keeps a short provider prefix and, for long values, the last 4.
 * Never reveals more than ~40% of the value. */
export function maskSecret(value: string): string {
  if (!value) return "";
  const knownPrefix = /^(?:sk_live_|sk_test_|rk_live_|rk_test_|pk_live_|pk_test_|sk-proj-|sk-svcacct-|sk-|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|xox[baprs]-|AKIA|ASIA|AIza)/.exec(value)?.[0] ?? "";
  let prefix = knownPrefix || value.slice(0, Math.min(4, Math.floor(value.length * 0.15)));
  if (prefix.length > 10) prefix = prefix.slice(0, 10);
  let suffix = value.length >= 16 ? value.slice(-4) : "";
  const maxVisible = Math.floor(value.length * 0.4);
  if (prefix.length + suffix.length > maxVisible) suffix = "";
  if (prefix.length > maxVisible) prefix = prefix.slice(0, Math.max(0, maxVisible));
  const middle = Math.max(4, Math.min(8, Math.max(1, value.length - prefix.length - suffix.length)));
  return `${prefix}${BULLET.repeat(middle)}${suffix}`;
}

/** Scrub occurrences of known secret shapes from arbitrary text (assist previews / belt-and-braces). */
export function scrubKnownSecrets(text: string): string {
  let out = text;
  for (const re of SCRUB_PATTERNS) {
    out = out.replace(re, (m) => maskSecret(m));
  }
  return maskSensitivePairs(out);
}

/** Mask values of secret-like names in bodies that are not valid JSON (form-encoded, KEY=VALUE lines, malformed JSON). */
function maskSensitiveTextFields(text: string): string {
  const mask = `${BULLET.repeat(6)} (redacted)`;
  return text
    .replace(/(^|[&\n])([^=&\s]{1,80})=[^&\n]+/g, (m, sep: string, key: string) => (isSensitiveBodyKey(key) ? `${sep}${key}=${mask}` : m))
    .replace(/"([^"\\]{1,80})"(\s*:\s*)(?:"(?:[^"\\]|\\.)*"?|[^\s",{}[\]]+)/g, (m, key: string, colon: string) =>
      isSensitiveBodyKey(key) ? `"${key}"${colon}"${mask}"` : m,
    );
}

/** Produce a safe, bounded preview of arbitrary body text (may be JSON, HTML, plain). */
export function redactBodyPreview(text: string | undefined | null, maxChars = 2048): string | undefined {
  if (text === undefined || text === null) return undefined;
  let out = typeof text === "string" ? text : String(text);
  const trimmed = out.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      out = JSON.stringify(deepRedact(parsed));
    } catch {
      out = maskSensitiveTextFields(out);
    }
  } else {
    out = maskSensitiveTextFields(out);
  }
  out = scrubKnownSecrets(out);
  // eslint-disable-next-line no-control-regex -- deliberately strips NUL bytes from captured text
  out = out.replace(/\u0000/g, "");
  if (out.length > maxChars) {
    const cut = Math.min(maxChars, out.length);
    out = `${out.slice(0, cut)}… [truncated ${out.length - cut} chars]`;
  }
  return out;
}

/** Serialise a console argument to a bounded, redacted string. */
export function safeSerializeArg(arg: unknown, maxChars = 2048): string {
  let text: string;
  if (typeof arg === "string") text = arg;
  else if (arg instanceof Error) text = `${arg.name}: ${arg.message}${arg.stack ? `\n${arg.stack}` : ""}`;
  else if (typeof arg === "object" && arg !== null) {
    try {
      text = JSON.stringify(deepRedact(arg));
    } catch {
      text = "[unserialisable object]";
    }
  } else text = String(arg);
  text = scrubKnownSecrets(text);
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

/** Heuristic: does this string look like a high-entropy opaque value rather than English text? */
export function looksHighEntropy(value: string, minLen = 24): boolean {
  if (value.length < minLen) return false;
  if (/\s/.test(value)) return false;
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(value)).length;
  if (classes < 2) return false;
  return shannonEntropy(value) >= 3.0;
}

/** Exact demo/placeholder-shaped values that must never be treated as secrets. */
export function isPlaceholderValue(value: string): boolean {
  if (/^(?:your|example|placeholder|changeme|change[_-]?me|dummy|fake|replace[_-]?me|xxxx)/i.test(value)) return true;
  if (/(?:placeholder|changeme|change[_-]?me|your[_-]|dummy|replace[_-]?me)/i.test(value)) return true;
  if (/^(?:x{4,}|\*{4,}|•+|\.{4,})$/.test(value)) return true;
  return false;
}
