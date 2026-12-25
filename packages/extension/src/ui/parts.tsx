// Small shared building blocks for the side panel and options page. Styling only: no state from
// the service worker and no chrome APIs here.

import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactElement, ReactNode } from "react";
import type { Severity } from "@inspect/core";
import type { ConnectionView } from "../lib/ui-types.js";
import { connectionText, connectionTone } from "./connection.js";

const BUTTON = "inline-flex items-center justify-center rounded-lg text-sm font-semibold transition-colors motion-reduce:transition-none disabled:opacity-50";
const VARIANTS = {
  primary: "bg-accent text-on-accent enabled:hover:bg-accent-hover",
  secondary: "border border-control bg-canvas text-ink enabled:hover:bg-subtle",
  danger: "text-critical enabled:hover:bg-critical-tint",
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: keyof typeof VARIANTS;
  small?: boolean;
}

export function Button({ variant = "secondary", small = false, className = "", ...rest }: ButtonProps): ReactElement {
  return <button type="button" className={`${BUTTON} ${VARIANTS[variant]} ${small ? "min-h-9 px-3" : "min-h-11 px-4"} ${className}`} {...rest} />;
}

export function TextInput({ className = "", ...rest }: InputHTMLAttributes<HTMLInputElement>): ReactElement {
  return (
    <input
      className={`min-h-11 min-w-0 rounded-lg border border-control bg-canvas px-3 text-sm text-ink placeholder:text-muted disabled:bg-subtle disabled:text-muted ${className}`}
      {...rest}
    />
  );
}

/** Track and thumb only; the parent supplies the switch role or checkbox. */
export function SwitchTrack({ on }: { on: boolean }): ReactElement {
  return (
    <span
      aria-hidden="true"
      className={`flex h-6 w-10.5 shrink-0 items-center rounded-full border border-transparent p-0.5 transition-colors motion-reduce:transition-none ${on ? "bg-accent" : "bg-control"}`}
    >
      <span className={`size-4.5 rounded-full bg-canvas transition-transform motion-reduce:transition-none ${on ? "translate-x-4.5" : ""}`} />
    </span>
  );
}

const SEVERITY_LABEL: Record<Severity, string> = { critical: "Critical", high: "High", medium: "Medium", low: "Low", info: "Info" };
const SEVERITY_STYLE: Record<Severity, string> = {
  critical: "bg-critical text-on-critical",
  high: "bg-critical-tint text-critical",
  medium: "bg-warning-tint text-warning",
  low: "bg-subtle text-muted ring-1 ring-line ring-inset",
  info: "bg-subtle text-muted ring-1 ring-line ring-inset",
};

export function SeverityTag({ severity }: { severity: Severity }): ReactElement {
  return (
    <span data-severity={severity} className={`rounded px-1.5 py-0.5 text-xs font-semibold ${SEVERITY_STYLE[severity]}`}>
      {SEVERITY_LABEL[severity]}
    </span>
  );
}

const DOT: Record<ReturnType<typeof connectionTone>, string> = {
  ok: "bg-success",
  idle: "bg-control",
  warn: "border-2 border-warning",
  bad: "border-2 border-critical",
};

/** Filled dot when running, hollow when something is wrong, so state is not colour-only; the text always says it. */
export function ConnectionStatus({ connection, className = "" }: { connection: ConnectionView; className?: string }): ReactElement {
  return (
    <span role="status" data-testid="connection" data-state={connection.state} className={`flex items-center gap-2 text-muted ${className}`}>
      <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${DOT[connectionTone(connection.state)]}`} />
      {connectionText(connection)}
    </span>
  );
}

export function Notice({ children, tone = "plain", ...rest }: { children: ReactNode; tone?: "plain" | "warn"; role?: "status" | "alert" }): ReactElement {
  return (
    <div className={`rounded-lg px-3 py-2.5 text-sm ${tone === "warn" ? "bg-warning-tint text-ink" : "bg-subtle text-ink"}`} {...rest}>
      {children}
    </div>
  );
}

export function FieldError({ children }: { children: ReactNode }): ReactElement {
  return (
    <p role="alert" data-testid="field-error" className="text-sm font-medium text-critical">
      {children}
    </p>
  );
}

export function LoadState({ error, onRetry }: { error: string | null; onRetry: () => void }): ReactElement {
  if (!error) {
    return (
      <p role="status" className="p-6 text-muted">
        Loading Inspect…
      </p>
    );
  }
  return (
    <div role="alert" className="flex flex-col items-start gap-4 p-6">
      <p className="text-critical">{error}</p>
      <Button onClick={onRetry}>Try again</Button>
    </div>
  );
}
