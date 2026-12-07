// The watch loop: pure state in, state out, with all I/O behind `Context`. Shop specifics live in
// the adapters (src/shops); this file only knows that a product is available or not, and that
// some adapters can also hold it in a cart.

import type { ChannelId, CookieState, LogEvent, Pause, ProductStatus } from "./api.ts";
import type { Config, Values } from "./config.ts";
import { messages } from "./messages.ts";
import { type Notification, type Transport, broadcast, cancelPushover, pushoverAcknowledged } from "./notify.ts";
import {
  type Adapter,
  type CartAdapter,
  type CartItem,
  type Listing,
  type Memo,
  adapterById,
  fetchPage,
  lastSegment,
  normalizeUrl,
  readPage,
} from "./shops/index.ts";

// Where a reservation lives: the user's own cart (their cart cookie), or a cart stargazer opened
// because the user's cookie is missing, expired, or belongs to another shop.
export type Cart = { kind: "user" } | { kind: "own"; cookie: string };

export interface Hold {
  // The adapter whose cart holds it: releasing never depends on how the page reads later.
  adapter: string;
  itemId: string;
  quantity: number;
  cart: Cart;
  until: number | null;
}

export type Watch =
  // Not available, or never seen available: alert (and reserve, when possible) once it is.
  | { kind: "watching" }
  // Restock alert raised. A hold is kept alive (or retried) until the user takes over: they open
  // the alert link, acknowledge the Pushover emergency, or HOLD_MAX_MS passes.
  | {
      kind: "alerted";
      at: number;
      token: string;
      delivered: boolean;
      receipt: string | null;
      hold: Hold | null;
      receiptErrorLogged?: boolean;
    }
  // The user took over. Re-arms once the product sells out again.
  | { kind: "handedOff" };

export interface Seen {
  adapter: string;
  name: string | null;
  price: string | null;
  imageUrl: string | null;
  available: boolean;
  stock: number | null;
  cartItem: CartItem | null;
  checkedAt: number;
}

// Handed to the checkout userscript through the alert link (#stargazer=<id>): lets the browser
// that opened the link take over the reservation, fill the checkout form and report the order.
export interface Claim {
  url: string;
  // Whether the reservation was in the user's cart when the link was opened; such holds may be
  // released on request so another browser (another cart) can take them.
  heldInYourCart: boolean;
  expiresAt: number;
}

export interface ProductState {
  watch: Watch;
  seen: Seen | null;
}

export interface State {
  version: 2;
  // Keyed by product page URL.
  products: Record<string, ProductState>;
  // What adapters learned about each shop (keyed by origin), e.g. a cart action id.
  memos: Record<string, Memo>;
  lastCheckAt: number | null;
  lastError: string | null;
  failingSince: number | null;
  outageNotified: boolean;
  cookieCheck: { cookie: string; origin: string; valid: boolean; at: number } | null;
  claims: Record<string, Claim>;
  // `begun` is set once the running alerts were stopped for this pause.
  pause: (Pause & { begun: boolean }) | null;
  events: LogEvent[];
}

export interface Context {
  config: Config;
  values: Values;
  channels: ChannelId[];
  transport: Transport;
  now: () => number;
  randomId: () => string;
  // Public origin of this Worker, for alert links; null until the dashboard has been opened once.
  linkBase: string | null;
  // Optional persistence hook, called mid-check once a product's step had outside effects
  // (a reservation, a release, an alert) so a crash cannot lose them.
  persist?: (state: State) => Promise<void>;
}

export const initialState = (): State => ({
  version: 2,
  products: {},
  memos: {},
  lastCheckAt: null,
  lastError: null,
  failingSince: null,
  outageNotified: false,
  cookieCheck: null,
  claims: {},
  pause: null,
  events: [],
});

const OUTAGE_ALERT_AFTER_MS = 15 * 60_000;
const RENEW_BEFORE_EXPIRY_MS = 3 * 60_000;
export const HOLD_MAX_MS = 3 * 60 * 60_000;
const COOKIE_CHECK_EVERY_MS = 24 * 60 * 60_000;
export const CLAIM_TTL_MS = 60 * 60_000;
export const MAX_PAUSE_MS = 366 * 24 * 60 * 60_000;
const MAX_EVENTS = 100;

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const originOf = (url: string) => new URL(url).origin;

