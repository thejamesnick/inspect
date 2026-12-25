// Report formatters (markdown for MCP text + clipboard, shared shapes).
// See Docs/Error-Report-Format.md.

import { titleFromMessage } from "./normalize.js";
import type { ReportDelta } from "./triage.js";
import type { ErrorGroup, SecurityFinding, Severity } from "./types.js";

export interface ErrorReportInput {
  sessionId: string;
  sessionUrl: string;
  groups: ErrorGroup[];
  includeNoise?: boolean;
  limit?: number;
  generatedAt: string;
  delta?: ReportDelta;
  securityPointer?: { total: number; criticalOrHigh: number };
  maxChars?: number;
}

export interface FindingsReportInput {
  sessionId: string;
  sessionUrl: string;
  /** Findings to render (pre-ranked). If `limit` is given and fewer are rendered, a "more findings" line is added. */
  findings: SecurityFinding[];
  generatedAt: string;
  allowlist?: string[];
  probesAvailable?: boolean;
  maxChars?: number;
  limit?: number;
}

const SEV_LABEL: Record<string, string> = {
  critical: "CRITICAL",
  high: "HIGH",
  medium: "MEDIUM",
  low: "LOW",
  info: "INFO",
  noise: "NOISE",
};

function t(ts: string | undefined): string {
  if (!ts) return "??:??:??";
  const m = /T(\d{2}:\d{2}:\d{2})/.exec(ts);
  return m ? m[1]! : ts;
}

function captureRange(groups: ErrorGroup[]): string {
  if (groups.length === 0) return "";
  let min = groups[0]!.firstSeen;
  let max = groups[0]!.lastSeen;
  for (const g of groups) {
    if (Date.parse(g.firstSeen) < Date.parse(min)) min = g.firstSeen;
    if (Date.parse(g.lastSeen) > Date.parse(max)) max = g.lastSeen;
  }
  return `${t(min)}–${t(max)} UTC`;
}

function locationLine(g: ErrorGroup): string | undefined {
  const loc = g.primaryLocation;
  if (!loc?.file) return undefined;
  const pos = loc.line !== undefined ? `:${loc.line}${loc.column !== undefined ? `:${loc.column}` : ""}` : "";
  if (loc.fn) return `    at ${loc.fn} (${loc.file}${pos})`;
  return `    at ${loc.file}${pos}`;
}

function triggerLine(g: ErrorGroup): string | undefined {
  const b = g.trigger;
  if (!b) return undefined;
  if (b.type === "click") return `    trigger: click${b.label ? ` "${b.label}"` : ""} (${b.selector})`;
  if (b.type === "submit") return `    trigger: submit (${b.selector})`;
  return undefined;
}

function requestLines(g: ErrorGroup): string[] {
  const r = g.request;
  if (!r) return [];
  const lines: string[] = [];
  const outcome = r.status !== undefined ? String(r.status) : (r.failure ?? "failed");
  lines.push(`    request: ${r.method.toUpperCase()} ${r.url} → ${outcome}${r.durationMs !== undefined ? ` · ${Math.round(r.durationMs)} ms` : ""}${r.contentType ? ` · ${r.contentType.split(";")[0]}` : ""}`);
  if (r.requestBodyPreview) lines.push(`    body (redacted): ${clip(r.requestBodyPreview, 200)}`);
  if (r.responseBodyPreview) lines.push(`    response (redacted): ${clip(r.responseBodyPreview, 200)}`);
  return lines;
}

