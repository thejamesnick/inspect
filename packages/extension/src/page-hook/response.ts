// Safe reads from responses: allowlisted headers only (Authorization/Cookie never read) and text bodies.

const SAFE_HEADERS = new Set([
  "content-type",
  "access-control-allow-origin",
  "access-control-allow-credentials",
  "access-control-allow-methods",
  "access-control-allow-headers",
  "strict-transport-security",
  "content-security-policy",
  "x-content-type-options",
  "x-frame-options",
  "referrer-policy",
  "permissions-policy",
  "server",
  "x-powered-by",
]);

export function pickSafeHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    headers.forEach((value, name) => {
      const key = name.toLowerCase();
      if (SAFE_HEADERS.has(key)) out[key] = String(value).slice(0, 1024);
    });
  } catch {
    // ignore
  }
  return out;
}

export function pickSafeHeadersFromXhr(xhr: XMLHttpRequest): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of SAFE_HEADERS) {
    try {
      const v = xhr.getResponseHeader(name);
      if (v) out[name] = String(v).slice(0, 1024);
    } catch {
      // ignore
    }
  }
  return out;
}

export function shouldScanResponse(url: string, status: number, contentType: string | undefined): boolean {
  if (!url || status === 0) return false;
  if (contentType && !/(?:text\/|json|javascript|ecmascript|xml|html|x-www-form-urlencoded)/i.test(contentType)) return false;
  return /^https?:/i.test(url);
}

export function safeXhrText(xhr: XMLHttpRequest): string | undefined {
  try {
    if (xhr.responseType && xhr.responseType !== "text") return undefined;
    const t = xhr.responseText;
    return typeof t === "string" ? t : undefined;
  } catch {
    return undefined;
  }
}
