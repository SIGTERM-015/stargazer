// The watch loop: pure state in, state out, with all I/O behind `Context`.

import type { ChannelId, CookieState, LogEvent, Pause, ProductStatus } from "./api.ts";
import type { Config, Values } from "./config.ts";
import { messages } from "./messages.ts";
import { type Notification, type Transport, broadcast, cancelPushover, pushoverAcknowledged } from "./notify.ts";
import {
  type CartWrite,
  type Product,
  NIL_PRODUCT_ID,
  UnknownActionError,
  discoverCartAction,
  checkoutUrl,
  expiresAtMs,
  fetchProduct,
  productUrl,
  writeCartLine,
} from "./shop.ts";

// Where a reservation lives: the user's own cart (their __Host-cart_id), or a cart stargazer
// opened because the user's cookie is missing or expired.
export type Cart = { kind: "user" } | { kind: "own"; cookie: string };

export interface Hold {
  productId: string;
  quantity: number;
  cart: Cart;
  until: number | null;
}

export type Watch =
  // Out of stock, or never seen in stock: reserve and alert on restock.
  | { kind: "watching" }
  // Restock alert raised. The hold is kept alive (or retried) until the user takes over: they open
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
  id: string;
  name: string;
  priceCents: number;
  currency: string;
  price: string | null;
  imagePath: string | null;
  imageUrl: string | null;
  stock: number;
  maxPerOrder: number | null;
  checkedAt: number;
}

// Handed to the checkout userscript through the alert link (#stargazer=<id>): lets the browser
// that opened the link take over the reservation, fill the checkout form and report the order.
export interface Claim {
  slug: string;
  // Where the reservation was when the link was opened; "user" holds may be released on request
  // so another browser (another cart) can take them.
  heldInYourCart: boolean;
  expiresAt: number;
}

export interface ProductState {
  watch: Watch;
  seen: Seen | null;
}

export interface State {
  // Origin of the shop the rest of the state belongs to; a new SHOP_URL starts from scratch.
  shop: string | null;
  shopListingUrl?: string | null;
  actionId: string | null;
  products: Record<string, ProductState>;
  lastCheckAt: number | null;
  lastError: string | null;
  failingSince: number | null;
  outageNotified: boolean;
  cookieCheck: { cookie: string; valid: boolean; at: number } | null;
  claims: Record<string, Claim>;
  // `begun` is set once the running alerts were stopped for this pause.
  pause?: (Pause & { begun: boolean }) | null;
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
  // Optional incremental persistence hook called after each product step and before/after restock delivery.
  persist?: (state: State) => Promise<void>;
}

export const initialState = (): State => ({
  shop: null,
  shopListingUrl: null,
  actionId: null,
  products: {},
  lastCheckAt: null,
  lastError: null,
  failingSince: null,
  outageNotified: false,
  cookieCheck: null,
  claims: {},
  events: [],
});

const OUTAGE_ALERT_AFTER_MS = 15 * 60_000;
const RENEW_BEFORE_EXPIRY_MS = 3 * 60_000;
export const HOLD_MAX_MS = 3 * 60 * 60_000;
const COOKIE_CHECK_EVERY_MS = 24 * 60 * 60_000;
export const CLAIM_TTL_MS = 60 * 60_000;
const MAX_EVENTS = 100;

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

function log(state: State, ctx: Pick<Context, "now">, level: LogEvent["level"], slug: string | null, message: string) {
  state.events.unshift({ at: ctx.now(), level, slug, message });
  state.events.length = Math.min(state.events.length, MAX_EVENTS);
}

