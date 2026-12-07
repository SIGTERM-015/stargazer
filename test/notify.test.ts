import assert from "node:assert/strict";
import { test } from "node:test";
import { resolve } from "../src/config.ts";
import { EMAIL_TIMEOUT_MS, broadcast, cancelPushover, pushoverAcknowledged } from "../src/notify.ts";
import { World } from "./world.ts";

const ALL = {
  PUSHOVER_TOKEN: "tok",
  PUSHOVER_USER: "usr",
  NTFY_URL: "https://ntfy.example/stargazer-abc",
  NTFY_TOKEN: "tk_1",
  TELEGRAM_BOT_TOKEN: "123:ABC",
  TELEGRAM_CHAT_ID: "42",
  DISCORD_WEBHOOK_URL: "https://discord.example/api/webhooks/1/x",
  GOTIFY_URL: "https://gotify.example/",
  GOTIFY_TOKEN: "gt",
  WEBHOOK_URL: "https://hooks.example/stargazer",
  EMAIL_TO: "me@example.com, you@example.com",
  EMAIL_FROM: "stargazer@example.com",
};

const restock = {
  kind: "restock" as const,
  title: "Comet <Dust> is back!",
  message: "1 in stock.",
  url: "https://w.example/go/1",
  urlTitle: "Open product",
};

test("a restock alert reaches every configured channel in its native format", async () => {
  const w = new World();
  const r = resolve(ALL, {}, true);
  assert.deepEqual(r.channels, ["pushover", "ntfy", "telegram", "discord", "gotify", "webhook", "email"]);
  const delivery = await broadcast(
    { fetch: w.fetch, email: { send: async (m) => void w.emails.push(m) } },
    r.values,
    r.channels,
    restock,
  );
  assert.deepEqual(delivery, { receipt: "r1", failures: [] });

  const by = Object.fromEntries(w.sent.map((s) => [s.service, s.body]));
  assert.equal(by.pushover.priority, "2");
  assert.deepEqual(by.ntfy, {
    topic: "stargazer-abc",
    title: "Comet <Dust> is back!",
    message: "1 in stock.",
    priority: 5,
    tags: ["star2"],
    click: "https://w.example/go/1",
    actions: [{ action: "view", label: "Open product", url: "https://w.example/go/1", clear: true }],
    url: "https://ntfy.example/",
    auth: "Bearer tk_1",
  });
  assert.equal(by.telegram.text, "<b>Comet &lt;Dust&gt; is back!</b>\n1 in stock.");
  assert.equal(by.telegram.path, "/bot123:ABC/sendMessage");
  assert.deepEqual(by.telegram.reply_markup, {
    inline_keyboard: [[{ text: "Open product", url: "https://w.example/go/1" }]],
  });
  assert.equal(by.discord.url, "https://discord.example/api/webhooks/1/x?wait=true");
  assert.deepEqual(by.gotify, {
    title: "Comet <Dust> is back!",
    message: "1 in stock.",
    priority: 10,
    extras: { "client::notification": { click: { url: "https://w.example/go/1" } } },
    url: "https://gotify.example/message",
    key: "gt",
  });
  assert.deepEqual(by.webhook, {
    event: "restock",
    urgent: true,
    title: "Comet <Dust> is back!",
    message: "1 in stock.",
    url: "https://w.example/go/1",
  });
  assert.deepEqual(w.emails[0].to, ["me@example.com", "you@example.com"]);
  assert.equal(w.emails[0].subject, "Comet <Dust> is back!");
  assert.match(String(w.emails[0].html), /Comet &lt;Dust&gt; is back!/);
});

test("one failing channel does not stop the others", async () => {
  const w = new World();
  w.failing.add("discord");
  const r = resolve({ NTFY_URL: ALL.NTFY_URL, DISCORD_WEBHOOK_URL: ALL.DISCORD_WEBHOOK_URL }, {}, false);
  const d = await broadcast({ fetch: w.fetch, email: null }, r.values, r.channels, restock);
  assert.deepEqual(d.failures, [{ channel: "discord", error: "Discord answered HTTP 500: boom" }]);
  assert.deepEqual(
    w.sent.map((s) => s.service),
    ["ntfy"],
  );
});

test("ntfy URL with trailing slash still publishes to server root with the topic", async () => {
  const w = new World();
  const r = resolve({ NTFY_URL: "https://ntfy.example/stargazer-abc/" }, {}, false);
  await broadcast({ fetch: w.fetch, email: null }, r.values, r.channels, restock);
  assert.equal(w.sent[0].body.url, "https://ntfy.example/");
  assert.equal(w.sent[0].body.topic, "stargazer-abc");
});

test("pushoverAcknowledged distinguishes acknowledged, expired, and pending, and cancelPushover posts cancel", async () => {
  const w = new World();
  const values = { PUSHOVER_TOKEN: "tok" };
  const t = { fetch: w.fetch, email: null };
  assert.equal(await pushoverAcknowledged(t, values, "r1"), null);
  w.acknowledged = true;
  assert.equal(await pushoverAcknowledged(t, values, "r1"), "acknowledged");
  w.acknowledged = false;
  w.receiptExpired = true;
  assert.equal(await pushoverAcknowledged(t, values, "r1"), "expired");
  await cancelPushover(t, values, "r1");
  assert.deepEqual(w.cancelledReceipts, ["r1"]);
});

test("email channel times out if send hangs", async (ctx) => {
  ctx.mock.timers.enable({ apis: ["setTimeout"] });
  const w = new World();
  const r = resolve({ EMAIL_TO: ALL.EMAIL_TO, EMAIL_FROM: ALL.EMAIL_FROM }, {}, true);
  const p = broadcast(
    { fetch: w.fetch, email: { send: () => new Promise(() => undefined) } },
    r.values,
    r.channels,
    restock,
  );
  ctx.mock.timers.tick(EMAIL_TIMEOUT_MS);
  await assert.rejects(p, /Email send timed out/);
});
