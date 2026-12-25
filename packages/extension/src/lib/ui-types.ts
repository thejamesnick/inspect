// Typed views exchanged between the React UI (side panel/options) and the service worker.
// UI never talks to the bridge or the page directly; it only reads sanitized view state
// produced by the background worker. See Docs/UX-and-Workflows.md and D-022.

import type { Confidence, ErrorCategory, ErrorSeverity, FindingWhere, Severity } from "@inspect/core";
import type { MirrorSummary } from "./mirror.js";
import type { AllowlistView, Settings } from "./protocol.js";

export type WsState = "unpaired" | "connecting" | "connected" | "offline" | "rejected";

export interface ConnectionView {
  state: WsState;
  lastError: string | null;
  serverVersion: string | null;
  port: number;
}

export interface AllowlistViewState extends AllowlistView {
  /** False when the bridge has not answered yet (panel falls back to built-in defaults). */
  known: boolean;
}

/** One line of the "What happened" trail. `code` marks technical text (selector, path, request). */
export interface StepView {
  label: string;
  text: string;
  code: boolean;
}

export interface PanelErrorView {
  rank: number;
  id: string;
  severity: ErrorSeverity;
  category: ErrorCategory;
  title: string;
  count: number;
  location: { fn?: string; file?: string; line?: number; column?: number } | null;
  hint: string | null;
  request: { method: string; url: string; status?: number; failure?: string; response?: string } | null;
  steps: StepView[];
}

export interface PanelFindingView {
  id: string;
  severity: Severity;
  ruleId: string;
  title: string;
  maskedEvidence: string;
  where: FindingWhere;
  /** Path of `where.url` when it is on this site. */
  path: string;
  description: string;
  remediation: string;
  confidence: Confidence;
}

export interface PanelState {
  ok: true;
  version: string;
  tab: {
    id: number | null;
    url: string;
    title: string;
    origin: string | null;
    isHttp: boolean;
    enabled: boolean;
    isLoopback: boolean;
  };
  connection: ConnectionView;
  summary: MirrorSummary;
  groups: PanelErrorView[];
  findings: PanelFindingView[];
  allowlist: {
    originAllowed: boolean;
    entries: string[];
    defaults: string[];
    effective: string[];
    known: boolean;
  };
  settings: Settings;
}

export interface OptionsState {
  ok: true;
  version: string;
  tokenSet: boolean;
  port: number;
  connection: ConnectionView;
  sites: string[];
  settings: Settings;
  allowlist: AllowlistViewState;
}

export type ErrorResponse = { ok: false; error?: string; message?: string };

export type CopyReportResponse = { ok: true; markdown: string } | ErrorResponse;

export type UiRequest =
  | { type: "inspect:get-state"; tabId?: number; url?: string; title?: string }
  | { type: "inspect:set-capture"; tabId?: number; origin: string; enabled: boolean; url?: string; title?: string }
  | { type: "inspect:clear"; tabId?: number; url?: string; title?: string }
  | { type: "inspect:copy-report"; tabId?: number; itemId?: string }
  | { type: "inspect:run-checks"; tabId?: number; origin?: string }
  | { type: "inspect:get-options" }
  | { type: "inspect:set-token"; token: string }
  | { type: "inspect:clear-token" }
  | { type: "inspect:set-port"; port: number }
  | { type: "inspect:set-settings"; settings: Partial<Settings> }
  | { type: "inspect:remove-site"; origin: string }
  | { type: "inspect:get-allowlist" }
  | { type: "inspect:set-allowlist"; entries: string[] };

export const STATE_CHANGED_MESSAGE = "inspect:state-changed";
