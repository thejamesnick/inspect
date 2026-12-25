// Presentational options page (pairing, capture sites, allowlist, exposure checks, port).
// All state comes from the service worker's typed view; forms never display a stored token.

import { useEffect, useState, type FormEvent, type ReactElement, type ReactNode } from "react";
import { connectionHelp } from "./ui/connection.js";
import { PairingForm } from "./ui/pairing-form.js";
import { Button, ConnectionStatus, FieldError, Notice, SwitchTrack, TextInput } from "./ui/parts.js";
import { validateAllowOrigin } from "./lib/util.js";
import type { Settings } from "./lib/protocol.js";
import type { OptionsState } from "./lib/ui-types.js";

export interface OptionsActions {
  onSaveToken?: (token: string) => Promise<string | null>;
  onClearToken?: () => void;
  onSavePort?: (port: number) => Promise<string | null>;
  onRemoveSite?: (origin: string) => void;
  onAddAllowEntry?: (entry: string) => Promise<string | null>;
  onRemoveAllowEntry?: (entry: string) => Promise<string | null>;
  onSetSettings?: (patch: Partial<Settings>) => void;
}

export interface OptionsViewProps {
  state: OptionsState;
  actions?: OptionsActions;
  busy?: boolean;
  message?: string | null;
}

const CODE = "font-mono text-[0.93em] text-ink";

function Section({ id, title, intro, children }: { id: string; title: string; intro?: ReactNode; children: ReactNode }): ReactElement {
  return (
    <section aria-labelledby={id} className="grid gap-x-10 gap-y-4 border-b border-line py-8 md:grid-cols-[14rem_minmax(0,1fr)]">
      <div className="flex flex-col gap-1.5">
        <h2 id={id} className="text-base font-semibold">
          {title}
        </h2>
        {intro && <p className="text-muted">{intro}</p>}
      </div>
      <div className="flex min-w-0 flex-col gap-4">{children}</div>
    </section>
  );
}

function OriginRow({ origin, children }: { origin: string; children: ReactNode }): ReactElement {
  return (
    <li className="flex min-h-12 items-center justify-between gap-3 border-b border-line py-1 pr-1 pl-4 last:border-b-0">
      <code className="font-mono text-[0.8125rem] wrap-anywhere">{origin}</code>
      {children}
    </li>
  );
}

function Toggle(props: { id: string; name: string; title: string; text: string; checked: boolean; disabled: boolean; onChange: (on: boolean) => void }): ReactElement {
  const { id, name, title, text, checked, disabled, onChange } = props;
  return (
    <label className="flex items-center gap-4 rounded-lg py-1 has-focus-visible:outline-2 has-focus-visible:outline-offset-4 has-focus-visible:outline-accent">
      <span className="flex flex-1 flex-col gap-0.5">
        <strong className="font-semibold">{title}</strong>
        <span className="text-muted">{text}</span>
      </span>
      <input id={id} name={name} type="checkbox" role="switch" className="sr-only" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <SwitchTrack on={checked} />
    </label>
  );
}