function clip(s: string, n: number): string {
  const one = String(s).replace(/\s+/g, " ").replace(/`/g, "'");
  return one.length > n ? `${one.slice(0, n)}…` : one;
}

function formatGroup(g: ErrorGroup, rank: number, rankById: Map<string, number>, opts: { includeNoise?: boolean } = {}): string[] {
  const sev = g.noise ? "noise" : g.severity;
  const lines: string[] = [];
  lines.push(`[${rank}] ${SEV_LABEL[sev] ?? sev.toUpperCase()}  ${g.title}   ×${g.count}`);
  const ll = locationLine(g);
  if (ll) lines.push(ll);
  const tl = triggerLine(g);
  if (tl) lines.push(tl);
  lines.push(...requestLines(g));
  if (g.hint) lines.push(`    hint (heuristic): ${g.hint}`);
  const related = g.relatedGroupIds.map((id) => rankById.get(id)).filter((n): n is number => n !== undefined && n !== rank);
  if (related.length) lines.push(`    related: ${related.map((n) => `[${n}]`).join(", ")}`);
  if (g.noise && g.noiseReason) lines.push(`    noise: ${g.noiseReason}`);
  return lines;
}

/** Markdown for the Errors section. Groups are expected pre-ranked; noise hidden unless includeNoise. */
export function formatErrorsMarkdown(input: ErrorReportInput): string {
  const maxChars = input.maxChars ?? 8192;
  const hiddenNoise = input.groups.filter((g) => g.noise);
  const visibleAll = (input.includeNoise === true ? input.groups : input.groups.filter((g) => !g.noise)).filter((g) =>
    input.includeNoise === true ? true : !g.noise,
  );
  const limit = Math.max(1, input.limit ?? 20);
  const rankById = new Map<string, number>();
  visibleAll.forEach((g, i) => rankById.set(g.id, i + 1));

  if (visibleAll.length === 0) {
    const lines = [`## Errors — ${input.sessionUrl}`, `No errors captured for ${input.sessionUrl}.`];
    if (hiddenNoise.length) lines.push("", `+ ${hiddenNoise.length} noise groups hidden.`);
    return finish(lines.join("\n"), maxChars);
  }

  const totalEvents = visibleAll.reduce((n, g) => n + g.count, 0);
  const header: string[] = [
    `## Errors — ${input.sessionUrl}`,
    `${visibleAll.length} groups · ${totalEvents} events · captured ${captureRange(visibleAll)} · session ${input.sessionId}`,
  ];
  if (input.delta) {
    const d = input.delta;
    const extra = d.newGroupIds.length ? ` · ${d.newGroupIds.length} new` : "";
    const resolvedNames = d.resolved.length
      ? ` · resolved: ${d.resolved.slice(0, 5).map((r) => r.title).join("; ")}${d.resolved.length > 5 ? `; +${d.resolved.length - 5} more` : ""}`
      : "";
    header.push(`    delta since reload (nav ${d.sinceNav}): ${d.resolved.length} resolved${extra} · ${d.remaining} remaining${resolvedNames}`);
  }

  const bodyLines: string[] = [];
  const shown = visibleAll.slice(0, limit);
  for (let i = 0; i < shown.length; i++) {
    const g = shown[i]!;
    if (i > 0) bodyLines.push("");
    bodyLines.push(...formatGroup(g, i + 1, rankById));
  }
  if (visibleAll.length > shown.length) {
    bodyLines.push("", `… and ${visibleAll.length - shown.length} more groups (raise limit or filter)`);
  }
  if (hiddenNoise.length && input.includeNoise !== true) {
    bodyLines.push("", `+ ${hiddenNoise.length} noise groups hidden — request include_noise to see them`);
  } else if (hiddenNoise.length && input.includeNoise === true) {
    bodyLines.push("", `(${hiddenNoise.length} noise groups included above)`);
  }
  if (input.securityPointer && input.securityPointer.total > 0) {
    bodyLines.push("", `Exposure: ${input.securityPointer.total} findings (${input.securityPointer.criticalOrHigh} critical/high) — use inspect_get_security_findings`);
  }

  return finish([...header, "", ...bodyLines].join("\n"), maxChars);
}

function countLine(findings: SecurityFinding[]): string {
  const order: Severity[] = ["critical", "high", "medium", "low", "info"];
  const counts: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const f of findings) counts[f.severity] += 1;
  const parts = order.filter((s) => counts[s] > 0).map((s) => `${counts[s]} ${s}`);
  return `${findings.length} findings (${parts.join(" · ") || "none"})`;
}

