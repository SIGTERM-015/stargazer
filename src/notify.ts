// Notification channels. Every configured channel gets every notification.

import type { ChannelId } from "./api.ts";
import type { Values } from "./config.ts";
import type { Fetch } from "./shops/index.ts";

export interface Notification {
  kind: "restock" | "reserved" | "payment" | "problem" | "test";
  title: string;
  message: string;
  url?: string;
  urlTitle?: string;
}

// The subset of Cloudflare's send_email binding stargazer uses.
export interface EmailBinding {
  send(message: { to: string[]; from: string; subject: string; text: string; html: string }): Promise<unknown>;
}

export interface Transport {
  fetch: Fetch;
  email: EmailBinding | null;
}

const urgent = (n: Notification) => n.kind === "restock";
// Problems and payment links are loud but not emergencies.
const high = (n: Notification) => n.kind === "problem" || n.kind === "payment";

const PUSHOVER_API = "https://api.pushover.net/1";
// Emergency priority: repeats every 30 s until acknowledged, for up to 3 h.
const EMERGENCY_RETRY_S = 30;
const EMERGENCY_EXPIRE_S = 3 * 60 * 60;
export const EMAIL_TIMEOUT_MS = 15_000;

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function check(res: Response, what: string): Promise<Response> {
  if (res.ok) return res;
  const body = (await res.text()).slice(0, 300);
  throw new Error(`${what} answered HTTP ${res.status}${body ? `: ${body}` : ""}`);
}

const list = (v: string) => v.split(/[\s,]+/).filter(Boolean);
const escapeHtml = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

type Sender = (t: Transport, v: Values, n: Notification) => Promise<string | null>;

