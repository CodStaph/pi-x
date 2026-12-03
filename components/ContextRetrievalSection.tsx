"use client";

import { useCallback, useEffect, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { RETRIEVAL_MODES, parseRetrievalMode, retrievalModeBody, type RetrievalMode } from "@/lib/context-retrieval/mode-options";

/**
 * The phase-3 switch: off / shadow / on.
 *
 * `shadow` is the safe half of the feature — the retriever runs on every prompt
 * and logs what it would inject, and the prompt is untouched. `on` injects, which
 * is why the wording says so. Both read and write go through the settings route;
 * the component never sends `auxiliary` (phase 4 has its own decision).
 */
export function ContextRetrievalSection() {
  const { t } = useI18n();
  const [mode, setMode] = useState<RetrievalMode>("off");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch("/api/context-retrieval/settings", { cache: "no-store" });
        if (!response.ok) throw new Error(String(response.status));
        const body = await response.json() as { mode?: unknown };
        if (!cancelled) setMode(parseRetrievalMode(body.mode) ?? "off");
      } catch {
        // A read failure must present as "off", which is what the server does.
        if (!cancelled) setMode("off");
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const choose = useCallback(async (next: RetrievalMode) => {
    const previous = mode;
    setMode(next);
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/context-retrieval/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(retrievalModeBody(next)),
      });
      if (!response.ok) throw new Error(String(response.status));
      const body = await response.json() as { mode?: unknown };
      setMode(parseRetrievalMode(body.mode) ?? "off");
    } catch {
      setMode(previous);
      setError(t("settings.contextRetrievalFailed"));
    } finally {
      setBusy(false);
    }
  }, [mode, t]);

  return (
    <>
      <h3 className="settings-general-heading">{t("settings.contextRetrieval")}</h3>
      <div className="settings-chat-options">
        <div className="settings-chat-option">
          <div className="settings-chat-option-text">
            <span>{t("settings.contextRetrievalHint")}</span>
          </div>
          <div role="radiogroup" aria-label={t("settings.contextRetrieval")}>
            {RETRIEVAL_MODES.map((value) => (
              <label key={value}>
                <input
                  type="radio"
                  name="context-retrieval-mode"
                  value={value}
                  checked={mode === value}
                  disabled={busy}
                  onChange={() => void choose(value)}
                />
                <span>{t(`settings.contextRetrievalMode.${value}`)}</span>
              </label>
            ))}
          </div>
        </div>
        {error ? <div className="settings-chat-option-error" role="status">{error}</div> : null}
      </div>
    </>
  );
}
