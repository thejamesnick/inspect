// Shared domain types for Inspect. See Docs/Architecture-and-Data.md, Docs/Security-Checks.md
// and Docs/Error-Report-Format.md.

export type Severity = "critical" | "high" | "medium" | "low" | "info";
export type ErrorSeverity = "high" | "medium" | "low";
export type ErrorCategory = "exception" | "rejection" | "console" | "network" | "csp";
export type ExportSource = "observed" | "replay" | "direct" | "saved";

export interface Frame {
  fn?: string;
  file?: string;
  line?: number;
  column?: number;
  mapped?: boolean;
  original?: { file: string; line: number; column?: number };
}

export interface RequestInfo {
  method: string;
  url: string;
  status?: number;
  statusText?: string;
  durationMs?: number;
  resourceType?: "fetch" | "xhr" | "script" | "stylesheet" | "image" | "font" | "document" | "other";
  failure?: string;
  contentType?: string;
  requestBodyPreview?: string;
  responseBodyPreview?: string;
  responseHeaders?: Record<string, string>;
  sameOrigin: boolean;
}

export type Breadcrumb =
  | { id: string; ts: string; type: "navigation"; url: string; navId: number }
  | { id: string; ts: string; type: "click"; selector: string; label?: string; navId: number }
  | { id: string; ts: string; type: "submit"; selector: string; navId: number }
  | { id: string; ts: string; type: "request"; method: string; url: string; status?: number; navId: number }
  | { id: string; ts: string; type: "route"; from?: string; to: string; navId: number };

export interface Session {
  id: string;
  title: string;
  url: string;
  startedAt: string;
  updatedAt: string;
  navCount: number;
  userAgent: string;
  captureEnabled: boolean;
  extensionVersion?: string;
  bridgeConnected?: boolean;
}

export interface ErrorEvent {
  id: string;
  sessionId: string;
  seq: number;
  ts: string;
  navId: number;
  category: ErrorCategory;
  level: "error" | "warning" | "info";
  message: string;
  frames?: Frame[];
  source?: { url: string; line?: number; column?: number };
  request?: RequestInfo;
  pageUrl: string;
  breadcrumbIds: string[];
}

export interface ErrorGroup {
  id: string;
  sessionId: string;
  fingerprint: string;
  category: ErrorCategory;
  severity: ErrorSeverity;
  title: string;
  message: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  primaryLocation?: { fn?: string; file?: string; line?: number; column?: number; mapped: boolean };
  request?: Pick<RequestInfo, "method" | "url" | "status" | "failure" | "durationMs" | "contentType" | "requestBodyPreview" | "responseBodyPreview" | "sameOrigin">;
  sampleEventIds: string[];
  occurrenceEventIds: string[];
  relatedGroupIds: string[];
  trigger?: Breadcrumb;
  noise: boolean;
  noiseReason?: string;
  hint?: string;
  navIds: number[];
  lastNavId: number;
}

/** Compact group shape returned by get_errors / get_error (see Docs/Error-Report-Format.md). */
export interface ErrorGroupSummary {
  id: string;
  rank: number;
  sessionId: string;
  category: ErrorCategory;
  severity: ErrorSeverity;
  title: string;
  message: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  location?: ErrorGroup["primaryLocation"];
  request?: ErrorGroup["request"];
  trigger?: Breadcrumb;
  hint?: string;
  relatedGroupIds: string[];
  noise: boolean;
  noiseReason?: string;
  sampleEventIds: string[];
}

/** Pointer summary included in get_errors when findings exist. */
export interface SecuritySummary {
  total: number;
  critical: number;
  high: number;
  medium: number;
  low: number;
  info: number;
  criticalOrHigh: number;
  tool: "get_security_findings";
}

// ---------- Security findings ----------

export type SecurityCategory =
  | "secret-exposure"
  | "transport"
  | "headers"
  | "cors"
  | "cookies"
  | "auth"
  | "information-disclosure"
  | "misconfiguration";

export type Confidence = "certain" | "likely" | "possible";
export type FindingMode = "observed" | "probed";

export interface FindingWhere {
  url: string;
  origin: string;
  line?: number;
  column?: number;
  location:
    | "document"
    | "script"
    | "sourcemap"
    | "header"
    | "cookie"
    | "storage"
    | "response-body"
    | "request-url"
    | "inline-script"
    | "other";
  field?: string;
  requestMethod?: string;
}

export interface SecurityFinding {
  id: string;
  sessionId: string;
  ruleId: string;
  title: string;
  category: SecurityCategory;
  severity: Severity;
  confidence: Confidence;
  mode: FindingMode;
  where: FindingWhere;
  maskedEvidence: string;
  evidenceHash: string;
  valueLength?: number;
  description: string;
  remediation: string;
  affectsOrigin: string;
  relatedErrorGroupIds?: string[];
  ignored?: boolean;
  ts: string;
  count?: number;
}

export interface SecurityScanContext {
  sessionId: string;
  url: string;
  origin: string;
  location: FindingWhere["location"];
  field?: string;
  requestMethod?: string;
  isLoopback?: boolean;
  ts: string;
  salt?: string;
}

export interface ResponseScanInput {
  sessionId: string;
  url: string;
  method?: string;
  status?: number;
  headers?: Record<string, string | string[]>;
  bodyText?: string;
  contentType?: string;
  isLoopback?: boolean;
  ts: string;
  salt?: string;
}
