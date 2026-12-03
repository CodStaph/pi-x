import { normalizeRetrievalPath, isSupportedRetrievalType } from "./policy";
import { stemSet, stemTerm, tokenizeTermText } from "./terms";

// ============================================================================
// Guide sections.
//
// This repository documents itself section by section, and a section heading
// usually names the files it is about:
//
//     ## Running state polling + reconciliation
//     ## AgentSession lifecycle (`lib/rpc-manager.ts`)
//
// Whole-document references were the wrong granularity: a 300-line guide names
// two dozen files, and ranking all of them as equals buries the three that
// belong to the section the question is actually about. Splitting the guide and
// scoring sections against the request keeps the pointer sharp.
//
// Pure: no filesystem, no budgets. The caller supplies the text and the file
// index; references are still only candidates, and are re-validated by
// lib/context-retrieval/safe-read.ts before anything is read.
// ============================================================================

export interface GuideSection {
  /** Guide path, repository-relative. */
  guide: string;
  /** Heading text without the leading `#`s; may be empty for a preamble. */
  heading: string;
  /** 1-based line of the heading (1 for a preamble). */
  line: number;
  /** Section body, heading excluded. */
  body: string;
}

export interface ScoredGuideSection extends GuideSection {
  score: number;
}

const HEADING = /^(#{1,4})\s+(.+)$/;

/**
 * Split a markdown document into heading+body sections. Every heading starts a
 * new section that runs to the next heading of any level — the docs use `##`
 * consistently, and treating a sub-heading as a new section only sharpens the
 * match.
 */
export function splitGuideSections(guide: string, content: string): GuideSection[] {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const sections: GuideSection[] = [];
  let heading = "";
  let startLine = 1;
  let body: string[] = [];

  const flush = (): void => {
    const text = body.join("\n").trim();
    if (heading || text) sections.push({ guide, heading, line: startLine, body: text });
  };

  lines.forEach((line, index) => {
    const match = HEADING.exec(line);
    if (!match) {
      body.push(line);
      return;
    }
    flush();
    heading = match[2].trim();
    startLine = index + 1;
    body = [];
  });
  flush();
  return sections;
}

/**
 * Score sections against the request.
 *
 * A term in the heading counts three times a term in the body, and each term is
 * weighted by its inverse document frequency across these sections: "session"
 * appears in most sections and says little, "reconciliation" appears in one.
 * `headingBonus` lets the caller add the guide's own name relevance (a section
 * from a guide named after the topic is a better pointer).
 */
export function scoreGuideSections(
  sections: readonly GuideSection[],
  terms: readonly string[],
  headingBonus: ReadonlyMap<string, number> = new Map(),
  options: { lengthNormalize?: boolean; minTermWeight?: number } = {},
): ScoredGuideSection[] {
  if (sections.length === 0 || terms.length === 0) return [];
  const uniqueTerms = [...new Set(terms.map((term) => term.toLowerCase()).filter(Boolean))];

  // Words are compared by stem and as whole identifier parts, so "refreshing"
  // reaches the "page refresh" heading and "scheduled" reaches scheduler.ts.
  const heads = sections.map((section) => stemSet(tokenizeTermText(section.heading)));
  const bodies = sections.map((section) => stemSet(tokenizeTermText(section.body)));
  const matches = (term: string, index: number): { heading: boolean; body: boolean } => {
    const stem = stemTerm(term);
    // A word shorter than four characters must not "contain" a longer term:
    // "pi's" tokenises to "s", and then every query term would match.
    const heading = heads[index].has(stem)
      || tokenizeTermText(sections[index].heading).some((word) =>
        word.length >= 4 && (word.includes(term) || (term.length >= 4 && term.includes(word))));
    const body = bodies[index].has(stem) || bodies[index].has(term);
    return { heading, body };
  };

  const documentFrequency = new Map<string, number>();
  for (const term of uniqueTerms) {
    let df = 0;
    for (let index = 0; index < sections.length; index++) {
      const { heading, body } = matches(term, index);
      if (heading || body) df += 1;
    }
    documentFrequency.set(term, df);
  }

  const scored: ScoredGuideSection[] = [];
  for (let index = 0; index < sections.length; index++) {
    const section = sections[index];
    let score = 0;
    for (const term of uniqueTerms) {
      const { heading, body } = matches(term, index);
      if (!heading && !body) continue;
      const df = documentFrequency.get(term) ?? 1;
      const idf = Math.log((sections.length + 1) / (1 + df));
      // The floor stops a term every section contains from zeroing a section
      // out entirely; a caller scoring *sections* sets it to 0, because there a
      // generic word is noise rather than a tie-breaker.
      const weight = (options.minTermWeight ?? 0.5) + idf * (1 + Math.min(term.length, 12) / 12);
      score += (heading ? 3 : 0) * weight + (body ? 1 : 0) * weight;
    }
    if (score <= 0) continue;
    if (options.lengthNormalize) {
      // A long document mentions more of everything. Without this, a sprawling
      // ADR wins every comparison against the one focused page that covers the
      // request — which is the difference between citing the right guide and
      // citing the longest one.
      const words = tokenizeTermText(`${section.heading} ${section.body}`).length;
      score /= Math.sqrt(1 + words / 200);
    }
    score += headingBonus.get(section.guide) ?? 0;
    scored.push({ ...section, score });
  }
  scored.sort((a, b) => b.score - a.score || a.guide.localeCompare(b.guide) || a.line - b.line);
  return scored;
}

/**
 * Expand one backticked reference from a guide into repository paths.
 *
 * Docs point at their code in several forms — an exact path, a prefix glob
 * (`lib/session-file-references*.ts`) or a directory glob
 * (`app/api/mcp/sign-in/**`). All three are matched against the index, never the
 * filesystem: a reference that names no file is silently dropped.
 */
export function expandGuideReference(
  raw: string,
  files: readonly string[],
  filesByLowerPath: ReadonlyMap<string, string>,
  limit = 6,
): string[] {
  const check = normalizeRetrievalPath(raw);
  if (!check.ok) return [];
  const pattern = check.path;
  if (pattern.endsWith("/**")) {
    const prefix = pattern.slice(0, -3) + "/";
    return files.filter((file) => file.startsWith(prefix)).slice(0, limit);
  }
  if (pattern.includes("*")) {
    const escaped = pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const regex = new RegExp("^" + escaped.join("[^/]*") + "$", "i");
    return files.filter((file) => regex.test(file)).slice(0, limit);
  }
  if (!isSupportedRetrievalType(pattern)) return [];
  const exact = filesByLowerPath.get(pattern.toLowerCase());
  return exact ? [exact] : [];
}