/** Short, readable name for a product URL: "shop.example · comet-dust-candle". */
export function productLabel(url: string): string {
  const u = new URL(url);
  return `${u.hostname.replace(/^www\./, "")} · ${lastSegment(u) || u.hostname}`;
}

const nameOf = (url: string, seen: Seen | null) => seen?.name ?? productLabel(url);

function log(state: State, ctx: Pick<Context, "now">, level: LogEvent["level"], url: string | null, message: string) {
  state.events.unshift({ at: ctx.now(), level, product: url ? productLabel(url) : null, message });
  state.events.length = Math.min(state.events.length, MAX_EVENTS);
}

// --- state upgrades ---------------------------------------------------------------------------

// State written before shop adapters: one shop (`shop`, `shopListingUrl`), products keyed by slug.
interface SeenV1 {
  id?: string;
  name: string;
  priceCents?: number;
  currency?: string;
  price?: string | null;
  imagePath?: string | null;
  imageUrl?: string | null;
  stock: number;
  maxPerOrder?: number | null;
  checkedAt: number;
}

interface StateV1 {
  shop?: string | null;
  shopListingUrl?: string | null;
  actionId?: string | null;
  products?: Record<string, { watch: Watch; seen?: SeenV1 | null }>;
  claims?: Record<string, { slug: string; heldInYourCart: boolean; expiresAt: number }>;
  events?: (LogEvent & { slug?: string | null })[];
  pause?: State["pause"];
  [key: string]: unknown;
}

function upgradeSeen(slug: string, seen: SeenV1 | null | undefined): Seen | null {
  if (!seen) return null;
  const item: CartItem | null =
    seen.id && typeof seen.priceCents === "number" && seen.currency
      ? {
          id: seen.id,
          slug,
          name: seen.name,
          priceCents: seen.priceCents,
          currency: seen.currency,
          imagePath: seen.imagePath ?? null,
          maxPerOrder: seen.maxPerOrder ?? null,
        }
      : null;
  return {
    adapter: "next-cart",
    name: seen.name,
    price: seen.price ?? null,
    imageUrl: seen.imageUrl ?? null,
    available: seen.stock > 0,
    stock: seen.stock,
    cartItem: item,
    checkedAt: seen.checkedAt,
  };
}

/** Brings stored state of any earlier version up to date, keeping holds and alerts. */
export function upgrade(stored: unknown): State {
  if (!stored) return initialState();
  if ((stored as State).version === 2) return stored as State;
  const old = stored as StateV1;
  const state = initialState();
  if (old.shop && old.shopListingUrl) {
    const urlOf = (slug: string) => normalizeUrl(`${old.shopListingUrl}/${encodeURIComponent(slug)}`);
    for (const [slug, ps] of Object.entries(old.products ?? {})) {
      const watch = structuredClone(ps.watch) as Watch;
      if (watch.kind === "alerted" && watch.hold) {
        const hold = watch.hold as Partial<Hold> & { productId?: string };
        watch.hold = {
          adapter: "next-cart",
          itemId: hold.itemId ?? hold.productId ?? "",
          quantity: hold.quantity ?? 1,
          cart: hold.cart ?? { kind: "user" },
          until: hold.until ?? null,
        };
      }
      state.products[urlOf(slug)] = { watch, seen: upgradeSeen(slug, ps.seen) };
    }
    for (const [id, c] of Object.entries(old.claims ?? {})) {
      state.claims[id] = { url: urlOf(c.slug), heldInYourCart: c.heldInYourCart, expiresAt: c.expiresAt };
    }
    if (old.actionId) state.memos[old.shop] = { actionId: old.actionId };
  }
  state.events = (old.events ?? []).map(({ slug, ...e }) => ({ ...e, product: e.product ?? slug ?? null }));
  state.pause = old.pause ?? null;
  return state;
}

