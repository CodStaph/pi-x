// ============================================================================
// Term normalisation.
//
// A user writes "refreshing", the heading says "page refresh"; the user writes
// "scheduled", the file is called scheduler.ts. Exact substring matching misses
// both. This module reduces words to a shared stem and splits identifiers into
// their words, which is all the linguistics a deterministic retriever needs —
// no dictionary, no model.
//
// Pure and small on purpose: every ranking decision about "did this word match"
// goes through here, so it must be cheap and predictable.
// ============================================================================

/** Suffixes worth stripping; longest first so "ments" wins over "s". */
const SUFFIXES = ["ments", "ment", "ings", "ing", "ers", "er", "ed", "es", "s"];

/**
 * Reduce a word to a stem: "refreshing" → "refresh", "scheduled" → "schedul",
 * "scheduler" → "schedul", "sessions" → "session".
 *
 * Short words are left alone — stemming "uses" to "us" would make every path
 * match everything. The 3-character floor keeps "id", "api" and "db" intact.
 */
export function stemTerm(word: string): string {
  const lower = word.toLowerCase();
  if (lower.length <= 5) return lower;
  for (const suffix of SUFFIXES) {
    if (lower.length > suffix.length + 3 && lower.endsWith(suffix)) {
      return lower.slice(0, -suffix.length);
    }
  }
  return lower;
}

/** Split text into lowercased words; CJK runs stay whole (they have no spaces). */
export function tokenizeTermText(text: string): string[] {
  return text.toLowerCase().match(/[\p{Script=Han}]+|[a-z0-9]+/gu) ?? [];
}

/**
 * Split an identifier or file name into words: `useAgentSession` →
 * `use agent session`, `mcp-config-file` → `mcp config file`, `HTTPServer` →
 * `http server`. Without this, `hooks/useAgentSession.ts` matches nothing but
 * the word "useagentsession".
 */
export function identifierWords(identifier: string): string[] {
  return identifier
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9\u3400-\u9fff]+/)
    .map((word) => word.toLowerCase())
    .filter(Boolean);
}

/** Stemmed word set of a text, for repeated membership checks. */
export function stemSet(words: readonly string[]): Set<string> {
  return new Set(words.map(stemTerm));
}

/**
 * Whether a query term and a word refer to the same thing: equal after
 * stemming, or one contains the other when both are long enough to be words.
 */
export function termMatches(term: string, word: string): boolean {
  if (!term || !word) return false;
  const a = stemTerm(term);
  const b = stemTerm(word);
  if (a === b) return true;
  if (a.length >= 4 && b.length >= 4 && (a.includes(b) || b.includes(a))) return true;
  return false;
}

/** Whether any of `words` matches `term`. */
export function anyTermMatches(term: string, words: Iterable<string>): boolean {
  for (const word of words) {
    if (termMatches(term, word)) return true;
  }
  return false;
}

/**
 * English function words and code keywords. Indexing these would make every file
 * match everything: `return` appears in most of them, and a prompt about a
 * return value is not a content query.
 */
export const STOPWORDS = new Set([
  // English
  "the", "and", "for", "are", "but", "not", "you", "all", "any", "can", "had",
  "her", "was", "one", "our", "out", "day", "get", "has", "him", "his", "how",
  "its", "new", "now", "old", "see", "two", "way", "who", "boy", "did", "she",
  "use", "her", "put", "say", "too", "why", "let", "does", "did", "with", "this",
  "that", "from", "they", "will", "what", "when", "where", "which", "there",
  "their", "then", "than", "into", "over", "under", "about", "after", "before",
  "while", "should", "would", "could", "because", "been", "being", "have",
  "also", "just", "only", "some", "such", "each", "other", "same", "more",
  // Code/runtime noise
  "const", "let", "var", "function", "return", "import", "export", "default",
  "from", "async", "await", "type", "interface", "class", "new", "this", "true",
  "false", "null", "undefined", "else", "for", "while", "if", "case", "break",
  "continue", "extends", "implements", "public", "private", "protected",
  "readonly", "void", "string", "number", "boolean", "unknown", "never",
  "static", "stringify", "parse", "length", "value", "values", "keys", "object",
  "array", "promise", "error", "console", "json", "props", "state", "data",
]);
