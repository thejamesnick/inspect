// Thin typed messaging wrapper between the React UI pages and the service worker.
// The UI never touches the bridge, page or storage directly.

import { STATE_CHANGED_MESSAGE, type ErrorResponse, type UiRequest } from "../lib/ui-types.js";

export async function sendUi<T>(req: UiRequest): Promise<T> {
  let res: unknown;
  try {
    res = await chrome.runtime.sendMessage(req);
  } catch (err) {
    throw new Error(err instanceof Error ? err.message : "Could not reach the Inspect service worker");
  }
  if (res === undefined || res === null || typeof res !== "object") {
    throw new Error("No response from the Inspect service worker");
  }
  return res as T;
}

export function isErrorResponse(value: unknown): value is ErrorResponse {
  return !!value && typeof value === "object" && (value as { ok?: unknown }).ok === false;
}

export function errorMessage(value: unknown, fallback: string): string {
  if (value && typeof value === "object") {
    const v = value as { error?: unknown; message?: unknown };
    if (typeof v.message === "string" && v.message) return v.message;
    if (typeof v.error === "string" && v.error) return v.error;
  }
  return fallback;
}

export function onStateChanged(callback: () => void): () => void {
  const listener = (msg: unknown): void => {
    if (msg && typeof msg === "object" && (msg as { type?: unknown }).type === STATE_CHANGED_MESSAGE) callback();
  };
  try {
    chrome.runtime.onMessage.addListener(listener);
    return () => {
      try {
        chrome.runtime.onMessage.removeListener(listener);
      } catch {
        // panel closing
      }
    };
  } catch {
    return () => {};
  }
}
