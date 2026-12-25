// Shared connection-state copy for the side panel and options page (Docs/UX-and-Workflows.md).
// The extension only knows whether the local Inspect service answers, not whether an agent is
// attached to it, so the copy never claims an agent is connected.

import type { ConnectionView, WsState } from "../lib/ui-types.js";

export function connectionText(connection: Pick<ConnectionView, "state">): string {
  switch (connection.state) {
    case "connected":
      return "Inspect is running";
    case "connecting":
      return "Connecting…";
    case "offline":
      return "Inspect isn’t running";
    case "rejected":
      return "Token rejected";
    default:
      return "Not paired yet";
  }
}

/** What to do about it; null when nothing is needed. */
export function connectionHelp(state: WsState): string | null {
  switch (state) {
    case "offline":
      return "Open your coding agent to start it. Capture keeps working and catches up when it’s back.";
    case "rejected":
      return "Run pnpm pair in the Inspect folder to copy the current one, then paste it again.";
    case "unpaired":
      return "Pair Inspect once so your coding agent can read what it captures.";
    default:
      return null;
  }
}

export function connectionTone(state: WsState): "ok" | "warn" | "bad" | "idle" {
  if (state === "connected") return "ok";
  if (state === "connecting") return "idle";
  if (state === "unpaired") return "warn";
  return "bad";
}

export function needsPairing(state: WsState): boolean {
  return state === "unpaired" || state === "rejected";
}