// --- configuration changes --------------------------------------------------------------------

/** Aligns the state with the configured products: releases holds of removed ones, adds new ones. */
async function adopt(ctx: Context, prev: State): Promise<State> {
  const state: State = upgrade(structuredClone(prev));
  const kept = new Set(ctx.config.products);
  for (const [url, ps] of Object.entries(state.products)) {
    if (kept.has(url) || ps.watch.kind !== "alerted") continue;
    if (ps.watch.hold) await freeOwnHold(ctx, state, url, ps.watch.hold);
    if (ps.watch.receipt) await cancelEmergency(ctx, state, url, ps.watch.receipt);
  }
  state.products = Object.fromEntries(
    ctx.config.products.map((url) => [url, state.products[url] ?? { watch: { kind: "watching" }, seen: null }]),
  );
  state.claims = Object.fromEntries(
    Object.entries(state.claims).filter(([, c]) => c.expiresAt > ctx.now() && c.url in state.products),
  );
  return state;
}

// --- pausing ----------------------------------------------------------------------------------

export class PauseError extends Error {}

/**
 * Pauses observing from `from` (now when null) until `until`; null clears the pause. Validates
 * the window and, when it starts now, stops the running alerts right away.
 */
export async function setPause(
  ctx: Context,
  prev: State,
  window: { from: number | null; until: number } | null,
): Promise<State> {
  const state = await adopt(ctx, prev);
  if (!window) {
    if (state.pause) log(state, ctx, "info", null, state.pause.begun ? "Observation resumed" : "Pause cancelled");
    state.pause = null;
    return state;
  }
  const now = ctx.now();
  const from = Math.max(window.from ?? now, now);
  if (!Number.isFinite(window.until) || window.until <= from) {
    throw new PauseError("the pause must end after it starts");
  }
  if (window.until - now > MAX_PAUSE_MS) throw new PauseError("pauses can last up to a year");
  state.pause = { from, until: window.until, begun: false };
  if (from > now) log(state, ctx, "info", null, "Pause scheduled");
  await applyPause(ctx, state);
  return state;
}

/** True while paused. Starts a due pause (stopping running alerts) and clears a finished one. */
async function applyPause(ctx: Context, state: State): Promise<boolean> {
  const pause = state.pause;
  if (!pause) return false;
  const now = ctx.now();
  if (pause.until <= now) {
    state.pause = null;
    log(state, ctx, "info", null, "Observation resumed");
    return false;
  }
  if (pause.from > now) return false;
  if (!pause.begun) {
    // Nobody is watching the phone: stop the alarms and free stargazer's own holds. Stopped
    // products go back to watching, so a product still available is reported when the pause ends.
    for (const [url, ps] of Object.entries(state.products)) {
      if (ps.watch.kind !== "alerted") continue;
      await handOff(ctx, state, url, ps.watch, true);
      ps.watch = { kind: "watching" };
    }
    state.pause = { ...pause, begun: true };
    log(state, ctx, "info", null, "Observation paused");
  }
  return true;
}

// --- the check --------------------------------------------------------------------------------

interface Look {
  url: string;
  adapter: Adapter;
  listing: Listing;
}

