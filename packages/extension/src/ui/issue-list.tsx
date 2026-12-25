// Error and exposure rows for the side panel. Captured strings are rendered as text only, and
// findings carry masked evidence only.

import type { ReactElement, ReactNode } from "react";
import type { Confidence, ErrorCategory, FindingWhere, Severity } from "@inspect/core";
import type { PanelErrorView, PanelFindingView, StepView } from "../lib/ui-types.js";
import { Button, SeverityTag } from "./parts.js";

const CATEGORY: Record<ErrorCategory, string> = {
  exception: "Crash",
  rejection: "Unhandled promise",
  console: "Console message",
  network: "Failed request",
  csp: "Blocked by security policy",
};

const PLACE: Record<FindingWhere["location"], string> = {
  document: "Page HTML",
  script: "Script",
  sourcemap: "Source map",
  header: "Response header",
  cookie: "Cookie",
  storage: "Browser storage",
  "response-body": "Response",
  "request-url": "Request URL",
  "inline-script": "Inline script",
  other: "Page",
};

const CONFIDENCE: Record<Confidence, string> = {
  certain: "Matches a known pattern exactly.",
  likely: "Likely, but check it yourself.",
  possible: "Possible. This may be a false alarm.",
};

const at = (place: string, line?: number): string => (line === undefined ? place : `${place}:${line}`);

interface ListProps {
  openId: string | null;
  onToggle: (id: string) => void;
  copiedId?: string | null;
  onCopy?: (id: string) => void;
}

function Row(props: { copyLabel: string; copied: boolean; onCopy?: (id: string) => void; id: string; severity: Severity; title: string; meta: ReactNode; open: boolean; onToggle: () => void; children: ReactNode }): ReactElement {
  const { copyLabel, copied, onCopy, id, severity, title, meta, open, onToggle, children } = props;
  const bodyId = `detail-${id}`;
  return (
    <li className="border-b border-line">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={onToggle}
        className="focus-inset flex w-full items-start gap-3 px-4 py-3 text-left hover:bg-subtle"
      >
        <span className="flex min-w-0 flex-1 flex-col gap-1.5">
          <span className={`font-semibold wrap-anywhere ${open ? "" : "line-clamp-2"}`}>{title}</span>
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
            <SeverityTag severity={severity} />
            {meta}
          </span>
        </span>
        <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className="mt-0.5 size-4 shrink-0 text-muted">
          <path d={open ? "M4 10l4-4 4 4" : "M4 6l4 4 4-4"} />
        </svg>
      </button>
      <div id={bodyId} hidden={!open} className="px-4 pt-1 pb-4">
        {open && (
          <div className="flex flex-col gap-3">
            {children}
            <Button small className="self-start" onClick={() => onCopy?.(id)}>
              {copied ? "Copied" : copyLabel}
            </Button>
          </div>
        )}
      </div>
    </li>
  );
}

function Steps({ steps }: { steps: StepView[] }): ReactElement {
  return (
    <ol aria-label="What happened" className="flex flex-col">
      {steps.map((step, i) => {
        const last = i === steps.length - 1;
        return (
          <li key={i} className="grid grid-cols-[0.625rem_minmax(0,1fr)] gap-3">
            <span aria-hidden="true" className="flex flex-col items-center">
              <span className={`mt-1.5 size-2.5 shrink-0 rounded-full border-2 ${last ? "border-critical bg-critical" : "border-control"}`} />
              {!last && <span className="mt-1.5 w-px flex-1 bg-line" />}
            </span>
            <span className={`flex flex-col wrap-anywhere ${last ? "" : "pb-3"}`}>
              <span className="text-xs text-muted">{step.label}</span>
              <span className={step.code ? "font-mono text-[0.8125rem]" : ""}>{step.text}</span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function Evidence({ children }: { children: string }): ReactElement {
  return <code className="block rounded-md bg-subtle px-3 py-2 font-mono text-xs/5 whitespace-pre-wrap wrap-anywhere">{children}</code>;
}

export function ErrorList({ errors, openId, onToggle, copiedId, onCopy }: ListProps & { errors: PanelErrorView[] }): ReactElement {
  return (
    <ul>
      {errors.map((e) => {
        const where = e.location?.file ? at(e.location.file, e.location.line) : null;
        const steps = [...e.steps];
        // A failed request is already the last step of its own trail; anything else ends with the error itself.
        if (steps.length > 0 && e.category !== "network") {
          const place = where && e.location?.fn ? `${where} in ${e.location.fn}` : where;
          steps.push({ label: "Then this error", text: place ?? CATEGORY[e.category], code: !!place });
        }
        return (
          <Row
            key={e.id}
            id={e.id}
            severity={e.severity}
            title={e.title}
            open={openId === e.id}
            onToggle={() => onToggle(e.id)}
            copyLabel="Copy this error"
            copied={copiedId === e.id}
            onCopy={onCopy}
            meta={
              <>
                {where ? <span className="font-mono wrap-anywhere">{where}</span> : <span>{CATEGORY[e.category]}</span>}
                {e.count > 1 && <span className="tabular-nums">{e.count} times</span>}
              </>
            }
          >
            {steps.length > 0 && <Steps steps={steps} />}
            {e.request?.response && (
              <div className="flex flex-col gap-1">
                <span className="text-xs text-muted">Response</span>
                <Evidence>{e.request.response}</Evidence>
              </div>
            )}
            {e.hint && (
              <p>
                <strong className="font-semibold">Possible cause:</strong> {e.hint}
              </p>
            )}
            {steps.length === 0 && !e.request?.response && !e.hint && <p className="text-muted">Nothing else was recorded for this error.</p>}
          </Row>
        );
      })}
    </ul>
  );
}

export function FindingList({ findings, openId, onToggle, copiedId, onCopy }: ListProps & { findings: PanelFindingView[] }): ReactElement {
  return (
    <ul>
      {findings.map((f) => (
        <Row
          key={f.id}
          id={f.id}
          severity={f.severity}
          title={f.title}
          open={openId === f.id}
          onToggle={() => onToggle(f.id)}
          copyLabel="Copy this finding"
          copied={copiedId === f.id}
          onCopy={onCopy}
          meta={
            <>
              <span>{PLACE[f.where.location]}</span>
              <span className="font-mono wrap-anywhere">{f.path === "/" && f.where.line !== undefined ? `line ${f.where.line}` : at(f.path, f.where.line)}</span>
            </>
          }
        >
          <Evidence>{f.maskedEvidence}</Evidence>
          {f.description && <p>{f.description}</p>}
          {f.remediation && (
            <p>
              <strong className="font-semibold">Fix:</strong> {f.remediation}
            </p>
          )}
          <p className="text-xs text-muted">{CONFIDENCE[f.confidence]}</p>
        </Row>
      ))}
    </ul>
  );
}