/** Aligns the state with the current configuration: new shop, added and removed products. */
async function adopt(ctx: Context, prev: State): Promise<State> {
  const state: State = structuredClone(prev);
  const shopChanged = state.shop !== ctx.config.shop.origin;
  const kept = new Set(ctx.config.products);
  const droppedEntries = Object.entries(state.products).filter(([slug]) => shopChanged || !kept.has(slug));
  if (droppedEntries.length > 0 && state.shop) {
    const releaseShop = shopChanged
      ? { origin: state.shop, listingUrl: state.shopListingUrl ?? `${state.shop}/shop` }
      : ctx.config.shop;
    const releaseCtx: Context = shopChanged ? { ...ctx, config: { ...ctx.config, shop: releaseShop } } : ctx;
    for (const [slug, ps] of droppedEntries) {
      if (ps.watch.kind === "alerted") {
        if (ps.watch.hold) await freeOwnHold(releaseCtx, state, slug, ps.watch.hold);
        if (ps.watch.receipt) await cancelEmergency(ctx, state, slug, ps.watch.receipt);
      }
    }
  }
  if (shopChanged) {
    Object.assign(state, {
      ...initialState(),
      events: state.events,
      shop: ctx.config.shop.origin,
      shopListingUrl: ctx.config.shop.listingUrl,
    });
  } else {
    state.shopListingUrl = ctx.config.shop.listingUrl;
  }
  state.products = Object.fromEntries(
    ctx.config.products.map((slug) => [slug, state.products[slug] ?? { watch: { kind: "watching" }, seen: null }]),
  );
  state.claims = Object.fromEntries(
    Object.entries(state.claims ?? {}).filter(([, c]) => c.expiresAt > ctx.now() && c.slug in state.products),
  );
  return state;
}

export const MAX_PAUSE_MS = 366 * 24 * 60 * 60_000;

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
  if (!Number.isFinite(window.until) || window.until <= from)
    throw new PauseError("the pause must end after it starts");
  if (window.until - now > MAX_PAUSE_MS) throw new PauseError("pauses can last up to a year");
  state.pause = { from, until: window.until, begun: false };
  if (from > now) log(state, ctx, "info", null, "Pause scheduled");
  await applyPause(ctx, state);
  return state;
}

export class PauseError extends Error {}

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
    // products go back to watching, so a product still in stock is reported when the pause ends.
    for (const [slug, ps] of Object.entries(state.products)) {
      if (ps.watch.kind !== "alerted") continue;
      await handOff(ctx, state, slug, ps.watch, true);
      ps.watch = { kind: "watching" };
    }
    state.pause = { ...pause, begun: true };
    log(state, ctx, "info", null, "Observation paused");
  }
  return true;
}

