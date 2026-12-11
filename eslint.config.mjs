import coreWebVitals from "eslint-config-next/core-web-vitals";
import typescript from "eslint-config-next/typescript";

/** `x.slice(0, n)` (or `substring` / `substr`): a cut of the start of a text by UTF-16 units. */
function isUnitCut(node) {
  return node?.type === "CallExpression"
    && node.callee.type === "MemberExpression"
    && !node.callee.computed
    && ["slice", "substring", "substr"].includes(node.callee.property.name)
    && node.arguments.length === 2
    && node.arguments[0].type === "Literal"
    && node.arguments[0].value === 0;
}

const startsWithEllipsis = (text) => typeof text === "string" && text.startsWith("\u2026");

// A text cut by UTF-16 units and given an ellipsis is display text, and a cut
// through an emoji shows its lone half as U+FFFD (#1980): cut it with
// lib/text-cut.ts, which never splits a surrogate pair.
const noUnitCutEllipsis = {
  meta: {
    type: "problem",
    messages: {
      unitCut: "A cut by UTF-16 units can split an emoji: use shortenText() or sliceText() from lib/text-cut.ts.",
    },
    schema: [],
  },
  create(context) {
    return {
      TemplateLiteral(node) {
        node.expressions.forEach((expression, index) => {
          if (isUnitCut(expression) && startsWithEllipsis(node.quasis[index + 1]?.value.cooked)) {
            context.report({ node: expression, messageId: "unitCut" });
          }
        });
      },
      BinaryExpression(node) {
        if (node.operator !== "+" || !isUnitCut(node.left)) return;
        const right = node.right.type === "Literal" ? node.right.value
          : node.right.type === "TemplateLiteral" ? node.right.quasis[0].value.cooked : undefined;
        if (startsWithEllipsis(right)) context.report({ node: node.left, messageId: "unitCut" });
      },
    };
  },
};

const eslintConfig = [
  {
    rules: { "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_" }] },
  },
  {
    ignores: [
      ".claude/**",
      ".next/**",
      ".next-desktop/**",
      "src-tauri/resources/server/**",
      "src-tauri/target/**",
      // demo/ is a separate Next.js project with its own lint config.
      "demo/**",
      // Generated, minified library bundles (scripts/build-preview-runtime.mjs).
      "public/preview-runtime/**",
    ],
  },
  ...coreWebVitals,
  ...typescript,
  {
    rules: {
      "react-hooks/immutability": "off",
      "react-hooks/preserve-manual-memoization": "off",
      "react-hooks/refs": "off",
      "react-hooks/set-state-in-effect": "off",
    },
  },
  {
    // The SDK facade (docs/architecture-improvement-plan.zh-CN.md, stage A) is the
    // one place that adapts to the SDK, so it must stay importable from both
    // bundles: no SDK types, no Node built-ins. `lib/pi-types.ts` is where SDK
    // types are mirrored; a facade module that needs one puts it there.
    files: ["lib/pi/**/*.ts"],
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [
          {
            group: ["@earendil-works/*"],
            message: "lib/pi/ must not import the SDK; mirror the type in lib/pi-types.ts or take it as a parameter.",
          },
          {
            group: ["node:*", "fs", "fs/promises", "path", "os", "crypto", "child_process"],
            message: "lib/pi/ must stay runtime-agnostic (it is imported by client code too).",
          },
        ],
      }],
    },
  },
  {
    // REQ-04: the dependency direction is hooks → lib, never the reverse. A lib
    // module importing a hook drags React and the whole client state machine
    // into a layer the server bundles also trace. Shared types move down into
    // lib/ (AgentPhase lives in lib/session/state.ts); the hook re-exports.
    files: ["lib/**/*.ts"],
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [
          {
            group: ["@/hooks/*"],
            message: "lib/ must not import hooks; the dependency direction is hooks → lib. Move the shared type/helper down into lib/.",
          },
        ],
      }],
    },
  },
  {
    files: ["app/**/*.{ts,tsx}", "components/**/*.{ts,tsx}", "hooks/**/*.{ts,tsx}", "lib/**/*.{ts,tsx}"],
    plugins: { "pi-web": { rules: { "no-unit-cut-ellipsis": noUnitCutEllipsis } } },
    rules: { "pi-web/no-unit-cut-ellipsis": "error" },
  },
];

export default eslintConfig;