export async function tick(ctx: Context, prev: State): Promise<State> {
  const state = await adopt(ctx, prev);
  if (await applyPause(ctx, state)) return state;
  const errors: string[] = [];
  for (const url of ctx.config.products) {
    try {
      const page = await fetchPage(ctx.transport.fetch, url);
      const { adapter, listing } = readPage(page, ctx.config.rules);
      const look: Look = { url, adapter, listing };
      const ps = state.products[url];
      if (ps.seen && (ps.seen.available !== listing.available || ps.seen.stock !== listing.stock)) {
        log(state, ctx, "info", url, `${describe(ps.seen)} → ${describe(listing)}`);
      }
      ps.seen = {
        adapter: adapter.id,
        name: listing.name,
        price: listing.price,
        imageUrl: listing.imageUrl,
        available: listing.available,
        stock: listing.stock,
        cartItem: listing.cartItem,
        checkedAt: ctx.now(),
      };
      const before = ps.watch;
      const outcome = await step(ctx, state, look, ps.watch);
      ps.watch = outcome.watch;
      if (ps.watch.kind === "alerted" && !ps.watch.delivered) {
        // Persist the alerted state (with delivered: false) BEFORE sending the notification so a
        // crash or reset during delivery never causes a duplicate reservation/alert.
        await ctx.persist?.(state);
        ps.watch = await deliverRestock(ctx, state, look, ps.watch, outcome.failure);
      }
      // A step that reserved, released or alerted touched the shop or a phone: save that before
      // the next product. A quiet look changes nothing worth a write until the end of the check.
      if (ps.watch !== before) await ctx.persist?.(state);
    } catch (err) {
      errors.push(`${productLabel(url)}: ${errorText(err)}`);
      await ctx.persist?.(state);
    }
  }
  // After the looks: they tell which shop takes reservations, and so where the cookie belongs.
  try {
    await checkCookie(ctx, state);
  } catch (err) {
    errors.push(`cart cookie check: ${errorText(err)}`);
  }
  state.lastCheckAt = ctx.now();
  if (errors.length === 0) {
    state.lastError = null;
    state.failingSince = null;
    state.outageNotified = false;
    return state;
  }
  const error = errors.join("\n");
  if (error !== state.lastError) log(state, ctx, "error", null, error);
  state.lastError = error;
  state.failingSince ??= ctx.now();
  if (!state.outageNotified && ctx.now() - state.failingSince >= OUTAGE_ALERT_AFTER_MS) {
    const m = messages[ctx.config.language];
    await notify(ctx, state, null, { kind: "problem", title: m.outageTitle, message: m.outageBody(error) });
    state.outageNotified = true;
  }
  return state;
}

const describe = (l: { available: boolean; stock: number | null }) =>
  l.stock !== null ? `${l.stock} in stock` : l.available ? "available" : "sold out";

async function step(
  ctx: Context,
  state: State,
  look: Look,
  watch: Watch,
): Promise<{ watch: Watch; failure: string | null }> {
  const { url, listing } = look;
  switch (watch.kind) {
    case "watching": {
      if (!listing.available) return { watch, failure: null };
      if (ctx.channels.length === 0) return { watch, failure: null };
      const { hold, failure } = canHold(look) ? await reserve(ctx, state, look, null) : { hold: null, failure: null };
      const alert: Watch = {
        kind: "alerted",
        at: ctx.now(),
        token: ctx.randomId(),
        delivered: false,
        receipt: null,
        hold,
      };
      log(state, ctx, "alert", url, holdSummary(look, hold, failure));
      return { watch: alert, failure };
    }
    case "alerted": {
      if (ctx.now() - watch.at >= HOLD_MAX_MS) {
        log(state, ctx, "info", url, "No reaction to the alert for 3 hours; stopped holding it");
        return { watch: await handOff(ctx, state, url, watch, true), failure: null };
      }
      const receipt = await checkReceipt(ctx, state, url, watch);
      if (receipt.status === "acknowledged") {
        log(state, ctx, "info", url, "Alert acknowledged; the product is yours to buy");
        return { watch: await handOff(ctx, state, url, receipt.watch, false), failure: null };
      }
      if (receipt.status === "expired") {
        log(state, ctx, "info", url, "Alert expired unanswered; stopped holding it");
        return { watch: await handOff(ctx, state, url, receipt.watch, false), failure: null };
      }
      const current = receipt.watch;
      if (!current.hold && !listing.available) {
        log(state, ctx, "info", url, canHold(look) ? "Sold out again before it could be reserved" : "Sold out again");
        if (current.receipt) await cancelEmergency(ctx, state, url, current.receipt);
        return { watch: { kind: "watching" }, failure: null };
      }
      if (!canHold(look)) return { watch: current, failure: null };
      const renewThresholdMs = ctx.config.intervalSeconds * 1000 + RENEW_BEFORE_EXPIRY_MS;
      const due = current.hold
        ? current.hold.until !== null && current.hold.until - ctx.now() <= renewThresholdMs
        : listing.available;
      if (!due) return { watch: current, failure: null };
      const { hold, failure } = await reserve(ctx, state, look, current.hold);
      if (current.hold && !hold) log(state, ctx, "error", url, `Could not renew the hold: ${failure}`);
      if (!current.hold && hold) {
        log(state, ctx, "alert", url, holdSummary(look, hold, null));
        if (current.delivered) {
          const m = messages[ctx.config.language];
          await notify(ctx, state, url, {
            kind: "reserved",
            title: m.reservedTitle(nameOf(url, state.products[url].seen)),
            ...holdMessage(ctx, look, { ...current, hold }, null),
          });
        }
      }
      return { watch: { ...current, hold }, failure: null };
    }
    case "handedOff":
      return { watch: listing.available ? watch : { kind: "watching" }, failure: null };
    default: {
      const exhaustive: never = watch;
      return exhaustive;
    }
  }
}