export function OptionsView({ state, actions = {}, busy = false, message = null }: OptionsViewProps): ReactElement {
  const [replacing, setReplacing] = useState(false);
  const [portInput, setPortInput] = useState(String(state.port));
  const [portError, setPortError] = useState<string | null>(null);
  const [allowInput, setAllowInput] = useState("");
  const [allowError, setAllowError] = useState<string | null>(null);

  useEffect(() => {
    setPortInput(String(state.port));
  }, [state.port]);

  useEffect(() => {
    if (state.tokenSet) setReplacing(false);
  }, [state.tokenSet]);

  const allow = state.allowlist;

  const submitPort = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const port = Number(portInput);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setPortError("Port must be a whole number between 1 and 65535");
      return;
    }
    const err = (await actions.onSavePort?.(port)) ?? null;
    setPortError(err);
  };

  const removeAllow = async (entry: string): Promise<void> => {
    setAllowError(null);
    const err = (await actions.onRemoveAllowEntry?.(entry)) ?? null;
    setAllowError(err);
  };

  const submitAllow = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const parsed = validateAllowOrigin(allowInput);
    if (!parsed.ok) {
      setAllowError(parsed.error);
      return;
    }
    if (allow.effective.includes(parsed.origin)) {
      setAllowError("That origin is already in the allowlist.");
      return;
    }
    const err = (await actions.onAddAllowEntry?.(parsed.origin)) ?? null;
    if (err) {
      setAllowError(err);
      return;
    }
    setAllowError(null);
    setAllowInput("");
  };

  const help = connectionHelp(state.connection.state);

  return (
    <>
      <header className="sticky top-0 z-10 border-b border-line bg-canvas">
        <div className="mx-auto flex min-h-14 max-w-4xl items-center gap-2 px-6">
          <img src="icons/icon48.png" alt="" width={24} height={24} />
          <h1 className="flex-1 text-base font-semibold">
            Inspect <span className="font-normal text-muted">Settings</span>
          </h1>
          <span className="text-xs text-muted tabular-nums">Version {state.version}</span>
        </div>
      </header>
      <main className="mx-auto max-w-4xl px-6 pb-10">
        <div role="status" data-testid="message" className={message ? "fixed inset-x-0 bottom-6 mx-auto w-fit max-w-[90vw] rounded-lg bg-ink px-4 py-3 font-medium text-canvas" : ""}>
          {message}
        </div>

        <Section id="pairing-heading" title="Pairing" intro="Links this browser to Inspect on this computer, so your coding agent can read what it captures.">
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <ConnectionStatus connection={state.connection} className="font-medium text-ink!" />
              <span data-testid="bridge-address" className="font-mono text-xs text-muted">
                127.0.0.1:{state.port}
                {state.connection.state === "connected" && state.connection.serverVersion ? ` · v${state.connection.serverVersion}` : ""}
              </span>
            </div>
            {help && <p className="text-muted">{help}</p>}
          </div>
          {state.tokenSet && !replacing ? (
            <div className="flex flex-wrap items-center gap-2">
              <span aria-label="Pairing token stored (hidden)" className="mr-2 font-mono tracking-widest text-muted">
                ••••••••••••••••••••
              </span>
              <Button disabled={busy} onClick={() => setReplacing(true)}>
                Replace
              </Button>
              <Button
                variant="danger"
                disabled={busy}
                onClick={() => {
                  setReplacing(false);
                  actions.onClearToken?.();
                }}
              >
                Remove
              </Button>
            </div>
          ) : (
            <PairingForm
              submitLabel={state.tokenSet ? "Save token" : "Pair"}
              busy={busy}
              onSave={actions.onSaveToken}
              onSaved={() => setReplacing(false)}
              onCancel={state.tokenSet ? () => setReplacing(false) : undefined}
            />
          )}
        </Section>

        <Section id="sites-heading" title="Sites with capture on" intro="Inspect only watches sites you turn on yourself.">
          {state.sites.length === 0 ? (
            <Notice>No sites yet. Open a page, click the Inspect icon and turn on capture.</Notice>
          ) : (
            <ul className="rounded-lg border border-line">
              {state.sites.map((origin) => (
                <OriginRow key={origin} origin={origin}>
                  <Button small variant="danger" disabled={busy} aria-label={`Remove ${origin}`} onClick={() => actions.onRemoveSite?.(origin)}>
                    Remove
                  </Button>
                </OriginRow>
              ))}
            </ul>
          )}
        </Section>

        <Section
          id="allowlist-heading"
          title="Allowlist"
          intro="Sites Inspect may send its own test requests to, once active checks are available. Only you can change this list. Your agent can’t."
        >
          {!allow.known && (
            <Notice tone="warn" role="status">
              Allowlist unavailable while Inspect isn’t connected. Pair it and open your coding agent to edit the list.
            </Notice>
          )}
          <ul className="rounded-lg border border-line">
            {allow.defaults.map((entry) => (
              <OriginRow key={`default:${entry}`} origin={entry}>
                <span className="shrink-0 pr-2 text-xs text-muted">Built in</span>
              </OriginRow>
            ))}
            {allow.known &&
              allow.entries.map((entry) => (
                <OriginRow key={`user:${entry}`} origin={entry}>
                  <Button small variant="danger" disabled={busy} aria-label={`Remove ${entry}`} onClick={() => void removeAllow(entry)}>
                    Remove
                  </Button>
                </OriginRow>
              ))}
          </ul>
          <form className="flex flex-col gap-2" onSubmit={(e) => void submitAllow(e)}>
            <label htmlFor="allow-origin" className="font-semibold">
              Add a site
            </label>
            <div className="flex flex-wrap gap-2">
              <TextInput
                id="allow-origin"
                type="text"
                spellCheck={false}
                placeholder="https://staging.example.com"
                value={allowInput}
                disabled={busy || !allow.known}
                onChange={(e) => setAllowInput(e.target.value)}
                className="flex-[1_1_12rem] font-mono"
              />
              <Button type="submit" disabled={busy || !allow.known || !allowInput.trim()}>
                Add site
              </Button>
            </div>
            {allowError && <FieldError>{allowError}</FieldError>}
          </form>
        </Section>

        <Section id="checks-heading" title="Exposure checks" intro="What Inspect looks for while capture is on.">
          <Toggle
            id="passive-script-scan"
            name="passiveScriptScan"
            title="Scan scripts for secrets"
            text="Reads your site’s own scripts again once per page load."
            checked={state.settings.passiveScriptScan}
            disabled={busy}
            onChange={(on) => actions.onSetSettings?.({ passiveScriptScan: on })}
          />
          <Toggle
            id="strict-localhost"
            name="strictLocalhost"
            title="Check headers on localhost"
            text="Applies the security header checks to local sites too."
            checked={state.settings.strictLocalhost}
            disabled={busy}
            onChange={(on) => actions.onSetSettings?.({ strictLocalhost: on })}
          />
          <Toggle
            id="include-info"
            name="includeInfo"
            title="Show minor findings"
            text="Includes info-level findings, such as a server showing its version."
            checked={state.settings.includeInfo}
            disabled={busy}
            onChange={(on) => actions.onSetSettings?.({ includeInfo: on })}
          />
        </Section>

        <Section
          id="port-heading"
          title="Advanced"
          intro={
            <>
              Change the port only if you run Inspect with <code className={CODE}>INSPECT_BRIDGE_PORT</code>.
            </>
          }
        >
          <form className="flex flex-col gap-2" onSubmit={(e) => void submitPort(e)}>
            <label htmlFor="bridge-port" className="font-semibold">
              Port
            </label>
            <div className="flex flex-wrap gap-2">
              <TextInput
                id="bridge-port"
                type="number"
                min={1}
                max={65535}
                inputMode="numeric"
                value={portInput}
                disabled={busy}
                onChange={(e) => setPortInput(e.target.value)}
                className="w-32 tabular-nums"
              />
              <Button type="submit" disabled={busy}>
                Save port
              </Button>
            </div>
            {portError && <FieldError>{portError}</FieldError>}
          </form>
        </Section>

        <footer className="pt-6 text-muted">
          Everything stays on this computer: no telemetry, no remote assets, no cloud. Captured data is kept in memory and never saved to disk by the extension.
        </footer>
      </main>
    </>
  );
}
