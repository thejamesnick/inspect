// Token form shared by the panel's first-run screen and the options page. The token is held only
// in this input until it is sent to the service worker, and is never displayed.

import { useState, type FormEvent, type ReactElement } from "react";
import { Button, FieldError, TextInput } from "./parts.js";

export interface PairingFormProps {
  submitLabel: string;
  busy: boolean;
  onSave?: (token: string) => Promise<string | null>;
  onCancel?: () => void;
  onSaved?: () => void;
}

export function PairingForm({ submitLabel, busy, onSave, onCancel, onSaved }: PairingFormProps): ReactElement {
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const value = token.trim();
    if (!value) {
      setError("Run pnpm pair in the Inspect folder, then paste it here");
      return;
    }
    const err = (await onSave?.(value)) ?? null;
    setError(err);
    if (err) return;
    setToken("");
    onSaved?.();
  };

  return (
    <form className="flex flex-col gap-2" onSubmit={(e) => void submit(e)}>
      <label htmlFor="bridge-token" className="font-semibold">
        Pairing token
      </label>
      <div className="flex flex-wrap gap-2">
        <TextInput
          id="bridge-token"
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder="Paste your token"
          aria-describedby="bridge-token-help"
          value={token}
          disabled={busy}
          onChange={(e) => setToken(e.target.value)}
          className="flex-[1_1_12rem]"
        />
        <Button type="submit" variant="primary" disabled={busy || !token.trim()}>
          {submitLabel}
        </Button>
        {onCancel && (
          <Button disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
      <p id="bridge-token-help" className="text-muted">
        Run <code className="font-mono text-[0.93em] text-ink">pnpm pair</code> in the Inspect folder to copy it. It stays on this computer.
      </p>
      {error && <FieldError>{error}</FieldError>}
    </form>
  );
}
