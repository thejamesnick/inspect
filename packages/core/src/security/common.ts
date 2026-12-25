// Shared helpers for the observed exposure rules: finding construction and text positions.
// Invariant: raw secret values never appear in a returned finding.

import { shortHash } from "../hash.js";
import type { Confidence, FindingWhere, SecurityCategory, SecurityFinding, SecurityScanContext, Severity } from "../types.js";

export function isLoopbackUrl(raw: string): boolean {
  try {
    const h = new URL(raw).hostname.toLowerCase();
    return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]" || h.endsWith(".localhost");
  } catch {
    return false;
  }
}

export function lineColumnAt(text: string, index: number): { line: number; column: number } {
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, column: index - lineStart + 1 };
}

export interface FindingParts {
  maskedEvidence: string;
  hashInput: string;
  valueLength?: number;
  line?: number;
  column?: number;
  field?: string;
  whereLocation?: FindingWhere["location"];
  confidence?: Confidence;
  severity?: Severity;
}

export interface RuleMeta {
  ruleId: string;
  title: string;
  category: SecurityCategory;
  severity: Severity;
  confidence: Confidence;
  description: string;
  remediation: string;
}

export function buildFinding(meta: RuleMeta, ctx: Pick<SecurityScanContext, "sessionId" | "url" | "origin" | "location" | "field" | "requestMethod" | "ts" | "salt">, parts: FindingParts): SecurityFinding {
  const evidenceHash = shortHash(`${ctx.salt ?? ""}|${parts.hashInput}`, 16);
  const field = parts.field ?? ctx.field;
  const where: FindingWhere = {
    url: ctx.url,
    origin: ctx.origin,
    line: parts.line,
    column: parts.column,
    location: parts.whereLocation ?? ctx.location,
    field,
    requestMethod: ctx.requestMethod,
  };
  const dedupeKey = [meta.ruleId, ctx.url, where.location, field ?? "", evidenceHash].join("|");
  const id = `f${shortHash(dedupeKey, 12)}`;
  return {
    id,
    sessionId: ctx.sessionId,
    ruleId: meta.ruleId,
    title: meta.title,
    category: meta.category,
    severity: parts.severity ?? meta.severity,
    confidence: parts.confidence ?? meta.confidence,
    mode: "observed",
    where,
    maskedEvidence: parts.maskedEvidence,
    evidenceHash,
    valueLength: parts.valueLength,
    description: meta.description,
    remediation: meta.remediation,
    affectsOrigin: ctx.origin,
    ts: ctx.ts,
  };
}

export function ctxFromScan(ctx: SecurityScanContext): Pick<SecurityScanContext, "sessionId" | "url" | "origin" | "location" | "field" | "requestMethod" | "ts" | "salt"> {
  return {
    sessionId: ctx.sessionId,
    url: ctx.url,
    origin: ctx.origin,
    location: ctx.location,
    field: ctx.field,
    requestMethod: ctx.requestMethod,
    ts: ctx.ts,
    salt: ctx.salt,
  };
}
