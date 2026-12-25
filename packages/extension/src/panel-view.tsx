// Presentational view for the popup and the sidebar. All data is sanitized view state from the service worker;
// captured strings are rendered as text only (never HTML). See Docs/UX-and-Workflows.md.

import { useState, type ReactElement, type ReactNode } from "react";
import { connectionHelp, needsPairing } from "./ui/connection.js";
import { ErrorList, FindingList } from "./ui/issue-list.js";
import { PairingForm } from "./ui/pairing-form.js";
import { Button, ConnectionStatus, Notice, SwitchTrack } from "./ui/parts.js";
import type { PanelState } from "./lib/ui-types.js";

export interface PanelActions {
  onToggleCapture?: (enabled: boolean) => void;
  /** Copies one error or finding when given its id, otherwise everything on the page. */
  onCopyReport?: (itemId?: string) => void;
  onClear?: () => void;
  onOpenOptions?: () => void;
  onOpenSidebar?: () => void;
  onCloseSidebar?: () => void;
  onSaveToken?: (token: string) => Promise<string | null>;
}

export interface PanelViewProps {
  state: PanelState;
  /** The popup sizes itself to its content (Chrome allows 600 px); the sidebar fills its height. */
  surface?: "popup" | "sidebar";
  actions?: PanelActions;
  busy?: boolean;
  /** What was just copied: an item id, or "all". */
  copied?: string | null;
  message?: string | null;
}

type Tab = "errors" | "exposure";

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

function IconButton({ label, disabled, onClick, children }: { label: string; disabled?: boolean; onClick?: () => void; children: ReactNode }): ReactElement {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={() => onClick?.()}
      className="grid size-11 place-items-center rounded-lg text-muted enabled:hover:bg-subtle enabled:hover:text-ink disabled:opacity-50"
    >
      <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className="size-5">
        {children}
      </svg>
    </button>
  );
}

function Message({ title, children }: { title: string; children: ReactNode }): ReactElement {
  return (
    <div className="flex flex-col items-start gap-2 px-4 py-8">
      <h2 className="text-lg/6 font-semibold text-balance">{title}</h2>
      {children}
    </div>
  );
}

function Pairing({ state, busy, actions, onSkip }: { state: PanelState; busy: boolean; actions: PanelActions; onSkip: () => void }): ReactElement {
  const rejected = state.connection.state === "rejected";
  return (
    <main className="flex flex-1 flex-col gap-6 overflow-y-auto border-t border-line px-4 py-6">
      <div className="flex flex-col gap-2">
        <h2 className="text-lg/6 font-semibold text-balance">{rejected ? "That token didn’t work" : "Connect Inspect to your coding agent"}</h2>
        <p className="text-muted">
          {rejected ? connectionHelp("rejected") : "You only do this once. It works with Claude, Codex, OpenCode or any agent that supports MCP."}
        </p>
      </div>
      <PairingForm submitLabel="Connect" busy={busy} onSave={actions.onSaveToken} />
      <Button className="self-start" onClick={onSkip}>
        Continue without an agent
      </Button>
    </main>
  );
}

