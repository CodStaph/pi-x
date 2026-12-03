import type { InlineExtension } from "../artifact-guide-extension";
import { readRetrievalSettings } from "./retrieval-settings";
import { runShadowRetrieval } from "./shadow";

export const RETRIEVAL_SHADOW_EXTENSION_NAME = "pi-web-retrieval-shadow";

/**
 * Phase 3, step one: run the retriever on every real turn and log the result.
 *
 * It injects **nothing**. Its whole job is to answer "what would have been
 * injected, and was it the right file" against real prompts instead of a golden
 * set, which is the only question the measurements in
 * docs/agents/context-retrieval.md cannot answer.
 *
 * Two deliberate properties:
 *
 * - `mode` is read on every run and defaults to `off`, so a session behaves
 *   exactly as before until someone flips the switch in Settings.
 * - The pass is *not awaited*. A shadow run must never delay a prompt, and the
 *   retrieval layer already treats timeouts and failures as "no context" — so a
 *   late or failed log entry can only cost a measurement line, never a turn.
 */
export function createRetrievalShadowExtension(
  options: {
    readSettings?: typeof readRetrievalSettings;
    run?: typeof runShadowRetrieval;
    cwd?: string;
  } = {},
): InlineExtension {
  const readSettings = options.readSettings ?? readRetrievalSettings;
  const run = options.run ?? runShadowRetrieval;
  return {
    name: RETRIEVAL_SHADOW_EXTENSION_NAME,
    hidden: true,
    factory: (pi) => {
      pi.on("before_agent_start", (event) => {
        let settings;
        try {
          settings = readSettings();
        } catch {
          return undefined;
        }
        if (settings.mode === "off") return undefined;
        // Only a real user prompt is measured: extension-injected runs
        // (`messageType: "custom"`) have no user text to retrieve for.
        const prompt = event.messageType === "user" ? event.prompt : "";
        if (prompt.trim() === "") return undefined;
        const cwd = options.cwd ?? "";
        if (!cwd) return undefined;
        // Fire and forget: a shadow pass is a measurement, not part of the turn.
        void run({ cwd, prompt, settings }).catch(() => undefined);
        return undefined;
      });
    },
  };
}