const senders: Record<ChannelId, Sender> = {
  async pushover(t, v, n) {
    const form = new URLSearchParams({
      token: v.PUSHOVER_TOKEN,
      user: v.PUSHOVER_USER,
      title: n.title,
      message: n.message,
      priority: urgent(n) ? "2" : high(n) ? "1" : "0",
    });
    if (urgent(n)) {
      form.set("retry", String(EMERGENCY_RETRY_S));
      form.set("expire", String(EMERGENCY_EXPIRE_S));
    }
    if (n.url) form.set("url", n.url);
    if (n.urlTitle) form.set("url_title", n.urlTitle);
    const res = await t.fetch(`${PUSHOVER_API}/messages.json`, { method: "POST", body: form });
    const body = (await res.json()) as { status: number; receipt?: string; errors?: string[] };
    if (body.status !== 1) throw new Error(body.errors?.join("; ") ?? `HTTP ${res.status}`);
    return body.receipt ?? null;
  },

  async ntfy(t, v, n) {
    // JSON publishing goes to the server root with the topic in the body, which keeps
    // non-ASCII titles intact (headers would need RFC 2047 encoding).
    const u = new URL(v.NTFY_URL);
    const trimmedPath = u.pathname.replace(/\/+$/, "");
    const topic = trimmedPath.split("/").filter(Boolean).pop();
    if (!topic) throw new Error("the ntfy URL has no topic");
    const base = `${u.origin}${trimmedPath.slice(0, trimmedPath.lastIndexOf("/"))}/`;
    await check(
      await t.fetch(base, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(v.NTFY_TOKEN ? { Authorization: `Bearer ${v.NTFY_TOKEN}` } : {}),
        },
        body: JSON.stringify({
          topic,
          title: n.title,
          message: n.message,
          priority: urgent(n) ? 5 : high(n) ? 4 : 3,
          tags: [
            urgent(n) ? "star2" : n.kind === "problem" ? "warning" : n.kind === "payment" ? "moneybag" : "sparkles",
          ],
          ...(n.url
            ? { click: n.url, actions: [{ action: "view", label: n.urlTitle ?? "Open", url: n.url, clear: true }] }
            : {}),
        }),
      }),
      "ntfy",
    );
    return null;
  },

  async telegram(t, v, n) {
    const res = await t.fetch(`https://api.telegram.org/bot${v.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: v.TELEGRAM_CHAT_ID,
        text: `<b>${escapeHtml(n.title)}</b>\n${escapeHtml(n.message)}`,
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        ...(n.url ? { reply_markup: { inline_keyboard: [[{ text: n.urlTitle ?? "Open", url: n.url }]] } } : {}),
      }),
    });
    const body = (await res.json()) as { ok: boolean; description?: string };
    if (!body.ok) throw new Error(body.description ?? `HTTP ${res.status}`);
    return null;
  },

  async discord(t, v, n) {
    const url = new URL(v.DISCORD_WEBHOOK_URL);
    url.searchParams.set("wait", "true");
    await check(
      await t.fetch(url.href, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: "stargazer",
          allowed_mentions: { parse: [] },
          embeds: [
            {
              title: n.title,
              description: n.url ? `${n.message}\n\n[${n.urlTitle ?? "Open"}](${n.url})` : n.message,
              url: n.url,
              color: urgent(n) ? 0xe8c27a : n.kind === "problem" ? 0xe5484d : 0x8b8fd6,
            },
          ],
        }),
      }),
      "Discord",
    );
    return null;
  },

  async gotify(t, v, n) {
    const url = new URL("message", v.GOTIFY_URL.endsWith("/") ? v.GOTIFY_URL : `${v.GOTIFY_URL}/`);
    await check(
      await t.fetch(url.href, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Gotify-Key": v.GOTIFY_TOKEN },
        body: JSON.stringify({
          title: n.title,
          message: n.message,
          priority: urgent(n) ? 10 : high(n) ? 7 : 4,
          ...(n.url ? { extras: { "client::notification": { click: { url: n.url } } } } : {}),
        }),
      }),
      "Gotify",
    );
    return null;
  },

  async webhook(t, v, n) {
    await check(
      await t.fetch(v.WEBHOOK_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": "stargazer" },
        body: JSON.stringify({
          event: n.kind,
          urgent: urgent(n),
          title: n.title,
          message: n.message,
          url: n.url ?? null,
        }),
      }),
      "Webhook",
    );
    return null;
  },

  async email(t, v, n) {
    if (!t.email) throw new Error("the EMAIL send_email binding is missing");
    const link = n.url ? `<p><a href="${escapeHtml(n.url)}">${escapeHtml(n.urlTitle ?? "Open")}</a></p>` : "";
    await withTimeout(
      t.email.send({
        to: list(v.EMAIL_TO),
        from: v.EMAIL_FROM,
        subject: n.title,
        text: n.url ? `${n.message}\n\n${n.urlTitle ?? "Open"}: ${n.url}` : n.message,
        html: `<div style="font-family:system-ui,sans-serif;font-size:15px"><h2 style="margin:0 0 8px">${escapeHtml(n.title)}</h2><p>${escapeHtml(n.message)}</p>${link}</div>`,
      }),
      EMAIL_TIMEOUT_MS,
      "Email send",
    );
    return null;
  },
};

export interface Delivery {
  // Pushover receipt of an emergency message, used to learn when it was acknowledged.
  receipt: string | null;
  failures: { channel: ChannelId; error: string }[];
}

/** Sends to every channel; throws only when no channel accepted the notification. */
export async function broadcast(t: Transport, v: Values, channels: ChannelId[], n: Notification): Promise<Delivery> {
  if (channels.length === 0) throw new Error("no notification channel is configured");
  const results = await Promise.allSettled(channels.map((c) => senders[c](t, v, n)));
  const failures = results.flatMap((r, i) =>
    r.status === "rejected"
      ? [{ channel: channels[i], error: r.reason instanceof Error ? r.reason.message : String(r.reason) }]
      : [],
  );
  if (failures.length === channels.length) {
    throw new Error(`every channel failed: ${failures.map((f) => `${f.channel}: ${f.error}`).join("; ")}`);
  }
  const receipt = results.find((r, i) => channels[i] === "pushover" && r.status === "fulfilled");
  return { receipt: receipt?.status === "fulfilled" ? receipt.value : null, failures };
}

export async function sendOne(t: Transport, v: Values, channel: ChannelId, n: Notification): Promise<void> {
  await senders[channel](t, v, n);
}

export type PushoverReceiptStatus = "acknowledged" | "expired" | null;

export async function pushoverAcknowledged(t: Transport, v: Values, receipt: string): Promise<PushoverReceiptStatus> {
  const res = await t.fetch(`${PUSHOVER_API}/receipts/${receipt}.json?token=${encodeURIComponent(v.PUSHOVER_TOKEN)}`);
  if (!res.ok) throw new Error(`Pushover receipt answered HTTP ${res.status}`);
  const body = (await res.json()) as { status: number; acknowledged?: number; expired?: number };
  if (body.status !== 1) throw new Error(`Pushover receipt answered HTTP ${res.status}`);
  if (body.acknowledged === 1) return "acknowledged";
  if (body.expired === 1) return "expired";
  return null;
}

export async function cancelPushover(t: Transport, v: Values, receipt: string): Promise<void> {
  if (!v.PUSHOVER_TOKEN) return;
  const form = new URLSearchParams({ token: v.PUSHOVER_TOKEN });
  await check(
    await t.fetch(`${PUSHOVER_API}/receipts/${receipt}/cancel.json`, { method: "POST", body: form }),
    "Pushover cancel",
  );
}