const canHold = (look: Look): look is Look & { adapter: { cart: CartAdapter } } =>
  look.adapter.cart !== undefined && look.listing.cartItem !== null;

async function deliverRestock(
  ctx: Context,
  state: State,
  look: Look,
  alert: Extract<Watch, { kind: "alerted" }>,
  failure: string | null,
): Promise<Watch> {
  const m = messages[ctx.config.language];
  const delivery = await notify(ctx, state, look.url, {
    kind: "restock",
    title: m.restockTitle(nameOf(look.url, state.products[look.url].seen)),
    ...holdMessage(ctx, look, alert, failure),
  });
  return delivery ? { ...alert, delivered: true, receipt: delivery.receipt } : alert;
}

async function checkReceipt(
  ctx: Context,
  state: State,
  url: string,
  watch: Extract<Watch, { kind: "alerted" }>,
): Promise<{ status: "acknowledged" | "expired" | null; watch: Extract<Watch, { kind: "alerted" }> }> {
  if (!watch.receipt || !ctx.channels.includes("pushover")) return { status: null, watch };
  try {
    return { status: await pushoverAcknowledged(ctx.transport, ctx.values, watch.receipt), watch };
  } catch (err) {
    if (!watch.receiptErrorLogged) {
      log(state, ctx, "error", url, `Could not check Pushover receipt: ${errorText(err)}`);
      return { status: null, watch: { ...watch, receiptErrorLogged: true } };
    }
    return { status: null, watch };
  }
}

async function cancelEmergency(ctx: Context, state: State, url: string, receipt: string): Promise<void> {
  if (!ctx.channels.includes("pushover")) return;
  try {
    await cancelPushover(ctx.transport, ctx.values, receipt);
  } catch (err) {
    log(state, ctx, "error", url, `Could not cancel Pushover alert: ${errorText(err)}`);
  }
}

async function handOff(ctx: Context, state: State, url: string, watch: Watch, cancelReceipt: boolean): Promise<Watch> {
  if (watch.kind === "alerted") {
    if (watch.hold) await freeOwnHold(ctx, state, url, watch.hold);
    if (cancelReceipt && watch.receipt) await cancelEmergency(ctx, state, url, watch.receipt);
  }
  return { kind: "handedOff" };
}

/** Sends to every channel and logs failures; returns null when nothing was delivered. */
async function notify(ctx: Context, state: State, url: string | null, n: Notification) {
  try {
    const delivery = await broadcast(ctx.transport, ctx.values, ctx.channels, n);
    for (const f of delivery.failures) log(state, ctx, "error", url, `${f.channel} failed: ${f.error}`);
    return delivery;
  } catch (err) {
    log(state, ctx, "error", url, `Notification not delivered: ${errorText(err)}`);
    return null;
  }
}

const alertLink = (ctx: Context, url: string, token: string) => (ctx.linkBase ? `${ctx.linkBase}/go/${token}` : url);