export function PanelView({ state, surface = "sidebar", actions = {}, busy = false, copied = null, message = null }: PanelViewProps): ReactElement {
  const { tab, connection, summary } = state;
  const [view, setView] = useState<Tab>("errors");
  // undefined = nothing chosen yet, so the most important error starts open.
  const [openId, setOpenId] = useState<string | null | undefined>(undefined);
  const [pairing, setPairing] = useState<"auto" | "open" | "skipped">("auto");

  const canCapture = tab.isHttp && !!tab.origin;
  const hasData = summary.groups > 0 || summary.findings > 0;
  const unpaired = needsPairing(connection.state);
  const showPairing = unpaired && (pairing === "open" || (pairing === "auto" && !tab.enabled && !hasData));
  const help = connectionHelp(connection.state);
  const shownOpenId = openId === undefined ? (state.groups[0]?.id ?? null) : openId;
  const toggleRow = (id: string): void => setOpenId(shownOpenId === id ? null : id);
  const selectTab = (next: Tab): void => {
    setView(next);
    setOpenId(null);
  };

  const tabButton = (id: Tab, label: string, count: number): ReactElement => (
    <button
      type="button"
      aria-pressed={view === id}
      onClick={() => selectTab(id)}
      className={`focus-inset min-h-11 border-b-2 ${view === id ? "border-accent font-semibold text-ink" : "border-transparent font-medium text-muted hover:text-ink"}`}
    >
      {label} <span className="tabular-nums">{count}</span>
    </button>
  );

  return (
    <div className={`flex flex-col ${surface === "popup" ? "max-h-[600px] w-95" : "h-screen min-w-70"}`}>
      <header className="flex items-center py-2 pr-2 pl-4">
        <img src="icons/icon48.png" alt="" width={24} height={24} />
        <h1 className="ml-2 flex-1 text-base font-semibold">Inspect</h1>
        <IconButton label="Settings" onClick={actions.onOpenOptions}>
          <path d="M3 6h7M14 6h3M3 14h3M10 14h7" />
          <circle cx="12" cy="6" r="2" />
          <circle cx="8" cy="14" r="2" />
        </IconButton>
        {surface === "popup" ? (
          <IconButton label="Open as sidebar" disabled={tab.id === null} onClick={actions.onOpenSidebar}>
            <rect x="3" y="4" width="14" height="12" rx="2" />
            <path d="M12 4v12" />
          </IconButton>
        ) : (
          <IconButton label="Close sidebar" onClick={actions.onCloseSidebar}>
            <path d="M5 5l10 10M15 5L5 15" />
          </IconButton>
        )}
      </header>

      {showPairing ? (
        <Pairing state={state} busy={busy} actions={actions} onSkip={() => setPairing("skipped")} />
      ) : (
        <>
          <div className="flex items-center gap-3 px-4 pb-3">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <span className="font-mono text-[0.8125rem] wrap-anywhere">{tab.origin ? tab.origin.replace(/^https?:\/\//, "") : "No website open"}</span>
              <ConnectionStatus connection={connection} className="text-xs" />
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={tab.enabled}
              aria-label="Capture on this site"
              disabled={!canCapture || busy}
              onClick={() => actions.onToggleCapture?.(!tab.enabled)}
              className="flex min-h-11 items-center gap-2 rounded-lg font-medium disabled:opacity-50"
            >
              Capture
              <SwitchTrack on={tab.enabled} />
            </button>
          </div>

          {help && (
            <div className="px-4 pb-3">
              <Notice tone={connection.state === "unpaired" ? "plain" : "warn"}>
                <p>{help}</p>
                {unpaired && (
                  <Button small className="mt-2" onClick={() => setPairing("open")}>
                    {connection.state === "rejected" ? "Enter token" : "Pair now"}
                  </Button>
                )}
              </Notice>
            </div>
          )}

          <main className="flex min-h-0 flex-1 flex-col border-t border-line">
            {!canCapture ? (
              <Message title="Open a website to start">
                <p className="text-muted">Inspect only works on http and https pages, not on browser pages like this one.</p>
              </Message>
            ) : !tab.enabled && !hasData ? (
              <Message title="Capture is off for this site">
                <p className="text-muted">Turn it on to see errors, failed requests and exposed secrets as they happen. Inspect only watches sites you turn on.</p>
                <Button variant="primary" className="mt-2" disabled={busy} onClick={() => actions.onToggleCapture?.(true)}>
                  Turn on capture
                </Button>
              </Message>
            ) : (
              <>
                <div role="group" aria-label="Show" className="grid grid-cols-2 border-b border-line">
                  {tabButton("errors", "Errors", summary.groups)}
                  {tabButton("exposure", "Exposure", summary.findings)}
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto">
                  {!tab.enabled && (
                    <p className="border-b border-line bg-subtle px-4 py-2.5 text-xs text-muted">Capture is off for this site. These are from before you turned it off.</p>
                  )}
                  {view === "errors" ? (
                    summary.groups > 0 ? (
                      <>
                        <p data-testid="errors-summary" className="px-4 pt-3 text-xs text-muted tabular-nums">
                          {plural(summary.groups, "error", "errors")}, seen {plural(summary.events, "time", "times")}
                        </p>
                        <ErrorList errors={state.groups} openId={shownOpenId} onToggle={toggleRow} copiedId={copied} onCopy={actions.onCopyReport} />
                      </>
                    ) : (
                      <Message title="No errors so far">
                        <p className="text-muted">Use your site as normal. Anything that breaks shows up here.</p>
                      </Message>
                    )
                  ) : summary.findings > 0 ? (
                    <>
                      <p data-testid="findings-summary" className="px-4 pt-3 text-xs text-muted tabular-nums">
                        {plural(summary.findings, "finding", "findings")}
                        {summary.criticalFindings > 0 && `, ${summary.criticalFindings} critical`}
                      </p>
                      <FindingList findings={state.findings} openId={openId ?? null} onToggle={(id) => setOpenId(openId === id ? null : id)} copiedId={copied} onCopy={actions.onCopyReport} />
                    </>
                  ) : (
                    <Message title="Nothing exposed so far">
                      <p className="text-muted">Inspect checks what your site sends to the browser. An empty list doesn’t prove the site is secure.</p>
                    </Message>
                  )}
                </div>
              </>
            )}
          </main>

          <p role="status" data-testid="message" className={`px-4 text-sm ${message || copied ? "border-t border-line py-2.5" : ""} ${copied ? "font-medium text-success" : "text-muted"}`}>
            {copied ? "Copied. Paste it into your agent." : message}
          </p>
          {hasData && (
            <footer className="flex gap-2 border-t border-line p-3">
              <Button variant="primary" className="flex-1" disabled={busy} onClick={() => actions.onCopyReport?.()}>
                {copied === "all" ? "Copied" : "Copy all"}
              </Button>
              <Button disabled={busy} title="Clear captured errors and findings for this page" onClick={() => actions.onClear?.()}>
                Clear
              </Button>
            </footer>
          )}
        </>
      )}
    </div>
  );
}
