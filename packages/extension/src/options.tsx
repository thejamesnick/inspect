// Options entry point. Fetches the typed options view from the service worker; never talks
// to the bridge or chrome.storage directly (D-022).

import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { OptionsView } from "./options-view.js";
import { LoadState } from "./ui/parts.js";
import { errorMessage, isErrorResponse, onStateChanged, sendUi } from "./ui/api.js";
import type { AllowlistView, Settings } from "./lib/protocol.js";
import type { ErrorResponse, OptionsState } from "./lib/ui-types.js";

type AllowlistResponse = AllowlistView & { ok: true; known: true };

function OptionsApp(): React.ReactElement {
  const [state, setState] = useState<OptionsState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const stateRef = useRef<OptionsState | null>(null);
  const pending = useRef(0);
  stateRef.current = state;

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const res = await sendUi<OptionsState | ErrorResponse>({ type: "inspect:get-options" });
      if (isErrorResponse(res)) {
        setLoadError(errorMessage(res, "Could not read Inspect options"));
        return;
      }
      setState(res);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Could not read Inspect options");
    }
  }, []);

  useEffect(() => {
    void refresh();
    const off = onStateChanged(() => {
      void refresh();
    });
    const poll = window.setInterval(() => {
      void refresh();
    }, 1000);
    return () => {
      off();
      window.clearInterval(poll);
    };
  }, [refresh]);

  // Confirmations describe something that just happened, so they do not linger.
  useEffect(() => {
    if (!message) return;
    const timer = window.setTimeout(() => setMessage(null), 4000);
    return () => window.clearTimeout(timer);
  }, [message]);

  const runAction = async (fn: () => Promise<string | null>, successMessage?: string): Promise<string | null> => {
    pending.current += 1;
    setBusy(true);
    try {
      const err = await fn();
      if (err) return err;
      if (successMessage) setMessage(successMessage);
      await refresh();
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : "Request failed";
    } finally {
      pending.current = Math.max(0, pending.current - 1);
      setBusy(pending.current > 0);
    }
  };

  const actions = {
    onSaveToken: (token: string): Promise<string | null> =>
      runAction(async () => {
        const res = await sendUi<{ ok: true } | ErrorResponse>({ type: "inspect:set-token", token });
        return isErrorResponse(res) ? errorMessage(res, "Could not save the pairing token") : null;
      }, "Pairing token saved."),

    onClearToken: (): void => {
      void runAction(async () => {
        const res = await sendUi<{ ok: true } | ErrorResponse>({ type: "inspect:clear-token" });
        return isErrorResponse(res) ? errorMessage(res, "Could not remove the pairing token") : null;
      }, "Pairing token removed.").then((err) => {
        if (err) setMessage(err);
      });
    },

    onSavePort: (port: number): Promise<string | null> =>
      runAction(async () => {
        const res = await sendUi<{ ok: true } | ErrorResponse>({ type: "inspect:set-port", port });
        return isErrorResponse(res) ? errorMessage(res, "Could not save the bridge port") : null;
      }, "Bridge port saved."),

    onRemoveSite: (origin: string): void => {
      void runAction(async () => {
        const res = await sendUi<{ ok: true } | ErrorResponse>({ type: "inspect:remove-site", origin });
        return isErrorResponse(res) ? errorMessage(res, "Could not remove the site") : null;
      }, `Capture disabled for ${origin}.`).then((err) => {
        if (err) setMessage(err);
      });
    },

    onAddAllowEntry: (entry: string): Promise<string | null> =>
      runAction(async () => {
        const current = stateRef.current;
        if (!current) return "Options are still loading";
        const res = await sendUi<AllowlistResponse | ErrorResponse>({
          type: "inspect:set-allowlist",
          entries: [...current.allowlist.entries, entry],
        });
        return isErrorResponse(res) ? errorMessage(res, "Could not update the allowlist") : null;
      }, "Allowlist updated."),

    onRemoveAllowEntry: (entry: string): Promise<string | null> =>
      runAction(async () => {
        const current = stateRef.current;
        if (!current) return "Options are still loading";
        const res = await sendUi<AllowlistResponse | ErrorResponse>({
          type: "inspect:set-allowlist",
          entries: current.allowlist.entries.filter((e) => e !== entry),
        });
        return isErrorResponse(res) ? errorMessage(res, "Could not update the allowlist") : null;
      }, "Allowlist updated."),

    onSetSettings: (patch: Partial<Settings>): void => {
      void runAction(async () => {
        const res = await sendUi<{ ok: true; settings?: Settings } | ErrorResponse>({ type: "inspect:set-settings", settings: patch });
        return isErrorResponse(res) ? errorMessage(res, "Could not save settings") : null;
      }).then((err) => {
        if (err) setMessage(err);
      });
    },
  };

  if (!state) return <LoadState error={loadError} onRetry={() => void refresh()} />;

  return <OptionsView state={state} actions={actions} busy={busy} message={message ?? loadError} />;
}

const rootEl = document.getElementById("root");
if (rootEl) createRoot(rootEl).render(<OptionsApp />);