function holdMessage(
  ctx: Context,
  look: Look,
  alert: Extract<Watch, { kind: "alerted" }>,
  failure: string | null,
): Pick<Notification, "message" | "url" | "urlTitle"> {
  const m = messages[ctx.config.language];
  const url = alertLink(ctx, look.url, alert.token);
  const stock = m.stock(look.listing.stock);
  if (!canHold(look)) return { message: m.available(stock), url, urlTitle: m.openProduct };
  if (!alert.hold) return { message: m.notHeld(stock, failure ?? "?"), url, urlTitle: m.openProduct };
  switch (alert.hold.cart.kind) {
    case "user":
      return { message: m.heldYours(stock), url, urlTitle: m.openProduct };
    case "own":
      return { message: m.heldOwn(stock), url, urlTitle: ctx.linkBase ? m.releaseAndOpen : m.openProduct };
    default: {
      const exhaustive: never = alert.hold.cart;
      return exhaustive;
    }
  }
}

function holdSummary(look: Look, hold: Hold | null, failure: string | null): string {
  const what = describe(look.listing);
  if (!canHold(look)) return `${what}; alerted`;
  if (!hold) return `${what}; could not reserve it (${failure})`;
  return `${what}; reserved in ${hold.cart.kind === "user" ? "your cart" : "stargazer's cart"}`;
}

// --- carts ------------------------------------------------------------------------------------

const memo = (state: State, url: string): Memo => (state.memos[originOf(url)] ??= {});

const cartOf = (state: State, url: string): CartAdapter | null => {
  const id = state.products[url]?.seen?.adapter;
  return (id && adapterById(id)?.cart) || null;
};

const holdCart = (hold: Hold): CartAdapter | null => adapterById(hold.adapter)?.cart ?? null;

/**
 * The product whose shop the cart cookie belongs to: the first watched product whose shop takes
 * reservations. The cookie is never sent to any other origin.
 */
function cookieProduct(ctx: Context, state: State): { url: string; cart: CartAdapter } | null {
  for (const url of ctx.config.products) {
    const cart = cartOf(state, url);
    if (cart) return { url, cart };
  }
  return null;
}

function userCookie(ctx: Context, state: State, url: string): string | null {
  const owner = cookieProduct(ctx, state);
  return ctx.config.cookie && owner && originOf(owner.url) === originOf(url) ? ctx.config.cookie : null;
}

async function reserve(
  ctx: Context,
  state: State,
  look: Look & { adapter: { cart: CartAdapter } },
  prev: Hold | null,
): Promise<{ hold: Hold | null; failure: string | null }> {
  const item = look.listing.cartItem as CartItem;
  const quantity = quantityFor(ctx, look.listing.stock, item.maxPerOrder);
  const cookie = prev?.cart.kind === "own" ? prev.cart.cookie : userCookie(ctx, state, look.url);
  let write;
  try {
    write = await look.adapter.cart.write(ctx.transport.fetch, memo(state, look.url), {
      productUrl: look.url,
      cookie,
      itemId: item.id,
      quantity,
    });
  } catch (err) {
    return { hold: null, failure: errorText(err) };
  }
  const line = write.result.ok ? write.result.line : null;
  if (!line || line.quantity === 0) {
    return { hold: null, failure: write.result.ok ? "the shop returned no cart line" : write.result.error };
  }
  // The shop opens a fresh cart, and sets its cookie, whenever the cookie sent is missing or no
  // longer valid.
  const cart: Cart = write.issuedCookie
    ? { kind: "own", cookie: write.issuedCookie }
    : (prev?.cart ?? { kind: "user" });
  return {
    hold: { adapter: look.adapter.id, itemId: item.id, quantity: line.quantity, cart, until: line.expiresAt },
    failure: null,
  };
}

const quantityFor = (ctx: Context, stock: number | null, maxPerOrder: number | null) =>
  Math.max(1, Math.min(ctx.config.quantity, stock ?? Infinity, maxPerOrder ?? Infinity));

