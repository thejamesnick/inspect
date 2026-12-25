// Typed access to chrome.storage.local: token, port, enabled sites, settings, install id, hash salt.

import { DEFAULT_BRIDGE_PORT, STORAGE_KEYS, type Settings } from "../lib/protocol.js";
import { originOf, randomHex } from "../lib/util.js";

export async function getToken(): Promise<string> {
  const s = await chrome.storage.local.get(STORAGE_KEYS.token);
  return typeof s[STORAGE_KEYS.token] === "string" ? (s[STORAGE_KEYS.token] as string) : "";
}

export async function getPort(): Promise<number> {
  const s = await chrome.storage.local.get(STORAGE_KEYS.port);
  const n = Number(s[STORAGE_KEYS.port]);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : DEFAULT_BRIDGE_PORT;
}

export function isValidOrigin(value: unknown): value is string {
  return typeof value === "string" && originOf(value) === value;
}

export async function getSites(): Promise<string[]> {
  const s = await chrome.storage.local.get(STORAGE_KEYS.sites);
  const raw = s[STORAGE_KEYS.sites];
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter(isValidOrigin))];
}

export async function getSettings(): Promise<Settings> {
  const s = await chrome.storage.local.get(STORAGE_KEYS.settings);
  const raw = (s[STORAGE_KEYS.settings] as Partial<Settings> | undefined) ?? {};
  return {
    strictLocalhost: raw.strictLocalhost === true,
    passiveScriptScan: raw.passiveScriptScan !== false,
    includeInfo: raw.includeInfo === true,
  };
}

export async function getInstanceId(): Promise<string> {
  const s = await chrome.storage.local.get(STORAGE_KEYS.instanceId);
  if (typeof s[STORAGE_KEYS.instanceId] === "string" && s[STORAGE_KEYS.instanceId]) return s[STORAGE_KEYS.instanceId] as string;
  const id = randomHex(8);
  await chrome.storage.local.set({ [STORAGE_KEYS.instanceId]: id });
  return id;
}

export async function getSalt(): Promise<string> {
  const s = await chrome.storage.local.get(STORAGE_KEYS.salt);
  if (typeof s[STORAGE_KEYS.salt] === "string" && s[STORAGE_KEYS.salt]) return s[STORAGE_KEYS.salt] as string;
  const salt = randomHex(16);
  await chrome.storage.local.set({ [STORAGE_KEYS.salt]: salt });
  return salt;
}

/** Capture is opt-in per site (D-018). */
export async function isOriginEnabled(origin: string): Promise<boolean> {
  return (await getSites()).includes(origin);
}
