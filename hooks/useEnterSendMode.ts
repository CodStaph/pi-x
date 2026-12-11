import { useSyncExternalStore } from "react";
import { useIsMobile } from "./useIsMobile";

export type EnterSendMode = "enter" | "ctrlEnter";

export const ENTER_SEND_MODE_STORAGE_KEY = "pi-enter-send-mode";

/** The Send key chosen in Settings on this browser, or `unset`: then the device decides. */
export type EnterSendChoice = EnterSendMode | "unset";

function readStoredChoice(): EnterSendChoice {
  try {
    const raw = window.localStorage.getItem(ENTER_SEND_MODE_STORAGE_KEY);
    return raw === "enter" || raw === "ctrlEnter" ? raw : "unset";
  } catch {
    return "unset";
  }
}

let choice: EnterSendChoice | null = null;
const listeners = new Set<() => void>();

function getSnapshot(): EnterSendChoice {
  if (choice === null) choice = readStoredChoice();
  return choice;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setEnterSendMode(next: EnterSendMode): void {
  choice = next;
  try {
    window.localStorage.setItem(ENTER_SEND_MODE_STORAGE_KEY, next);
  } catch {}
  listeners.forEach((listener) => listener());
}

/**
 * The send shortcut in effect: the choice made on this browser, else Enter on
 * a desktop keyboard and Ctrl/Cmd+Enter on a phone, whose Enter key is its
 * only way to break a line (the Send button sends there).
 */
export function effectiveEnterSendMode(stored: EnterSendChoice, isMobile: boolean): EnterSendMode {
  if (stored !== "unset") return stored;
  return isMobile ? "ctrlEnter" : "enter";
}

/** The send shortcut in effect, which the composer uses and Settings shows as selected. */
export function useEnterSendMode(): EnterSendMode {
  const stored = useSyncExternalStore(subscribe, getSnapshot, () => "unset" as EnterSendChoice);
  const isMobile = useIsMobile();
  return effectiveEnterSendMode(stored, isMobile);
}
