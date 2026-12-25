// MCP tools: get_errors, get_error, wait_for_errors, clear_errors. See Docs/MCP-Contract.md.

import { z } from "zod";
import { representativeEvent, type Breadcrumb, type ErrorGroup, type Frame } from "@inspect/core";
import type { SessionState } from "../store.js";
import { breadcrumbLine, buildErrors, groupLinesMarkdown, groupSummary } from "./builders.js";
import { errResult, FORMAT, looseOutput, NO_SESSIONS_MESSAGE, okResult, resolveSession, wrap, type ToolContext } from "./shared.js";

export function registerErrorTools(ctx: ToolContext): void {
  const { server, store, now } = ctx;

  // ---- get_errors ----
  server.registerTool(
    "get_errors",
    {
      title: "Get ranked browser errors",
      description:
        "Returns deduplicated, ranked error groups for a captured page session as markdown + JSON. Noise (favicon, extension scripts, analytics) is hidden unless includeNoise is true. Start here.",
      inputSchema: z
        .object({
          sessionId: z.string().optional(),
          includeNoise: z.boolean().optional(),
          limit: z.number().int().optional(),
          minSeverity: z.enum(["low", "medium", "high", "critical"]).optional(),
          since: z.string().optional(),
        })
        .strict(),
      outputSchema: looseOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    wrap(async (args) => {
      if (args.since !== undefined && !Number.isFinite(Date.parse(args.since))) {
        return errResult("INVALID_ARGUMENT", `since must be an ISO timestamp; got "${args.since}"`);
      }
      const r = resolveSession(store, args.sessionId);
      if (!r.ok) return r.result;
      const data = buildErrors(store, r.st, args, now());
      const { markdown, ...rest } = data as { markdown: string } & Record<string, unknown>;
      return okResult(markdown, rest);
    }),
  );

  // ---- get_error ----
  server.registerTool(
    "get_error",
    {
      title: "Get full detail for one error group",
      description: "Returns the full representative message, stack frames, request info (redacted), sample occurrences, preceding breadcrumbs and related groups for one error group id from get_errors.",
      inputSchema: z.object({ errorId: z.string().min(1), sessionId: z.string().optional() }).strict(),
      outputSchema: looseOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    wrap(async (args) => {
      let st: SessionState | undefined;
      if (args.sessionId !== undefined) {
        st = store.getSession(args.sessionId);
        if (!st) return errResult("NO_SUCH_SESSION", `No session with id "${args.sessionId}". Use list_sessions to see available sessions.`);
        if (!st.groups.has(args.errorId)) {
          return errResult("NO_SUCH_ERROR", `No error group "${args.errorId}" in session "${args.sessionId}". Call get_errors for current group ids.`);
        }
      } else {
        const activeId = store.resolveSessionId();
        if (!activeId) return errResult("NO_SESSIONS", NO_SESSIONS_MESSAGE);
        st = store.getSession(activeId);
        if (st && !st.groups.has(args.errorId)) {
          for (const other of store.sessions.values()) {
            if (other.groups.has(args.errorId)) {
              st = other;
              break;
            }
          }
        }
        if (!st || !st.groups.has(args.errorId)) {
          return errResult("NO_SUCH_ERROR", `No error group "${args.errorId}". Call get_errors for current group ids.`);
        }
      }
      const sid = st.session.id;
      const ranked = store.rankedGroups(sid);
      const rankIndex = ranked.findIndex((g) => g.id === args.errorId);
      const group = st.groups.get(args.errorId)!;
      const rank = rankIndex + 1;
      const summary = groupSummary(group, rank, sid);
      const rep = representativeEvent(group);
      const frames: Frame[] = rep?.frames ? rep.frames.slice(0, 5) : [];
      const occurrencesAll = group.occurrenceEventIds.map((id) => st!.eventsById.get(id)).filter((e): e is NonNullable<typeof e> => !!e);
      const occurrenceSamples = occurrencesAll.slice(0, 5).map((e) => ({ eventId: e.id, ts: e.ts, navId: e.navId, pageUrl: e.pageUrl }));
      const first = occurrencesAll[0];
      let breadcrumbs: Breadcrumb[] = [];
      if (st.breadcrumbById.size > 0) {
        if (first) {
          const firstMs = Date.parse(first.ts) || 0;
          breadcrumbs = st.breadcrumbs
            .filter((b) => b.navId === first.navId && (Date.parse(b.ts) || 0) <= firstMs)
            .slice(-10);
        }
        if (breadcrumbs.length === 0) {
          breadcrumbs = st.breadcrumbs.filter((b) => b.navId === (rep?.navId ?? 1)).slice(-10);
        }
      }
      const related = group.relatedGroupIds
        .map((id) => st!.groups.get(id))
        .filter((g): g is ErrorGroup => !!g)
        .map((g) => ({ id: g.id, severity: g.noise ? ("low" as const) : g.severity, title: g.title }));

      const data = {
        format: FORMAT,
        sessionId: sid,
        sessionUrl: st.session.url,
        generatedAt: now(),
        group: summary,
        frames,
        occurrenceSamples,
        occurrences: { count: group.count, firstSeen: group.firstSeen, lastSeen: group.lastSeen, navIds: group.navIds },
        breadcrumbs,
        related,
      };

      // Markdown detail block
      const lines: string[] = [`## Error ${args.errorId} — ${st.session.url}`, ""];
      lines.push(groupLinesMarkdown(group, Number.isFinite(rank) ? rank : 1));
      if (group.trigger) {
        lines.push(
          group.trigger.type === "click"
            ? `    trigger: click${group.trigger.label ? ` "${group.trigger.label}"` : ""} (${group.trigger.selector})`
            : group.trigger.type === "submit"
              ? `    trigger: submit (${group.trigger.selector})`
              : "",
        );
      }
      lines.push(`    message: ${group.message}`);
      if (frames.length) {
        lines.push("    frames:");
        for (const f of frames) {
          const pos = f.line !== undefined ? `:${f.line}${f.column !== undefined ? `:${f.column}` : ""}` : "";
          lines.push(f.fn ? `      at ${f.fn} (${f.file ?? "?"}${pos})` : `      at ${f.file ?? "?"}${pos}`);
        }
      } else if (summary.location?.file) {
        lines.push("    frames: (no stack frames captured — see location above)");
      }
      const r = group.request;
      if (r) {
        const outcome = r.status !== undefined ? String(r.status) : (r.failure ?? "failed");
        lines.push(`    request: ${r.method.toUpperCase()} ${r.url} → ${outcome}${r.durationMs !== undefined ? ` · ${Math.round(r.durationMs)} ms` : ""}${r.contentType ? ` · ${r.contentType.split(";")[0]}` : ""}`);
        if (r.requestBodyPreview) lines.push(`    body (redacted): ${r.requestBodyPreview.slice(0, 400)}`);
        if (r.responseBodyPreview) lines.push(`    response (redacted): ${r.responseBodyPreview.slice(0, 400)}`);
      }
      if (group.hint) lines.push(`    hint (heuristic): ${group.hint}`);
      if (related.length) {
        lines.push(`    related: ${related.map((x) => `${x.id} (${x.severity.toUpperCase()} ${x.title})`).join("; ")}`);
      }
      lines.push(`    occurrences: ×${group.count} · first ${group.firstSeen} · last ${group.lastSeen} · nav ${group.navIds.join(",") || group.lastNavId}`);
      for (const o of occurrenceSamples) {
        lines.push(`      - ${o.ts} (nav ${o.navId}) ${o.pageUrl}`);
      }
      if (breadcrumbs.length) {
        lines.push("    breadcrumbs before first occurrence:");
        for (const b of breadcrumbs) lines.push(`      - ${breadcrumbLine(b)}`);
      }

      return okResult(lines.join("\n"), data as unknown as Record<string, unknown>);
    }),
  );

  // ---- wait_for_errors ----
  server.registerTool(
    "wait_for_errors",
    {
      title: "Wait for new browser errors",
      description:
        "Blocks until new errors/groups arrive for the session (e.g. after asking the user to reload or retry), or until timeout, or until the session is cleared. Returns the same ranked report as get_errors. Loop only a few times, then ask the user to reproduce.",
      inputSchema: z
        .object({
          sessionId: z.string().optional(),
          afterSeq: z.number().int().optional(),
          timeoutMs: z.number().optional(),
          until: z.enum(["change", "new-error", "group-count-change"]).optional(),
        })
        .strict(),
      outputSchema: looseOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    wrap(async (args) => {
      if (args.timeoutMs !== undefined && (!Number.isFinite(args.timeoutMs) || args.timeoutMs < 0 || args.timeoutMs > 60000)) {
        return errResult("TIMEOUT_INVALID", `timeoutMs must be between 0 and 60000; got ${args.timeoutMs}`);
      }
      if (args.afterSeq !== undefined && args.afterSeq < 0) {
        return errResult("INVALID_ARGUMENT", "afterSeq must be >= 0");
      }
      const r = resolveSession(store, args.sessionId);
      if (!r.ok) return r.result;
      const sid = r.st.session.id;
      const timeoutMs = args.timeoutMs ?? 15000;
      const latestBefore = store.lastSeq(sid);
      const res = await store.waitFor({
        sessionId: sid,
        afterSeq: args.afterSeq ?? 0,
        timeoutMs,
        until: args.until ?? "change",
      });
      // Re-resolve: session could theoretically be evicted while waiting.
      const st = store.getSession(sid);
      if (!st) return errResult("NO_SUCH_SESSION", `Session "${sid}" is no longer available.`);
      const report = buildErrors(store, st, { limit: 20 }, now());
      const { markdown, ...reportRest } = report as { markdown: string } & Record<string, unknown>;
      const data = {
        format: FORMAT,
        sessionId: sid,
        changed: res.changed,
        reason: res.reason,
        latestSeq: res.latestSeq,
        previousLatestSeq: latestBefore,
        report: reportRest,
      };
      const head = res.changed
        ? `Wait: ${res.reason} · latestSeq ${res.latestSeq}\n\n`
        : `Wait: timeout after ${timeoutMs} ms (no qualifying change) · latestSeq ${res.latestSeq}\n\n`;
      return okResult(head + markdown, data as unknown as Record<string, unknown>);
    }),
  );

  // ---- clear_errors ----
  server.registerTool(
    "clear_errors",
    {
      title: "Clear captured errors/findings (round reset)",
      description:
        "Clears captured error events/groups and/or findings for a session to start a fresh debug round. This is a reset only — it is NOT proof a fix worked. To verify a fix, reload and compare with wait_for_errors/get_errors (resolved = not re-observed).",
      inputSchema: z
        .object({
          sessionId: z.string().optional(),
          scope: z.enum(["errors", "findings", "all"]).optional(),
        })
        .strict(),
      outputSchema: looseOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    wrap(async (args) => {
      const r = resolveSession(store, args.sessionId);
      if (!r.ok) return r.result;
      const scope = args.scope ?? "all";
      const res = store.clear(r.st.session.id, scope);
      const data = { format: FORMAT, sessionId: r.st.session.id, scope, cleared: res };
      const text = `Cleared ${res.errors} error event(s) and ${res.findings} finding(s) for ${r.st.session.id} (scope: ${scope}). Session kept; session data is unchanged in the browser. This is a round reset, not fix verification.`;
      return okResult(text, data as unknown as Record<string, unknown>);
    }),
  );
}
