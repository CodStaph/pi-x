/**
 * Commit-message track validation for the commit-msg hook (REQ-10, §5).
 *
 * Three tracks, decided by the trailers the body carries:
 *
 *   code     — `Task-Id: R<major>.<minor>` + `Spec-Ref: <path> §<section>`
 *              (a behavior/spec change bound to one task; one commit, one task)
 *   docs     — `Spec-Id:` only (a pure documentation change; Task-Id forbidden)
 *   exempt   — no trailer plus a one-line no-behavior-change declaration
 *              (refactor / chore / tooling; §2.3 exemption)
 *
 * System commits (merge / revert) carry no task semantics and pass.
 */

export const FIRST_LINE_PATTERN = /^(\S+)\s+([a-z]+)\(([^)]+)\):\s(.+)$/;

/**
 * Root-level files a commit may stage (REQ-09). Anything else landing at the
 * repo root is scratch — `scan.tmp`, a minified tool sidebar bundle — and
 * the commit-msg hook rejects it instead of letting it into history, where
 * review cannot see it (it sits clean in `git status` once committed).
 * Adding a new root file deliberately means adding it here first.
 */
export const ALLOWED_ROOT_FILES = [
  ".gitattributes",
  ".gitignore",
  "AGENTS.md",
  "CONTEXT.md",
  "LICENSE",
  "README.md",
  "README.zh-CN.md",
  "SDD-Plus开发规范.md",
  "eslint.config.mjs",
  "instrumentation-node.ts",
  "instrumentation.ts",
  "next.config.ts",
  "package-lock.json",
  "package.json",
  "postcss.config.mjs",
  "proxy.ts",
  "tailwind.config.ts",
  "tsconfig.json",
];

/**
 * Validate the root-level files staged for a commit (REQ-09): each file not
 * in ALLOWED_ROOT_FILES is a problem; an empty list passes.
 * @param {string[]} stagedRootFiles staged paths without a directory slash
 * @returns {string[]} human-readable problems
 */
export function validateStagedRootFiles(stagedRootFiles) {
  return stagedRootFiles
    .filter((file) => !ALLOWED_ROOT_FILES.includes(file))
    .map((file) => (
      `root file "${file}" is not in the root allowlist — remove it, or add it to`
      + " ALLOWED_ROOT_FILES in scripts/hooks/commit-msg-validate.mjs"
    ));
}

/** Matches the declaration an exempt commit must carry (§2.3). */
export const DECLARATION_PATTERN = /(?:^|\n)\s*(?:no behavior change\b|行为不变|无行为变更)/;

/** @typedef {{track, problems}} Validation */

/**
 * Validate one commit message. Returns the track it belongs to and the
 * human-readable problems; an empty problems list means the commit passes.
 *
 * @param {string} message
 * @returns {{track, problems}}
 */
export function validateCommitMessage(message) {
  const lines = message.split("\n");
  const firstLine = lines[0] ?? "";

  // System commits: merge / revert messages are generated, not authored.
  if (/^(?:Merge|Revert|merge|revert)\b/.test(firstLine)) {
    return { track: "system", problems: [] };
  }

  const match = FIRST_LINE_PATTERN.exec(firstLine);
  if (!match) {
    return {
      track: "exempt",
      problems: [
        `first line "${firstLine}" does not match the track format`,
        "expected: <task> <type>(<scope>): <description> — e.g. R2.1 refactor(lib): extract wrapper",
      ],
    };
  }
  // The pattern already validated the type and scope; only the task token and description are read here.
  const [, taskToken, , , description] = match;
  if (!description.trim()) {
    return { track: "exempt", problems: ["first line ends without a description"] };
  }

  const hasTaskId = /(?:^|\n)\s*Task-Id:\s*(\S+)/.exec(message)?.[1];
  const hasSpecRef = /(?:^|\n)\s*Spec-Ref:\s*(\S+)/.exec(message)?.[1];
  const hasSpecId = /(?:^|\n)\s*Spec-Id:\s*(\S+)/.exec(message)?.[1];

  if (hasTaskId) {
    if (!hasSpecRef) {
      return {
        track: "code",
        problems: [`code track commit "${taskToken}" carries Task-Id but no Spec-Ref (the spec section it implements)`],
      };
    }
    if (!/^R\d+\.\d+$/.test(hasTaskId)) {
      return {
        track: "code",
        problems: [`Task-Id "${hasTaskId}" is not an R-major.minor task id`],
      };
    }
    if (hasTaskId !== taskToken) {
      return {
        track: "code",
        problems: [
          `Task-Id "${hasTaskId}" does not match the first line's task token "${taskToken}" (one commit, one task)`,
        ],
      };
    }
    return { track: "code", problems: [] };
  }

  if (hasSpecId) {
    if (hasSpecRef) {
      return { track: "docs", problems: ["docs track carries Spec-Ref; that is the code track's trailer (Task-Id + Spec-Ref)"] };
    }
    return { track: "docs", problems: [] };
  }

  // Spec-Ref without Task-Id: a half-bound code commit (the spec section is
  // named but the task is not) — rejected rather than silently exempt.
  if (hasSpecRef) {
    return {
      track: "code",
      problems: [`code track commit "${taskToken}" carries Spec-Ref but no Task-Id (the task it implements)`],
    };
  }

  // No trailer: the exempt track, which must declare no behavior change.
  if (!DECLARATION_PATTERN.test(message)) {
    return {
      track: "exempt",
      problems: [
        "no Task-Id / Spec-Id trailer: the commit is exempt (§2.3) and must carry a one-line",
        'no-behavior-change declaration ("no behavior change" / 行为不变), found none',
      ],
    };
  }
  return { track: "exempt", problems: [] };
}
