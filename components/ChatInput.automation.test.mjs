import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createJiti } from "jiti";

const source = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { ChatInput } = await jiti.import("./ChatInput");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");

function render(props) {
  return renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        isStreaming: false,
        onSetAutomation() {},
        ...props,
      }),
    ),
  );
}

const knownAutomation = {
  autoCompactionEnabled: true,
  autoRetryEnabled: false,
  steeringMode: "all",
  followUpMode: "one-at-a-time",
};

test("automation gear exposes the four session-automation controls", () => {
  const html = render({ automation: knownAutomation });
  assert.match(html, /aria-label="Session automation"/);
  // Popover content renders in static markup (server render has no toggle state,
  // so assert the controls' labels exist inside the source popover markup).
  assert.match(source, /t\("chat\.autoCompaction"\)/);
  assert.match(source, /t\("chat\.autoRetry"\)/);
  assert.match(source, /onSetAutomation\(\{ autoCompaction: e\.target\.checked \}\)/);
  assert.match(source, /onSetAutomation\(\{ autoRetry: e\.target\.checked \}\)/);
  assert.match(source, /onSetAutomation\(\{ steeringMode: mode \}\)/);
  assert.match(source, /onSetAutomation\(\{ followUpMode: mode \}\)/);
});

test("automation gear stays hidden while values are unknown (new session)", () => {
  const html = render({ automation: { autoCompactionEnabled: null, autoRetryEnabled: null, steeringMode: null, followUpMode: null } });
  assert.doesNotMatch(html, /aria-label="Session automation"/);
});

test("server supports the automation command set end to end", () => {
  const rpc = readFileSync(new URL("../lib/session/commands/session.ts", import.meta.url), "utf8");
  const tools = readFileSync(new URL("../lib/session/commands/tools.ts", import.meta.url), "utf8");
  for (const cmd of ["set_auto_compaction", "set_auto_retry", "set_steering_mode", "set_follow_up_mode"]) {
    const pascal = cmd.split("_").map((w) => w[0].toUpperCase() + w.slice(1)).join("");
    assert.match(tools, new RegExp(`handle${pascal}Command`), cmd);
  }
  for (const cmd of ["abort_retry"]) {
    const pascal = cmd.split("_").map((w) => w[0].toUpperCase() + w.slice(1)).join("");
    assert.match(rpc, new RegExp(`handle${pascal}Command`), cmd);
  }
  assert.match(rpc, /steeringMode: host\.inner\.steeringMode/);
  assert.match(rpc, /followUpMode: host\.inner\.followUpMode/);
  const hook = readFileSync(new URL("../hooks/useAgentSession.ts", import.meta.url), "utf8");
  assert.match(hook, /type: "set_auto_compaction", enabled: change\.autoCompaction/);
  assert.match(hook, /type: "set_steering_mode", mode: change\.steeringMode/);
});

test("narrow screens keep Stop one tap away while streaming", () => {
  const block = source.slice(source.indexOf("Stop must stay one tap away"));
  assert.ok(block.length > 0);
  assert.match(block.slice(0, 1400), /isNarrow && isStreaming && !controlsMenuOpen/);
});

test("tool preset control dims instead of vanishing while streaming", () => {
  const idx = source.indexOf("{onToolPresetChange && (");
  assert.ok(idx !== -1);
  assert.doesNotMatch(source.slice(idx, idx + 60), /!isStreaming/);
});
