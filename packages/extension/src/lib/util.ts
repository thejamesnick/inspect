// Small browser-safe helpers shared by the extension contexts.

export function randomHex(bytes = 8): string {
  const arr = new Uint8Array(bytes);
  try {
    crypto.getRandomValues(arr);
  } catch {
    for (let i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function isHttpUrl(url: string | undefined | null): boolean {
  return typeof url === "string" && /^https?:\/\//i.test(url);
}

/** Origin of an http(s) URL, or null. */
export function originOf(url: string | undefined | null): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.origin;
  } catch {
    return null;
  }
}

export function isLoopbackOrigin(origin: string | undefined | null): boolean {
  if (!origin) return false;
  try {
    const h = new URL(origin).hostname.toLowerCase();
    return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]" || h.endsWith(".localhost");
  } catch {
    return false;
  }
}

export interface BrowserInfo {
  name: string;
  version: string;
}

export function browserInfoFromUA(ua: string): BrowserInfo {
  const edge = /Edg\/([\d.]+)/.exec(ua);
  if (edge) return { name: "Microsoft Edge", version: edge[1] ?? "" };
  const chrome = /(?:Chrome|Chromium)\/([\d.]+)/.exec(ua);
  if (chrome) return { name: /Chromium\//.test(ua) && !/Chrome\//.test(ua) ? "Chromium" : "Google Chrome", version: chrome[1] ?? "" };
  return { name: "Chromium", version: "" };
}

/** Match pattern for a registered content script covering one origin. */
export function originMatchPattern(origin: string): string {
  return `${origin}/*`;
}

// ---- allowlist matching (mirrors packages/mcp-server/src/allowlist.ts) ----

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return LOOPBACK_HOSTS.has(h) || h.endsWith(".localhost");
}

export interface ParsedAllowEntry {
  scheme: "http" | "https";
  hostname: string;
  port: string;
}

export function parseAllowEntry(entry: string): ParsedAllowEntry | null {
  if (typeof entry !== "string") return null;
  const raw = entry.trim().replace(/\/$/, "");
  if (!raw) return null;
  const isWildcardPort = raw.endsWith(":*");
  const candidate = isWildcardPort ? `${raw.slice(0, -2)}:1` : raw;
  let u: URL;
  try {
    u = new URL(candidate);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.username || u.password || u.search || u.hash) return null;
  const rest = raw.slice(raw.indexOf("://") + 3);
  if (rest.includes("/") || rest.includes("?") || rest.includes("#")) return null;
  const scheme = u.protocol === "https:" ? "https" : "http";
  const hostname = u.hostname.toLowerCase();
  if (isWildcardPort && !isLoopbackHostname(hostname)) return null;
  const port = isWildcardPort ? "*" : u.port || (scheme === "https" ? "443" : "80");
  return { scheme, hostname, port };
}

/** Does `origin` match any allowlist entry? Exact scheme+host+port; wildcard port only for loopback. */
export function isOriginInAllowlist(origin: string | null | undefined, entries: string[]): boolean {
  if (!origin) return false;
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  if (u.pathname !== "/" || u.search || u.hash || u.username || u.password) return false;
  const scheme = u.protocol === "https:" ? "https" : "http";
  const port = u.port || (scheme === "https" ? "443" : "80");
  const host = u.hostname.toLowerCase();
  for (const entry of entries) {
    const p = parseAllowEntry(entry);
    if (!p) continue;
    if (p.scheme !== scheme || p.hostname !== host) continue;
    if (p.port === "*") {
      if (isLoopbackHostname(host)) return true;
    } else if (p.port === port) {
      return true;
    }
  }
  return false;
}

/** Validate a user-entered origin for the options page. Returns the normalised origin or an error string. */
export function validateAllowOrigin(input: string): { ok: true; origin: string } | { ok: false; error: string } {
  const raw = input.trim();
  if (!raw) return { ok: false, error: "Enter an origin like https://staging.example.com" };
  if (raw.endsWith(":*")) {
    const p = parseAllowEntry(raw);
    if (!p) return { ok: false, error: "Wildcard ports are only allowed for loopback hosts (localhost, 127.0.0.1, [::1])" };
    return { ok: true, origin: raw };
  }
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, error: "Not a valid URL" };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, error: "Only http:// and https:// origins are allowed" };
  if (u.username || u.password) return { ok: false, error: "Origins cannot contain credentials" };
  if (u.search || u.hash) return { ok: false, error: "Enter an origin only (no path, query or fragment)" };
  if (u.pathname !== "/" && u.pathname !== "") return { ok: false, error: "Enter an origin only (no path)" };
  if (!parseAllowEntry(u.origin)) return { ok: false, error: "Invalid origin" };
  return { ok: true, origin: u.origin };
}