async function freeOwnHold(ctx: Context, state: State, url: string, hold: Hold): Promise<void> {
  if (hold.cart.kind !== "own") return;
  const cart = holdCart(hold);
  if (!cart) return;
  try {
    await cart.write(ctx.transport.fetch, memo(state, url), {
      productUrl: url,
      cookie: hold.cart.cookie,
      itemId: hold.itemId,
      quantity: 0,
    });
  } catch (err) {
    log(state, ctx, "error", url, `Could not release stargazer's hold (it expires on its own): ${errorText(err)}`);
  }
}

// Daily, and whenever the cookie changes: asks the shop whether it still accepts the user's cookie.
async function checkCookie(ctx: Context, state: State): Promise<void> {
  const cookie = ctx.config.cookie;
  const owner = cookieProduct(ctx, state);
  if (cookie === null || owner === null) {
    state.cookieCheck = null;
    return;
  }
  const origin = originOf(owner.url);
  const last = state.cookieCheck;
  const same = last?.cookie === cookie && last.origin === origin;
  if (same && ctx.now() - last.at < COOKIE_CHECK_EVERY_MS) return;
  const valid = await owner.cart.accepts(ctx.transport.fetch, memo(state, owner.url), owner.url, cookie);
  state.cookieCheck = { cookie, origin, valid, at: ctx.now() };
  if (valid || (same && !last.valid)) return;
  const m = messages[ctx.config.language];
  log(state, ctx, "error", null, "The shop no longer accepts your cart cookie");
  await notify(ctx, state, null, { kind: "problem", title: m.cookieTitle, message: m.cookieBody });
}

// --- the alert link and the checkout userscript -----------------------------------------------

/**
 * The "Release & open" / "Open product" alert link: the user is taking over. For shops that take
 * reservations, the product URL carries a claim in its fragment (never sent to the shop) for the
 * optional checkout userscript.
 */
export async function openAlert(ctx: Context, prev: State, token: string): Promise<{ state: State; url: string }> {
  const state = await adopt(ctx, prev);
  const url = Object.keys(state.products).find((u) => {
    const w = state.products[u].watch;
    return w.kind === "alerted" && w.token === token;
  });
  if (!url) return { state, url: ctx.config.listingUrl ?? ctx.config.products[0] };
  log(state, ctx, "info", url, "Alert link opened; the product is yours to buy");
  const watch = state.products[url].watch;
  const heldInYourCart = watch.kind === "alerted" && watch.hold?.cart.kind === "user";
  state.products[url].watch = await handOff(ctx, state, url, watch, true);
  if (!cartOf(state, url)) return { state, url };
  const claim = ctx.randomId();
  state.claims[claim] = { url, heldInYourCart, expiresAt: ctx.now() + CLAIM_TTL_MS };
  return { state, url: `${url}#stargazer=${claim}` };
}

export class ClaimError extends Error {}

function claimed(state: State, claim: string): Claim & { seen: Seen; item: CartItem; cart: CartAdapter } {
  const c = state.claims[claim];
  const seen = c && state.products[c.url]?.seen;
  const cart = c && cartOf(state, c.url);
  if (!c || !seen?.cartItem || !cart) {
    throw new ClaimError("this alert link has expired; open the product and add it to your cart");
  }
  return { ...c, seen, item: seen.cartItem, cart };
}

/** What the checkout userscript needs to put the product in its browser's cart and fill the form. */
export interface Handoff {
  product: {
    productId: string;
    slug: string;
    name: string;
    priceCents: number;
    currency: string;
    imagePath: string | null;
  };
  quantity: number;
  productUrl: string;
  checkoutUrl: string;
  actionId: string;
  heldInYourCart: boolean;
  details: Config["checkout"];
}

export async function handoff(ctx: Context, prev: State, claim: string): Promise<{ state: State; value: Handoff }> {
  const state = await adopt(ctx, prev);
  const c = claimed(state, claim);
  const browser = await c.cart.browserCart(ctx.transport.fetch, memo(state, c.url), c.url);
  return {
    state,
    value: {
      product: {
        productId: c.item.id,
        slug: c.item.slug,
        name: c.item.name,
        priceCents: c.item.priceCents,
        currency: c.item.currency,
        imagePath: c.item.imagePath,
      },
      quantity: quantityFor(ctx, c.seen.stock === null ? null : Math.max(1, c.seen.stock), c.item.maxPerOrder),
      productUrl: c.url,
      checkoutUrl: browser.checkoutUrl,
      actionId: browser.actionId,
      heldInYourCart: c.heldInYourCart,
      details: ctx.config.checkout,
    },
  };
}

