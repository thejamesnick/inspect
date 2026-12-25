// Allowlist of origins for active probes. Default is loopback only.
// Users add dev/staging origins in ~/.inspect/allowlist.json (file edit or extension options
// through the authenticated daemon bridge); the MCP agent can only read it.
// See Docs/Security-Checks.md, Docs/Security-and-Privacy.md and Docs/Decisions.md (D-024).

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { inspectHome } from "./bridge.js";

export const DEFAULT_ALLOWLIST = ["http://localhost:*", "http://127.0.0.1:*", "http://[::1]:*"] as const;
export const MAX_ALLOWLIST_ENTRIES = 100;
const MAX_ENTRY_LENGTH = 200;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return LOOPBACK_HOSTS.has(h) || h.endsWith(".localhost");
}

export interface ParsedEntry {
  scheme: "http" | "https";
  hostname: string;
  port: string; // "*" wildcard (loopback only) or numeric string
}

/** Parse one allowlist entry. Only origins are valid: no path, query, hash or credentials. */
export function parseAllowlistEntry(entry: string): ParsedEntry | null {
  if (typeof entry !== "string") return null;
  const raw = entry.trim().replace(/\/$/, "");
  if (!raw) return null;
  // `new URL("http://localhost:*")` throws, so substitute a placeholder port and track the wildcard.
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

export interface Allowlist {
  /** Effective allowed origin patterns (defaults + user file entries). */
  entries: string[];
  defaults: string[];
  userEntries: string[];
  file: string;
}

/** Load the allowlist fresh from disk (file edits apply without restart). */
export function loadAllowlist(): Allowlist {
  const file = join(inspectHome(), "allowlist.json");
  const userEntries: string[] = [];
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray((parsed as { origins?: unknown }).origins)
          ? ((parsed as { origins: unknown[] }).origins)
          : [];
      for (const item of list) {
        if (typeof item !== "string") continue;
        const trimmed = item.trim();
        if (!trimmed) continue;
        if (parseAllowlistEntry(trimmed) && !userEntries.includes(trimmed)) userEntries.push(trimmed);
      }
    } catch {
      // Corrupt allowlist file: fail closed to defaults only.
    }
  }
  const defaults = [...DEFAULT_ALLOWLIST];
  return { entries: [...defaults, ...userEntries], defaults, userEntries, file };
}

export type SaveAllowlistResult = { ok: true; allowlist: Allowlist } | { ok: false; error: string };

/**
 * Validate and replace the user entries in ~/.inspect/allowlist.json (D-024).
 * Built-in defaults are never writable. Entries are validated with parseAllowlistEntry;
 * error messages never echo submitted values.
 */
export function saveUserAllowlist(input: unknown): SaveAllowlistResult {
  if (!Array.isArray(input)) return { ok: false, error: "entries must be an array of origin strings" };
  if (input.length > MAX_ALLOWLIST_ENTRIES) return { ok: false, error: `too many allowlist entries (max ${MAX_ALLOWLIST_ENTRIES})` };
  const entries: string[] = [];
  for (const item of input) {
    if (typeof item !== "string") return { ok: false, error: "entries must be an array of origin strings" };
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > MAX_ENTRY_LENGTH) return { ok: false, error: "invalid allowlist entry" };
    if (!parseAllowlistEntry(trimmed)) return { ok: false, error: "invalid allowlist entry (expected an origin like https://staging.example.com, wildcard port only for loopback)" };
    // Built-in loopback defaults are fixed: never store duplicate user copies of them.
    if ((DEFAULT_ALLOWLIST as readonly string[]).includes(trimmed)) continue;
    if (!entries.includes(trimmed)) entries.push(trimmed);
  }
  const file = join(inspectHome(), "allowlist.json");
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  } catch {
    // directory may already exist
  }
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify({ origins: entries }, null, 2)}\n`, { mode: 0o600 });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // best effort
    }
    renameSync(tmp, file);
    try {
      chmodSync(file, 0o600);
    } catch {
      // best effort
    }
  } catch {
    return { ok: false, error: "could not write allowlist file" };
  }
  return { ok: true, allowlist: loadAllowlist() };
}

/** Normalise an origin argument ("http://localhost:5188/" → "http://localhost:5188"). Returns null if invalid. */
export function normalizeOrigin(input: string): string | null {
  if (typeof input !== "string" || !input.trim()) return null;
  try {
    const u = new URL(input.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.username || u.password) return null;
    return u.origin;
  } catch {
    return null;
  }
}

/** Does `origin` match the allowlist? Exact scheme + hostname + port; wildcard port only for loopback entries. */
export function isOriginAllowed(origin: string, allowlist: Allowlist | string[] = loadAllowlist()): boolean {
  const entries = Array.isArray(allowlist) ? allowlist : allowlist.entries;
  const normalized = normalizeOrigin(origin);
  if (!normalized) return false;
  const u = new URL(normalized);
  if (u.pathname !== "/" || u.search || u.hash || u.username || u.password) return false;
  const scheme = u.protocol === "https:" ? "https" : "http";
  const port = u.port || (scheme === "https" ? "443" : "80");
  const host = u.hostname.toLowerCase();
  for (const entry of entries) {
    const p = parseAllowlistEntry(entry);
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
