// REQ-07: notification dedup semantics (server side). One completion
// notification per session within the dedup window; a duplicate signal for the
// same completion — a double callback, a reconnect re-fire — lands together,
// while a genuine second completion is a new turn, minutes later.

import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createWebPushNotifier } = await jiti.import("../../lib/web-push.ts");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeEnvironment({ dedupWindowMs } = {}) {
  const sent = [];
  const subscription = {
    endpoint: "https://push.example/pi",
    keys: { p256dh: "x".repeat(87), auth: "y".repeat(24) },
    locale: "en",
  };
  let state = { vapidKeys: { publicKey: "pk", privateKey: "pr" }, subscriptions: [subscription] };
  return {
    sent,
    environment: {
      send: async (target, payload) => {
        sent.push({ endpoint: target.endpoint, payload });
      },
      loadState: () => state,
      saveState: (next) => {
        state = next;
      },
      generateVapidKeys: () => ({ publicKey: "pk", privateKey: "pr" }),
      listSessionNames: async () => new Map([["s1", "My session"], ["s2", "Second"], ["s3", "Third session"]]),
      dedupWindowMs,
    },
  };
}

test("a duplicate completion signal within the window sends one notification", async () => {
  const { sent, environment } = fakeEnvironment();
  const notifier = createWebPushNotifier(environment);

  await notifier.notifySessionComplete("s1");
  await notifier.notifySessionComplete("s1");
  await notifier.notifySessionComplete("s1");

  assert.equal(sent.length, 1, "a double- and triple-fire for one completion must not push twice");
  assert.ok(sent[0].payload.includes("My session"), "the payload carries the session name");
});

test("a completion past the window sends again (a genuine second completion)", async () => {
  const { sent, environment } = fakeEnvironment({ dedupWindowMs: 50 });
  const notifier = createWebPushNotifier(environment);

  await notifier.notifySessionComplete("s1");
  await sleep(80);
  await notifier.notifySessionComplete("s1");

  assert.equal(sent.length, 2, "a new turn's completion is not a duplicate");
});

test("parallel sessions do not suppress each other's notifications", async () => {
  const { sent, environment } = fakeEnvironment();
  const notifier = createWebPushNotifier(environment);

  // Three sessions complete, interleaved with duplicate signals: one push
  // per session, none suppressed by another's completion.
  await notifier.notifySessionComplete("s1");
  await notifier.notifySessionComplete("s2");
  await notifier.notifySessionComplete("s1");
  await notifier.notifySessionComplete("s3");
  await notifier.notifySessionComplete("s2");

  assert.equal(sent.length, 3);
  const names = sent.map((entry) => entry.payload);
  assert.ok(names.some((payload) => payload.includes("My session")));
  assert.ok(names.some((payload) => payload.includes("Second")));
  assert.ok(names.some((payload) => payload.includes("Third session")), "s3's notification went out");
});

test("dedupWindowMs 0 disables the dedup", async () => {
  const { sent, environment } = fakeEnvironment({ dedupWindowMs: 0 });
  const notifier = createWebPushNotifier(environment);

  await notifier.notifySessionComplete("s1");
  await notifier.notifySessionComplete("s1");

  assert.equal(sent.length, 2);
});

test("a completion with no subscribers sends nothing and records no dedup", async () => {
  const sent = [];
  let state = { vapidKeys: { publicKey: "pk", privateKey: "pr" }, subscriptions: [] };
  const notifier = createWebPushNotifier({
    send: async () => {
      sent.push("sent");
    },
    loadState: () => state,
    saveState: (next) => {
      state = next;
    },
    generateVapidKeys: () => ({ publicKey: "pk", privateKey: "pr" }),
    listSessionNames: async () => new Map([["s1", "My session"]]),
    dedupWindowMs: 60_000,
  });

  await notifier.notifySessionComplete("s1");
  await notifier.notifySessionComplete("s1");
  assert.equal(sent.length, 0);

  // A subscriber arriving later still gets the session's next completion: the
  // suppressed window was never armed (nothing was sent to dedupe).
  notifier.addSubscription({ endpoint: "https://push.example/pi", keys: { p256dh: "x".repeat(87), auth: "y".repeat(24) }, locale: "en" });
  await notifier.notifySessionComplete("s1");
  assert.equal(sent.length, 1);
});