export async function tick(ctx: Context, prev: State): Promise<State> {
  const state = await adopt(ctx, prev);
  if (await applyPause(ctx, state)) return state;
  const errors: string[] = [];
  try {
    await checkCookie(ctx, state);
  } catch (err) {
    errors.push(`cart cookie check: ${errorText(err)}`);
  }
  for (const slug of ctx.config.products) {
    try {
      const product = await fetchProduct(ctx.transport.fetch, ctx.config.shop, slug);
      const ps = state.products[slug];
      if (ps.seen && ps.seen.stock !== product.stock) {
        log(state, ctx, "info", slug, `Stock ${ps.seen.stock} → ${product.stock}`);
      }
      ps.seen = {
        id: product.id,
        name: product.name,
        priceCents: product.priceCents,
        currency: product.currency,
        price: product.price,
        imagePath: product.imagePath,
        imageUrl: product.imageUrl,
        stock: product.stock,
        maxPerOrder: product.maxPerOrder,
        checkedAt: ctx.now(),
      };
      const outcome = await step(ctx, state, product, ps.watch);
      ps.watch = outcome.watch;
      if (ps.watch.kind === "alerted" && !ps.watch.delivered) {
        // Persist the alerted state (with delivered: false) BEFORE sending the notification so a
        // crash or reset during delivery never causes a duplicate reservation/alert.
        await ctx.persist?.(state);
        ps.watch = await deliverRestock(ctx, state, product, ps.watch, outcome.failure);
      }
    } catch (err) {
      errors.push(`${slug}: ${errorText(err)}`);
    }
    await ctx.persist?.(state);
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

async function step(
  ctx: Context,
  state: State,
  product: Product,
  watch: Watch,
): Promise<{ watch: Watch; failure: string | null }> {
  switch (watch.kind) {
    case "watching": {
      if (product.stock === 0) return { watch, failure: null };
      if (ctx.channels.length === 0) return { watch, failure: null };
      const { hold, failure } = await reserve(ctx, state, product, null);
      const alert: Watch = {
        kind: "alerted",
        at: ctx.now(),
        token: ctx.randomId(),
        delivered: false,
        receipt: null,
        hold,
      };
      log(state, ctx, "alert", product.slug, holdSummary(product, hold, failure));
      return { watch: alert, failure };
    }
    case "alerted": {
      if (ctx.now() - watch.at >= HOLD_MAX_MS) {
        log(state, ctx, "info", product.slug, "No reaction to the alert for 3 hours; stopped holding it");
        return { watch: await handOff(ctx, state, product.slug, watch, true), failure: null };
      }
      const receipt = await checkReceipt(ctx, state, product.slug, watch);
      if (receipt.status === "acknowledged") {
        log(state, ctx, "info", product.slug, "Alert acknowledged; the product is yours to buy");
        return { watch: await handOff(ctx, state, product.slug, receipt.watch, false), failure: null };
      }
      if (receipt.status === "expired") {
        log(state, ctx, "info", product.slug, "Alert expired unanswered; stopped holding it");
        return { watch: await handOff(ctx, state, product.slug, receipt.watch, false), failure: null };
      }
      const current = receipt.watch;
      if (!current.hold && product.stock === 0) {
        log(state, ctx, "info", product.slug, "Sold out again before it could be reserved");
        if (current.receipt) await cancelEmergency(ctx, state, product.slug, current.receipt);
        return { watch: { kind: "watching" }, failure: null };
      }
      const renewThresholdMs = ctx.config.intervalSeconds * 1000 + RENEW_BEFORE_EXPIRY_MS;
      const due = current.hold
        ? current.hold.until !== null && current.hold.until - ctx.now() <= renewThresholdMs
        : product.stock > 0;
      if (!due) return { watch: current, failure: null };
      const { hold, failure } = await reserve(ctx, state, product, current.hold);
      if (current.hold && !hold) log(state, ctx, "error", product.slug, `Could not renew the hold: ${failure}`);
      if (!current.hold && hold) {
        log(state, ctx, "alert", product.slug, holdSummary(product, hold, null));
        if (current.delivered) {
          const m = messages[ctx.config.language];
          await notify(ctx, state, product.slug, {
            kind: "reserved",
            title: m.reservedTitle(product.name),
            ...holdMessage(ctx, product, { ...current, hold }, null),
          });
        }
      }
      return { watch: { ...current, hold }, failure: null };
    }
    case "handedOff":
      return { watch: product.stock === 0 ? { kind: "watching" } : watch, failure: null };
    default: {
      const exhaustive: never = watch;
      return exhaustive;
    }
  }
}

async function deliverRestock(
  ctx: Context,
  state: State,
  product: Product,
  alert: Extract<Watch, { kind: "alerted" }>,
  failure: string | null,
): Promise<Watch> {
  const m = messages[ctx.config.language];
  const delivery = await notify(ctx, state, product.slug, {
    kind: "restock",
    title: m.restockTitle(product.name),
    ...holdMessage(ctx, product, alert, failure),
  });
  return delivery ? { ...alert, delivered: true, receipt: delivery.receipt } : alert;
}

async function checkReceipt(
  ctx: Context,
  state: State,
  slug: string,
  watch: Extract<Watch, { kind: "alerted" }>,
): Promise<{ status: "acknowledged" | "expired" | null; watch: Extract<Watch, { kind: "alerted" }> }> {
  if (!watch.receipt || !ctx.channels.includes("pushover")) return { status: null, watch };
  try {
    return { status: await pushoverAcknowledged(ctx.transport, ctx.values, watch.receipt), watch };
  } catch (err) {
    if (!watch.receiptErrorLogged) {
      log(state, ctx, "error", slug, `Could not check Pushover receipt: ${errorText(err)}`);
      return { status: null, watch: { ...watch, receiptErrorLogged: true } };
    }
    return { status: null, watch };
  }
}

async function cancelEmergency(ctx: Context, state: State, slug: string, receipt: string): Promise<void> {
  if (!ctx.channels.includes("pushover")) return;
  try {
    await cancelPushover(ctx.transport, ctx.values, receipt);
  } catch (err) {
    log(state, ctx, "error", slug, `Could not cancel Pushover alert: ${errorText(err)}`);
  }
}

async function handOff(ctx: Context, state: State, slug: string, watch: Watch, cancelReceipt: boolean): Promise<Watch> {
  if (watch.kind === "alerted") {
    if (watch.hold) await freeOwnHold(ctx, state, slug, watch.hold);
    if (cancelReceipt && watch.receipt) await cancelEmergency(ctx, state, slug, watch.receipt);
  }
  return { kind: "handedOff" };
}

/** Sends to every channel and logs failures; returns null when nothing was delivered. */
async function notify(ctx: Context, state: State, slug: string | null, n: Notification) {
  try {
    const delivery = await broadcast(ctx.transport, ctx.values, ctx.channels, n);
    for (const f of delivery.failures) log(state, ctx, "error", slug, `${f.channel} failed: ${f.error}`);
    return delivery;
  } catch (err) {
    log(state, ctx, "error", slug, `Notification not delivered: ${errorText(err)}`);
    return null;
  }
}

const alertLink = (ctx: Context, product: Product, token: string) =>
  ctx.linkBase ? `${ctx.linkBase}/go/${token}` : productUrl(ctx.config.shop, product.slug);

function holdMessage(
  ctx: Context,
  product: Product,
  alert: Extract<Watch, { kind: "alerted" }>,
  failure: string | null,
): Pick<Notification, "message" | "url" | "urlTitle"> {
  const m = messages[ctx.config.language];
  const url = alertLink(ctx, product, alert.token);
  if (!alert.hold) return { message: m.notHeld(product.stock, failure ?? "?"), url, urlTitle: m.openProduct };
  switch (alert.hold.cart.kind) {
    case "user":
      return { message: m.heldYours(product.stock), url, urlTitle: m.openProduct };
    case "own":
      return { message: m.heldOwn(product.stock), url, urlTitle: ctx.linkBase ? m.releaseAndOpen : m.openProduct };
    default: {
      const exhaustive: never = alert.hold.cart;
      return exhaustive;
    }
  }
}

function holdSummary(product: Product, hold: Hold | null, failure: string | null): string {
  if (!hold) return `${product.stock} in stock; could not reserve it (${failure})`;
  return `${product.stock} in stock; reserved in ${hold.cart.kind === "user" ? "your cart" : "stargazer's cart"}`;
}

async function reserve(
  ctx: Context,
  state: State,
  product: Product,
  prev: Hold | null,
): Promise<{ hold: Hold | null; failure: string | null }> {
  const quantity = quantityFor(ctx, product);
  const sent = prev?.cart.kind === "own" ? prev.cart.cookie : ctx.config.cookie;
  let write: CartWrite;
  try {
    write = await cartWrite(ctx, state, product.slug, { cookie: sent, productId: product.id, quantity });
  } catch (err) {
    return { hold: null, failure: errorText(err) };
  }
  const line = write.result.ok ? write.result.line : null;
  if (!line || line.quantity === 0) {
    return { hold: null, failure: write.result.ok ? "the shop returned no cart line" : write.result.error };
  }
  // The shop opens a fresh cart, and sets its cookie, whenever the cookie we sent is missing or
  // no longer valid.
  const cart: Cart = write.issuedCookie
    ? { kind: "own", cookie: write.issuedCookie }
    : (prev?.cart ?? { kind: "user" });
  return { hold: { productId: product.id, quantity: line.quantity, cart, until: expiresAtMs(line) }, failure: null };
}

const quantityFor = (ctx: Context, p: { stock: number; maxPerOrder: number | null }) =>
  Math.max(1, Math.min(ctx.config.quantity, p.stock, p.maxPerOrder ?? Number.POSITIVE_INFINITY));

async function freeOwnHold(ctx: Context, state: State, slug: string, hold: Hold): Promise<void> {
  if (hold.cart.kind !== "own") return;
  try {
    await cartWrite(ctx, state, slug, { cookie: hold.cart.cookie, productId: hold.productId, quantity: 0 });
  } catch (err) {
    log(state, ctx, "error", slug, `Could not release stargazer's hold (it expires on its own): ${errorText(err)}`);
  }
}

// Uses the known add-to-cart action, finding it again when the shop redeployed.
async function cartWrite(
  ctx: Context,
  state: State,
  slug: string,
  opts: { cookie: string | null; productId: string; quantity: number },
): Promise<CartWrite> {
  const run = (actionId: string) => writeCartLine(ctx.transport.fetch, ctx.config.shop, { actionId, slug, ...opts });
  if (state.actionId) {
    try {
      return await run(state.actionId);
    } catch (err) {
      if (!(err instanceof UnknownActionError)) throw err;
    }
  }
  state.actionId = await discoverCartAction(ctx.transport.fetch, ctx.config.shop, slug);
  log(state, ctx, "info", null, "Found the shop's add-to-cart action");
  return run(state.actionId);
}

// Daily, and whenever the cookie changes: a no-op cart write that tells whether the shop still
// accepts the user's cookie.
async function checkCookie(ctx: Context, state: State): Promise<void> {
  const cookie = ctx.config.cookie;
  if (cookie === null) {
    state.cookieCheck = null;
    return;
  }
  const last = state.cookieCheck;
  if (last && last.cookie === cookie && ctx.now() - last.at < COOKIE_CHECK_EVERY_MS) return;
  const write = await cartWrite(ctx, state, ctx.config.products[0], { cookie, productId: NIL_PRODUCT_ID, quantity: 0 });
  const valid = write.issuedCookie === null;
  state.cookieCheck = { cookie, valid, at: ctx.now() };
  if (valid || (last?.cookie === cookie && !last.valid)) return;
  const m = messages[ctx.config.language];
  log(state, ctx, "error", null, "The shop no longer accepts your cart cookie");
  await notify(ctx, state, null, { kind: "problem", title: m.cookieTitle, message: m.cookieBody });
}

/**
 * The "Release & open" / "Open product" alert link: the user is taking over. The product URL
 * carries a claim in its fragment (never sent to the shop) for the optional checkout userscript.
 */
export async function openAlert(ctx: Context, prev: State, token: string): Promise<{ state: State; url: string }> {
  const state = await adopt(ctx, prev);
  const slug = Object.keys(state.products).find((s) => {
    const w = state.products[s].watch;
    return w.kind === "alerted" && w.token === token;
  });
  if (!slug) return { state, url: ctx.config.shop.listingUrl };
  log(state, ctx, "info", slug, "Alert link opened; the product is yours to buy");
  const watch = state.products[slug].watch;
  const heldInYourCart = watch.kind === "alerted" && watch.hold?.cart.kind === "user";
  state.products[slug].watch = await handOff(ctx, state, slug, watch, true);
  const claim = ctx.randomId();
  state.claims[claim] = { slug, heldInYourCart, expiresAt: ctx.now() + CLAIM_TTL_MS };
  return { state, url: `${productUrl(ctx.config.shop, slug)}#stargazer=${claim}` };
}

export class ClaimError extends Error {}

function claimed(state: State, claim: string): Claim & { seen: Seen } {
  const c = state.claims[claim];
  const seen = c && state.products[c.slug]?.seen;
  if (!c || !seen) throw new ClaimError("this alert link has expired; open the product and add it to your cart");
  return { ...c, seen };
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
  if (!state.actionId) {
    state.actionId = await discoverCartAction(ctx.transport.fetch, ctx.config.shop, c.slug);
  }
  return {
    state,
    value: {
      product: {
        productId: c.seen.id,
        slug: c.slug,
        name: c.seen.name,
        priceCents: c.seen.priceCents,
        currency: c.seen.currency,
        imagePath: c.seen.imagePath,
      },
      quantity: quantityFor(ctx, { stock: Math.max(1, c.seen.stock), maxPerOrder: c.seen.maxPerOrder }),
      productUrl: productUrl(ctx.config.shop, c.slug),
      checkoutUrl: checkoutUrl(ctx.config.shop),
      actionId: state.actionId,
      heldInYourCart: c.heldInYourCart,
      details: ctx.config.checkout,
    },
  };
}

/** The userscript runs in another browser (another cart): free the hold in your cart for it. */
export async function releaseForClaim(ctx: Context, prev: State, claim: string): Promise<State> {
  const state = await adopt(ctx, prev);
  const c = claimed(state, claim);
  if (!c.heldInYourCart || !ctx.config.cookie) return state;
  await cartWrite(ctx, state, c.slug, { cookie: ctx.config.cookie, productId: c.seen.id, quantity: 0 });
  state.claims[claim] = { ...state.claims[claim], heldInYourCart: false };
  log(state, ctx, "info", c.slug, "Moved the reservation to the browser that opened the alert");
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
  log(state, ctx, "alert", c.slug, "Order placed; sent the payment link");
  const m = messages[ctx.config.language];
  await notify(ctx, state, c.slug, {
    kind: "payment",
    title: m.paymentTitle(c.seen.name),
    message: m.paymentBody,
    url: url.href,
    urlTitle: m.pay,
  });
  return state;
}

/** Dashboard "Re-arm": back to watching, releasing any stargazer hold. */
export async function rearm(ctx: Context, prev: State, slug: string): Promise<State> {
  const state = await adopt(ctx, prev);
  const ps = state.products[slug];
  if (!ps) throw new Error(`not watching ${slug}`);
  await handOff(ctx, state, slug, ps.watch, true);
  ps.watch = { kind: "watching" };
  log(state, ctx, "info", slug, "Re-armed from the dashboard");
  return state;
}

export function cookieState(config: Config | null, state: State): CookieState {
  if (!config?.cookie) return "unset";
  const c = state.cookieCheck;
  if (!c || c.cookie !== config.cookie) return "unchecked";
  return c.valid ? "valid" : "expired";
}

export function productStatuses(config: Config | null, state: State): ProductStatus[] {
  if (!config) return [];
  return config.products.map((slug) => {
    const ps = state.shop === config.shop.origin ? state.products[slug] : undefined;
    const watch = ps?.watch ?? { kind: "watching" };
    const hold = watch.kind === "alerted" ? watch.hold : null;
    return {
      slug,
      url: productUrl(config.shop, slug),
      name: ps?.seen?.name ?? null,
      imageUrl: ps?.seen?.imageUrl ?? null,
      price: ps?.seen?.price ?? null,
      stock: ps?.seen?.stock ?? null,
      checkedAt: ps?.seen?.checkedAt ?? null,
      watch: watch.kind,
      alertedAt: watch.kind === "alerted" ? watch.at : null,
      hold: hold ? { cart: hold.cart.kind === "user" ? "yours" : "stargazer", until: hold.until } : null,
    };
  });
}
