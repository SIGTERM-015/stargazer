// In-memory stand-in for a shop (one cart per cookie) and for every notification service.

import { readFileSync } from "node:fs";
import { type Config, resolve } from "../src/config.ts";
import type { Context, State } from "../src/monitor.ts";
import { tick } from "../src/monitor.ts";

export const SHOP_URL = "https://shop.example/es/shop";
export const SLUG = "comet-dust-candle";
export const PRODUCT_URL = `${SHOP_URL}/${SLUG}`;
// A shop no adapter knows, watched through a stock rule.
export const OTHER_URL = "https://other.example/p/moon-lamp";
export const OTHER_RULE = 'other.example: sold out when "Notify me when available"';
export const PRODUCT_ID = "7801c0a9-69ae-4084-8838-59dd33f60fa0";
export const ACTION = "401d671898c6ef2c8229e0ca74dead6b1bf253344b";
export const USER_COOKIE = "d768ca52-8818-4e0c-90df-bbdd71dd67e4.sig";
export const LINK_BASE = "https://stargazer.example.workers.dev";
export const T0 = Date.parse("2026-12-07T14:00:00Z");
export const RESERVATION_MS = 15 * 60_000;

const PRODUCT_HTML = readFileSync(`${import.meta.dirname}/fixtures/product.html`, "utf8");
export const SHOP_HTML = readFileSync(`${import.meta.dirname}/fixtures/shop.html`, "utf8");

type Line = { quantity: number; expiresAt: number };
export type Sent = { service: string; body: Record<string, unknown> };

export class World {
  stock = 0;
  actionId = ACTION;
  validCookies = new Set([USER_COOKIE]);
  carts = new Map<string, Map<string, Line>>();
  pageStatus = 200;
  otherAvailable = false;
  rejectReservations = false;
  acknowledged = false;
  receiptExpired = false;
  receiptFailing = false;
  resendSameCookie = false;
  failing = new Set<string>(); // notification services that answer 500
  now = T0;
  sent: Sent[] = [];
  cancelledReceipts: string[] = [];
  cartWrites: { cookie: string | null; productId: string; quantity: number }[] = [];
  emails: Record<string, unknown>[] = [];
  private ids = 0;

  cart(cookie: string): Record<string, Line> {
    return Object.fromEntries(this.carts.get(cookie) ?? []);
  }

  titles(service = "pushover"): string[] {
    return this.sent.filter((s) => s.service === service).map((s) => String(s.body.title));
  }

  requests: { host: string; cookie: string | null }[] = [];

  fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const headers = new Headers(init?.headers);
    this.requests.push({ host: url.host, cookie: headers.get("Cookie") });
    const body = init?.body;
    const record = (service: string, parsed: Record<string, unknown>) => {
      if (this.failing.has(service)) return new Response("boom", { status: 500 });
      this.sent.push({ service, body: parsed });
      return null;
    };
    switch (url.host) {
      case "api.pushover.net": {
        if (url.pathname === "/1/messages.json") {
          const form = Object.fromEntries(new URLSearchParams(String(body)));
          if (this.failing.has("pushover")) return Response.json({ status: 0, errors: ["user key is invalid"] });
          this.sent.push({ service: "pushover", body: form });
          return Response.json({ status: 1, ...(form.priority === "2" ? { receipt: `r${this.sent.length}` } : {}) });
        }
        const cancelMatch = url.pathname.match(/^\/1\/receipts\/([^/]+)\/cancel\.json$/);
        if (cancelMatch && init?.method === "POST") {
          this.cancelledReceipts.push(cancelMatch[1]);
          return Response.json({ status: 1 });
        }
        if (this.receiptFailing) return new Response("pushover down", { status: 500 });
        return Response.json({
          status: 1,
          acknowledged: this.acknowledged ? 1 : 0,
          expired: this.receiptExpired ? 1 : 0,
        });
      }
      case "ntfy.example":
        return (
          record("ntfy", { ...JSON.parse(String(body)), url: url.href, auth: headers.get("Authorization") }) ??
          new Response("{}")
        );
      case "api.telegram.org":
        return (
          record("telegram", { ...JSON.parse(String(body)), path: url.pathname }) ??
          Response.json({ ok: true, result: {} })
        );
      case "discord.example":
        return record("discord", { ...JSON.parse(String(body)), url: url.href }) ?? Response.json({ id: "1" });
      case "gotify.example":
        return (
          record("gotify", { ...JSON.parse(String(body)), url: url.href, key: headers.get("X-Gotify-Key") }) ??
          Response.json({ id: 1 })
        );
      case "hooks.example":
        return record("webhook", JSON.parse(String(body))) ?? new Response(null, { status: 204 });
      case "shop.example":
        return this.shop(url, init);
      case "other.example":
        return new Response(
          `<html><head><title>Moon Lamp | Other</title><meta property="og:image" content="/img/moon.jpg"></head>` +
            `<body><h1>Moon Lamp</h1><script>var t = "Notify me when available";</script>` +
            (this.otherAvailable ? `<button>Add to bag</button>` : `<button>Notify me when available</button>`) +
            `</body></html>`,
        );
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  private shop(url: URL, init?: RequestInit): Response {
    const headers = new Headers(init?.headers);
    if (url.pathname.endsWith(".js")) {
      return new Response(
        `x=(0,i.createServerReference)("${this.actionId}",i.callServer,void 0,i.findSourceMapURL,"writeCartLine")`,
      );
    }
    if (url.pathname === "/es/shop") return new Response(SHOP_HTML);
    if (url.pathname !== `/es/shop/${SLUG}`) return new Response("not found", { status: 404 });
    if (init?.method !== "POST") {
      if (this.pageStatus !== 200) return new Response("down", { status: this.pageStatus });
      return new Response(PRODUCT_HTML.replaceAll('\\"stock\\":0', `\\"stock\\":${this.stock}`));
    }
    if (headers.get("Next-Action") !== this.actionId) return new Response("not found", { status: 404 });
    const [{ productId, quantity }] = JSON.parse(String(init.body)) as [{ productId: string; quantity: number }];
    const sent = headers.get("Cookie")?.match(/__Host-cart_id=(.*)/)?.[1] ?? null;
    this.cartWrites.push({ cookie: sent, productId, quantity });
    let cookie = sent;
    const respHeaders: Record<string, string> = {};
    if (cookie === null || !this.validCookies.has(cookie)) {
      cookie = `own-${this.validCookies.size}.sig`;
      this.validCookies.add(cookie);
      respHeaders["Set-Cookie"] = `__Host-cart_id=${cookie}; Path=/; Secure; HttpOnly`;
    } else if (this.resendSameCookie) {
      respHeaders["Set-Cookie"] = `__Host-cart_id=${cookie}; Path=/; Secure; HttpOnly`;
    }
    const cart = this.carts.get(cookie) ?? new Map<string, Line>();
    this.carts.set(cookie, cart);
    const reply = (value: unknown) =>
      new Response(`0:{"a":"$@1"}\n1:${JSON.stringify(value)}\n`, { headers: respHeaders });
    if (quantity === 0) {
      cart.delete(productId);
      return reply({ ok: true, line: null });
    }
    if (this.rejectReservations || quantity > this.stock) return reply({ ok: false, error: "INSUFFICIENT_STOCK" });
    const line = { quantity, maxStock: this.stock, expiresAt: this.now + RESERVATION_MS };
    cart.set(productId, line);
    return reply({ ok: true, line });
  }

  context(settings: Record<string, string> = {}, linkBase: string | null = LINK_BASE): Context {
    const r = resolve(
      { SHOP_URL, PRODUCTS: SLUG, PUSHOVER_TOKEN: "tok", PUSHOVER_USER: "usr", CART_COOKIE: USER_COOKIE, ...settings },
      {},
      true,
    );
    if (!r.config) throw new Error(`test config incomplete: ${r.problems.join(" ")}`);
    return {
      config: r.config as Config,
      values: r.values,
      channels: r.channels,
      transport: { fetch: this.fetch, email: { send: async (m) => void this.emails.push(m) } },
      now: () => this.now,
      randomId: () => `00000000-0000-4000-8000-${String(++this.ids).padStart(12, "0")}`,
      linkBase,
    };
  }

  /** Runs one check at the current time, then advances the clock. */
  async run(ctx: Context, state: State, minutes = 1): Promise<State> {
    const next = await tick(ctx, state);
    this.now += minutes * 60_000;
    return next;
  }
}

export const TOKEN1 = "00000000-0000-4000-8000-000000000001";