/** The userscript runs in another browser (another cart): free the hold in your cart for it. */
export async function releaseForClaim(ctx: Context, prev: State, claim: string): Promise<State> {
  const state = await adopt(ctx, prev);
  const c = claimed(state, claim);
  const cookie = userCookie(ctx, state, c.url);
  if (!c.heldInYourCart || !cookie) return state;
  await c.cart.write(ctx.transport.fetch, memo(state, c.url), {
    productUrl: c.url,
    cookie,
    itemId: c.item.id,
    quantity: 0,
  });
  state.claims[claim] = { ...state.claims[claim], heldInYourCart: false };
  log(state, ctx, "info", c.url, "Moved the reservation to the browser that opened the alert");
  return state;
}

/** The order was placed: send the shop's payment page to every channel. */
export async function orderPlaced(ctx: Context, prev: State, claim: string, paymentUrl: string): Promise<State> {
  const state = await adopt(ctx, prev);
  const c = claimed(state, claim);
  let url: URL;
  try {
    url = new URL(paymentUrl);
  } catch {
    throw new ClaimError("not a payment URL");
  }
  if (url.protocol !== "https:") throw new ClaimError("not a payment URL");
  delete state.claims[claim];
  log(state, ctx, "alert", c.url, "Order placed; sent the payment link");
  const m = messages[ctx.config.language];
  await notify(ctx, state, c.url, {
    kind: "payment",
    title: m.paymentTitle(nameOf(c.url, c.seen)),
    message: m.paymentBody,
    url: url.href,
    urlTitle: m.pay,
  });
  return state;
}

// --- dashboard --------------------------------------------------------------------------------

export class NotWatchedError extends Error {}

/** Dashboard "Let it go" / "Watch again": back to watching, releasing any stargazer hold. */
export async function rearm(ctx: Context, prev: State, url: string): Promise<State> {
  const state = await adopt(ctx, prev);
  const ps = state.products[url];
  if (!ps) throw new NotWatchedError(`not watching ${url}`);
  await handOff(ctx, state, url, ps.watch, true);
  ps.watch = { kind: "watching" };
  log(state, ctx, "info", url, "Re-armed from the dashboard");
  return state;
}

/** Origins of watched shops that take reservations: where the checkout userscript may run. */
export function cartOrigins(config: Config | null, state: State): string[] {
  if (!config) return [];
  return [...new Set(config.products.filter((u) => cartOf(state, u)).map(originOf))];
}

export function cookieState(config: Config | null, state: State): CookieState {
  if (!config?.cookie) return "unset";
  const c = state.cookieCheck;
  if (!c || c.cookie !== config.cookie) return "unchecked";
  return c.valid ? "valid" : "expired";
}

export function productStatuses(config: Config | null, state: State): ProductStatus[] {
  if (!config) return [];
  return config.products.map((url) => {
    const ps = state.products[url];
    const seen = ps?.seen ?? null;
    const watch = ps?.watch ?? { kind: "watching" };
    const hold = watch.kind === "alerted" ? watch.hold : null;
    return {
      url,
      label: productLabel(url),
      adapter: seen?.adapter ?? null,
      reserves: seen ? seen.cartItem !== null && adapterById(seen.adapter)?.cart !== undefined : null,
      name: seen?.name ?? null,
      imageUrl: seen?.imageUrl ?? null,
      price: seen?.price ?? null,
      available: seen?.available ?? null,
      stock: seen?.stock ?? null,
      checkedAt: seen?.checkedAt ?? null,
      watch: watch.kind,
      alertedAt: watch.kind === "alerted" ? watch.at : null,
      hold: hold ? { cart: hold.cart.kind === "user" ? "yours" : "stargazer", until: hold.until } : null,
    };
  });
}