/** Markdown for the Exposure section. Findings expected pre-ranked. */
export function formatFindingsMarkdown(input: FindingsReportInput): string {
  const maxChars = input.maxChars ?? 8192;
  const findings = input.findings;
  const lines: string[] = [`## Exposure — ${input.sessionUrl}`];
  if (findings.length === 0) {
    lines.push(`No exposure findings for ${input.sessionUrl}.`);
    if (input.probesAvailable === false) {
      lines.push("", "Active probes were not run (origin not in allowlist — user must add it in ~/.inspect/allowlist.json).");
    }
    return finish(lines.join("\n"), maxChars);
  }
  lines.push(`${countLine(findings)} · secret values masked · evidence redacted`, "");
  const limit = Math.max(1, input.limit ?? 30);
  const shown = findings.slice(0, limit);
  shown.forEach((f, i) => {
    if (i > 0) lines.push("");
    lines.push(`[${i + 1}] ${SEV_LABEL[f.severity] ?? f.severity.toUpperCase()}  ${f.ruleId} — ${f.title}`);
    const pos = f.where.line !== undefined ? `:${f.where.line}${f.where.column !== undefined ? `:${f.where.column}` : ""}` : "";
    const field = f.where.field ? ` · ${f.where.field}` : "";
    lines.push(`    where: ${f.where.url}${pos} (${f.where.location}${field})`);
    lines.push(`    evidence: ${f.maskedEvidence}${f.valueLength !== undefined ? ` (masked, length ${f.valueLength})` : ""}${f.count && f.count > 1 ? ` · ×${f.count}` : ""}`);
    lines.push(`    confidence: ${f.confidence} · mode: ${f.mode}`);
    if (f.description) lines.push(`    why: ${f.description}`);
    if (f.remediation) lines.push(`    fix: ${f.remediation}`);
  });
  if (findings.length > shown.length) lines.push("", `… and ${findings.length - shown.length} more findings`);
  return finish(lines.join("\n"), maxChars);
}

export interface CopyReportInput {
  errors?: ErrorReportInput;
  findings?: FindingsReportInput;
  title?: string;
  maxChars?: number;
}

/** Full copyable clipboard report (header + Errors + Exposure + Notes). */
export function formatCopyReport(input: CopyReportInput): string {
  const cap = input.maxChars ?? 12000;
  const errors = input.errors;
  const findings = input.findings;
  const url = errors?.sessionUrl ?? findings?.sessionUrl ?? "";
  const title = input.title ?? (url ? titleFromMessage(url.replace(/^https?:\/\//, "").replace(/\/$/, ""), 80) : "page");
  const sessionId = errors?.sessionId ?? findings?.sessionId ?? "unknown";
  const generatedAt = errors?.generatedAt ?? findings?.generatedAt ?? new Date().toISOString();

  let eventCount = 0;
  if (errors) eventCount = errors.groups.reduce((n, g) => n + g.count, 0);

  const header: string[] = [
    `# Inspect report — ${title}`,
    `Page: ${url}`,
    `Session: ${sessionId} · Events: ${eventCount} · Generated: ${t(generatedAt)} UTC`,
    "(secret values are masked; request/response previews are redacted)",
  ];

  const sections: string[] = [];
  if (errors && errors.groups.length > 0) {
    sections.push(formatErrorsMarkdown({ ...errors, includeNoise: false }).replace(/^## Errors/, "## Errors"));
  } else {
    sections.push(`## Errors — ${url}\nNo errors captured.`);
  }
  if (findings && findings.findings.length > 0) {
    sections.push(formatFindingsMarkdown(findings));
  }

  const notes: string[] = ["## Notes"];
  const hidden = errors?.groups.filter((g) => g.noise).length ?? 0;
  if (hidden) notes.push(`- ${hidden} noise groups hidden.`);
  const anyProbed = findings?.findings.some((f) => f.mode === "probed") ?? false;
  notes.push(anyProbed ? "- Active probes were run on allowlisted origin(s); probed findings are marked." : "- Active probes were not run.");

  let out = [...header, "", ...sections.flatMap((s) => [s, ""]), ...notes].join("\n");
  if (out.length > cap) out = `${out.slice(0, cap - 60)}\n… [report truncated at ${cap} chars]`;
  return out;
}

function finish(md: string, maxChars: number): string {
  if (md.length <= maxChars) return md;
  return `${md.slice(0, maxChars - 64)}\n… [truncated at ${maxChars} chars]`;
}

/** Runner-up helper for report callers: rank lookup map for summaries. */
export function rankMap(groups: ErrorGroup[]): Map<string, number> {
  const m = new Map<string, number>();
  groups.forEach((g, i) => m.set(g.id, i + 1));
  return m;
}
