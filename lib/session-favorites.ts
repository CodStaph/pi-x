import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "./agent-dir";
import { writePrivateFileAtomicSync } from "./atomic-file";

/**
 * Persistence for the sidebar's favorite sessions. A small JSON file beside
 * the other pi-web config (`<agentDir>/desktop/`), not pi's own settings.json,
 * so favorites survive across the desktop WebView's changing origin/port and
 * never touch keys pi owns. Stored as a plain id array — the session file is
 * the authority for everything else, so a stale id (deleted session) is
 * simply ignored while scanning and cleaned up on delete.
 */

export function getSessionFavoritesPath(agentDir: string = getAgentDir()): string {
  return join(agentDir, "desktop", "session-favorites.json");
}

/** Read the favorited ids; a missing or malformed file reads as empty. */
export function readSessionFavorites(agentDir?: string): Set<string> {
  const path = getSessionFavoritesPath(agentDir);
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((id): id is string => typeof id === "string" && id.length > 0));
    }
    return new Set();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      console.error(`session-favorites: failed to read ${path}:`, error);
    }
    return new Set();
  }
}

/** Write the favorited ids atomically with owner-only permissions. */
export function writeSessionFavorites(ids: Set<string>, agentDir?: string): void {
  const path = getSessionFavoritesPath(agentDir);
  mkdirSync(dirname(path), { recursive: true });
  writePrivateFileAtomicSync(path, `${JSON.stringify([...ids], null, 2)}\n`);
}

/** Add or remove one session's favorite marker; returns the updated set. */
export function setSessionFavorite(id: string, favorite: boolean, agentDir?: string): Set<string> {
  if (typeof id !== "string" || !id) throw new Error("session id is required");
  const ids = readSessionFavorites(agentDir);
  if (favorite) ids.add(id);
  else ids.delete(id);
  writeSessionFavorites(ids, agentDir);
  return ids;
}

/** Drop ids that no longer exist (session delete cascade); no-op when clean. */
export function removeSessionFavorites(ids: readonly string[], agentDir?: string): void {
  if (ids.length === 0) return;
  const current = readSessionFavorites(agentDir);
  const next = new Set([...current].filter((id) => !ids.includes(id)));
  if (next.size === current.size) return;
  writeSessionFavorites(next, agentDir);
}
