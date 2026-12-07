import { existsSync } from "fs";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { SessionInfo } from "./pi-types";
import { getRpcSession } from "./rpc-manager";

/**
 * SessionManager to read a session id through.
 *
 * Pi delays the first flush of a new session until an assistant message
 * exists. Opening the file for a run that just started yields an *empty*
 * history rather than an error, so a caller that reads the file blindly shows
 * an empty chat; the entries only exist in the live runtime's manager until
 * the flush happens. Returns null when neither source has the session.
 */
export function openSessionManagerForRead(
  sessionId: string,
  filePath: string,
): SessionManager | null {
  if (existsSync(filePath)) return SessionManager.open(filePath);
  const live = getRpcSession(sessionId);
  if (!live?.isAlive()) return null;
  return live.inner.sessionManager;
}

/**
 * Open a session file for a write (tool-selection entries, forks): unlike
 * openSessionManagerForRead this must never fall back to a live runtime's
 * manager — writing through it would corrupt the running session.
 */
/**
 * Open a session file for reading or mutation. Mirrors SessionManager.open's
 * own signature (an optional session dir scopes where the file is looked up
 * for id-based paths); callers that only need reads can use
 * openSessionManagerForRead.
 */
export function openSessionManager(filePath: string, sessionDir?: string): SessionManager {
  return SessionManager.open(filePath, sessionDir);
}

/**
 * Every session on disk, best-effort: callers that only need names (the
 * push notifier's title fallback) tolerate a failure and degrade.
 */
export async function listAllSessionInfos(): Promise<SessionInfo[]> {
  return SessionManager.listAll();
}
