import assert from "node:assert/strict";
import { test } from "node:test";
import { LOGIN_MAX_FAILURES, LOGIN_WINDOW_MS, attemptLogin, createSerializer } from "../src/auth.ts";
import {
  CLAIM_TTL_MS,
  ClaimError,
  HOLD_MAX_MS,
  PauseError,
  type State,
  handoff,
  initialState,
  openAlert,
  orderPlaced,
  productStatuses,
  rearm,
  releaseForClaim,
  setPause,
  upgrade,
} from "../src/monitor.ts";
import { userscript } from "../src/userscript.ts";
import {
  ACTION,
  PRODUCT_ID,
  LINK_BASE,
  RESERVATION_MS,
  SHOP_URL,
  OTHER_RULE,
  OTHER_URL,
  PRODUCT_URL,
  SLUG,
  T0,
  TOKEN1,
  USER_COOKIE,
  World,
} from "./world.ts";

const start = initialState;

test("out of stock: no reservation and no alert", async () => {
  const w = new World();
  const ctx = w.context();
  let s = await w.run(ctx, start());
  s = await w.run(ctx, s);
  assert.equal(s.products[PRODUCT_URL].watch.kind, "watching");
  assert.equal(s.products[PRODUCT_URL].seen?.stock, 0);
  assert.deepEqual(w.sent, []);
  assert.deepEqual(w.cart(USER_COOKIE), {});
});

test("restock: reserves in your cart and sends one emergency alert with the alert link", async () => {
  const w = new World();
  const ctx = w.context();
  let s = await w.run(ctx, start());
  w.stock = 3;
  s = await w.run(ctx, s); // check at T0+1m
  s = await w.run(ctx, s);

  assert.deepEqual(w.cart(USER_COOKIE), {
    [PRODUCT_ID]: { quantity: 1, maxStock: 3, expiresAt: T0 + 60_000 + RESERVATION_MS },
  });
  assert.equal(w.sent.length, 1);
  const { title, priority, url, url_title, retry } = w.sent[0].body;
  assert.deepEqual(
    { title, priority, url, url_title, retry },
    {
      title: "Comet Dust Candle is back in stock!",
      priority: "2",
      url: `${LINK_BASE}/go/${TOKEN1}`,
      url_title: "Open product",
      retry: "30",
    },
  );
  assert.deepEqual(productStatuses(ctx.config, s)[0], {
    url: PRODUCT_URL,
    label: "shop.example · comet-dust-candle",
    adapter: "next-cart",
    reserves: true,
    name: "Comet Dust Candle",
    imageUrl: "https://shop.example/uploads/5000-comet.webp",
    price: "€50.00",
    available: true,
    stock: 3,
    checkedAt: T0 + 2 * 60_000,
    watch: "alerted",
    alertedAt: T0 + 60_000,
    hold: { cart: "yours", until: T0 + 16 * 60_000 },
  });
});

test("keeps renewing the hold until the Pushover alert is acknowledged, then leaves your cart alone", async () => {
  const w = new World();
  const ctx = w.context();
  w.stock = 3;
  let s = await w.run(ctx, start(), 10); // check at T0: held until T0+15m
  const writes = w.cartWrites.length;
  s = await w.run(ctx, s); // T0+10m: 5m left (> 1m interval + 3m buffer), nothing to do
  assert.equal(w.cartWrites.length, writes);
  s = await w.run(ctx, s); // T0+11m: 4m left (<= 1m interval + 3m buffer), renew
  assert.equal(w.cartWrites.length, writes + 1);
  assert.equal(w.cart(USER_COOKIE)[PRODUCT_ID].expiresAt, T0 + 26 * 60_000);

  w.acknowledged = true;
  s = await w.run(ctx, s, 60);
  assert.equal(s.products[PRODUCT_URL].watch.kind, "handedOff");
  assert.equal(w.cart(USER_COOKIE)[PRODUCT_ID].quantity, 1);
  s = await w.run(ctx, s);
  assert.equal(w.cartWrites.length, writes + 1, "no cart writes after hand-off");

  w.stock = 0;
  s = await w.run(ctx, s);
  assert.equal(s.products[PRODUCT_URL].watch.kind, "watching", "re-arms when sold out again");
  assert.equal(w.sent.length, 1);
});

test("stops holding after 3 hours without a reaction", async () => {
  const w = new World();
  const ctx = w.context();
  w.stock = 1;
  let s = await w.run(ctx, start(), HOLD_MAX_MS / 60_000);
  s = await w.run(ctx, s);
  assert.equal(s.products[PRODUCT_URL].watch.kind, "handedOff");
});

test("expired cookie: warns once, holds in stargazer's cart, and the link releases it", async () => {
  const w = new World();
  w.validCookies.delete(USER_COOKIE);
  const ctx = w.context();
  let s = await w.run(ctx, start());
  s = await w.run(ctx, s);
  assert.deepEqual(w.titles(), ["stargazer: your cart cookie expired"], "warned once, not on every check");

  w.stock = 2;
  s = await w.run(ctx, s, 10);
  const watch = s.products[PRODUCT_URL].watch;
  assert.equal(watch.kind === "alerted" && watch.hold?.cart.kind, "own");
  const ownCookie = watch.kind === "alerted" && watch.hold?.cart.kind === "own" ? watch.hold.cart.cookie : "";
  assert.equal(w.sent[1].body.url_title, "Release & open");
  assert.deepEqual(Object.keys(w.cart(ownCookie)), [PRODUCT_ID]);

  s = await w.run(ctx, s); // 5m left: nothing to do
  s = await w.run(ctx, s); // 4m left: renewal reuses stargazer's cart instead of opening another
  assert.deepEqual(w.cartWrites.at(-1), { cookie: ownCookie, productId: PRODUCT_ID, quantity: 1 });

  const token = s.products[PRODUCT_URL].watch.kind === "alerted" ? s.products[PRODUCT_URL].watch.token : "";
  const opened = await openAlert(ctx, s, token);
  assert.equal(opened.url, `${SHOP_URL}/${SLUG}#stargazer=00000000-0000-4000-8000-000000000002`);
  assert.equal(opened.state.products[PRODUCT_URL].watch.kind, "handedOff");
  assert.deepEqual(w.cart(ownCookie), {});

  const again = await openAlert(ctx, opened.state, token);
  assert.equal(again.url, SHOP_URL, "a used link just opens the shop");
});

test("no cookie configured: holds in stargazer's cart; acknowledging releases it", async () => {
  const w = new World();
  const ctx = w.context({ CART_COOKIE: "" });
  w.stock = 1;
  let s = await w.run(ctx, start());
  assert.deepEqual(w.cartWrites, [{ cookie: null, productId: PRODUCT_ID, quantity: 1 }]);
  assert.equal(w.sent[0].body.url_title, "Release & open");
  w.acknowledged = true;
  s = await w.run(ctx, s);
  assert.equal(s.products[PRODUCT_URL].watch.kind, "handedOff");
  assert.deepEqual(w.cart("own-1.sig"), {});
});

test("failed reservation: alerts anyway, retries, and confirms once it is reserved", async () => {
  const w = new World();
  const ctx = w.context();
  w.stock = 2;
  w.rejectReservations = true;
  let s = await w.run(ctx, start());
  assert.match(String(w.sent[0].body.message), /could not be reserved \(INSUFFICIENT_STOCK\)/);

  w.rejectReservations = false;
  s = await w.run(ctx, s);
  assert.deepEqual(w.titles(), ["Comet Dust Candle is back in stock!", "Reserved: Comet Dust Candle"]);
  assert.equal(w.sent[1].body.priority, "0");
  assert.equal(w.cart(USER_COOKIE)[PRODUCT_ID].quantity, 1);
});

test("sold out again before it could be reserved: back to watching", async () => {
  const w = new World();
  const ctx = w.context();
  w.stock = 1;
  w.rejectReservations = true;
  let s = await w.run(ctx, start());
  w.stock = 0;
  s = await w.run(ctx, s);
  assert.equal(s.products[PRODUCT_URL].watch.kind, "watching");
});

test("a restock alert that no channel delivered is retried on the next check", async () => {
  const w = new World();
  const ctx = w.context();
  w.stock = 1;
  w.failing.add("pushover");
  let s = await w.run(ctx, start());
  assert.equal(s.products[PRODUCT_URL].watch.kind === "alerted" && s.products[PRODUCT_URL].watch.delivered, false);
  assert.match(s.events[0].message, /Notification not delivered: every channel failed: pushover: user key is invalid/);
  w.failing.clear();
  s = await w.run(ctx, s);
  assert.deepEqual(w.titles(), ["Comet Dust Candle is back in stock!"]);
  assert.equal(w.cartWrites.filter((c) => c.quantity === 1).length, 1, "reserved once");
});

test("finds the add-to-cart action again after the shop redeploys", async () => {
  const w = new World();
  w.actionId = "40aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  w.stock = 1;
  const s = await w.run(w.context(), start());
  assert.deepEqual(s.memos, { "https://shop.example": { actionId: "40aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } });
  assert.equal(w.cart(USER_COOKIE)[PRODUCT_ID].quantity, 1);
});

test("alerts once when the shop has been failing for 15 minutes", async () => {
  const w = new World();
  const ctx = w.context();
  let s = await w.run(ctx, start());
  w.pageStatus = 503;
  for (let i = 0; i < 20; i++) s = await w.run(ctx, s);
  assert.deepEqual(w.titles(), ["stargazer can't check the shop"]);
  assert.equal(s.events.filter((e) => e.level === "error").length, 1, "the same error is logged once");
  w.pageStatus = 200;
  s = await w.run(ctx, s);
  assert.equal(s.lastError, null);
});

test("dashboard re-arm releases stargazer's hold and watches again", async () => {
  const w = new World();
  const ctx = w.context({ CART_COOKIE: "" });
  w.stock = 1;
  let s = await w.run(ctx, start());
  s = await rearm(ctx, s, PRODUCT_URL);
  assert.equal(s.products[PRODUCT_URL].watch.kind, "watching");
  assert.deepEqual(w.cart("own-1.sig"), {});
});

test("removed products are dropped", async () => {
  const w = new World();
  w.stock = 1;
  let s = await w.run(w.context(), start());
  assert.equal(s.products[PRODUCT_URL].watch.kind, "alerted");
  s = await w.run(w.context({ PRODUCTS: OTHER_URL, STOCK_RULES: OTHER_RULE }), s);
  assert.deepEqual(Object.keys(s.products), [OTHER_URL]);
});

test("Spanish notifications", async () => {
  const w = new World();
  w.stock = 1;
  await w.run(w.context({ LANGUAGE: "es" }), start());
  assert.deepEqual(
    { title: w.sent[0].body.title, url_title: w.sent[0].body.url_title },
    { title: "¡Comet Dust Candle disponible!", url_title: "Abrir producto" },
  );
});

test("shop re-sending the same cart cookie keeps the hold as user cart and does not report cookie expired", async () => {
  const w = new World();
  w.resendSameCookie = true;
  const ctx = w.context();
  w.stock = 2;
  const s = await w.run(ctx, start());
  assert.equal(s.cookieCheck?.valid, true);
  assert.deepEqual(w.titles(), ["Comet Dust Candle is back in stock!"], "no cookie-expired alert");
  assert.equal(s.products[PRODUCT_URL].watch.kind, "alerted");
  if (s.products[PRODUCT_URL].watch.kind !== "alerted") return;
  assert.equal(s.products[PRODUCT_URL].watch.hold?.cart.kind, "user");
  const opened = await openAlert(ctx, s, s.products[PRODUCT_URL].watch.token);
  assert.equal(opened.state.products[PRODUCT_URL].watch.kind, "handedOff");
  assert.equal(w.cart(USER_COOKIE)[PRODUCT_ID]?.quantity, 1, "user cart line stays intact");
});

test("pushover receipt errors do not prevent hold renewal or 3-hour expiry and log once per alert", async () => {
  const w = new World();
  const ctx = w.context();
  w.stock = 2;
  let s = await w.run(ctx, start(), 12); // T0: held until T0+15m
  w.receiptFailing = true;
  const writes = w.cartWrites.length;
  s = await w.run(ctx, s, 1); // T0+12m: receipt fails, hold still renews
  assert.equal(w.cartWrites.length, writes + 1, "hold renewed despite receipt failure");
  assert.equal(w.cart(USER_COOKIE)[PRODUCT_ID].expiresAt, T0 + 27 * 60_000);
  s = await w.run(ctx, s, HOLD_MAX_MS / 60_000); // T0+13m: receipt still fails, logged only once
  assert.equal(
    s.events.filter((e) => e.level === "error" && /pushover receipt/i.test(e.message)).length,
    1,
    "receipt error logged at most once per alert",
  );
  s = await w.run(ctx, s); // past 3 hours: handed off despite receipt failure
  assert.equal(s.products[PRODUCT_URL].watch.kind, "handedOff");
});

test("pushover expired receipt logs Alert expired unanswered", async () => {
  const w = new World();
  const ctx = w.context();
  w.stock = 1;
  let s = await w.run(ctx, start());
  w.receiptExpired = true;
  s = await w.run(ctx, s);
  assert.equal(s.products[PRODUCT_URL].watch.kind, "handedOff");
  assert.match(s.events[0].message, /Alert expired unanswered/);
});

test("undelivered alert still renews hold, enforces 3-hour limit, and retries delivery", async () => {
  const w = new World();
  const ctx = w.context();
  w.stock = 2;
  w.failing.add("pushover");
  let s = await w.run(ctx, start(), 12); // T0: held until T0+15m, delivery failed
  assert.equal(s.products[PRODUCT_URL].watch.kind === "alerted" && s.products[PRODUCT_URL].watch.delivered, false);
  const writes = w.cartWrites.length;
  s = await w.run(ctx, s, HOLD_MAX_MS / 60_000); // T0+12m: still undelivered, must renew hold
  assert.equal(w.cartWrites.length, writes + 1, "hold renewed even while undelivered");
  assert.equal(w.cart(USER_COOKIE)[PRODUCT_ID].expiresAt, T0 + 27 * 60_000);
  s = await w.run(ctx, s); // past 3h: hands off even though never delivered
  assert.equal(s.products[PRODUCT_URL].watch.kind, "handedOff");
});

test("no notification channels configured: observes stock but does not reserve or alert", async () => {
  const w = new World();
  const ctx = w.context({ PUSHOVER_TOKEN: "", PUSHOVER_USER: "" });
  w.stock = 3;
  const s = await w.run(ctx, start());
  assert.equal(s.products[PRODUCT_URL].seen?.stock, 3);
  assert.equal(s.products[PRODUCT_URL].watch.kind, "watching");
  assert.deepEqual(w.cart(USER_COOKIE), {});
});

test("renews hold before expiry at INTERVAL_SECONDS=300 across an hour", async () => {
  const w = new World();
  const ctx = w.context({ INTERVAL_SECONDS: "300" });
  w.stock = 2;
  let s = await w.run(ctx, start(), 5);
  for (let i = 0; i < 12; i++) {
    const expiresAt = w.cart(USER_COOKIE)[PRODUCT_ID]?.expiresAt ?? 0;
    assert.ok(expiresAt > w.now, `hold lapsed before check at +${(w.now - T0) / 60_000}m`);
    s = await w.run(ctx, s, 5);
  }
  assert.equal(s.products[PRODUCT_URL].watch.kind, "alerted");
});

test("cancels Pushover emergency receipt on alert link, dashboard re-arm, and 3-hour limit", async () => {
  const w1 = new World();
  const ctx1 = w1.context();
  w1.stock = 1;
  let s1 = await w1.run(ctx1, start());
  const tok1 = s1.products[PRODUCT_URL].watch.kind === "alerted" ? s1.products[PRODUCT_URL].watch.token : "";
  await openAlert(ctx1, s1, tok1);
  assert.deepEqual(w1.cancelledReceipts, ["r1"]);

  const w2 = new World();
  const ctx2 = w2.context();
  w2.stock = 1;
  const s2 = await w2.run(ctx2, start());
  await rearm(ctx2, s2, PRODUCT_URL);
  assert.deepEqual(w2.cancelledReceipts, ["r1"]);

  const w3 = new World();
  const ctx3 = w3.context();
  w3.stock = 1;
  let s3 = await w3.run(ctx3, start(), HOLD_MAX_MS / 60_000);
  s3 = await w3.run(ctx3, s3);
  assert.equal(s3.products[PRODUCT_URL].watch.kind, "handedOff");
  assert.deepEqual(w3.cancelledReceipts, ["r1"]);
});

test("removing a product releases stargazer's own-cart hold before dropping it", async () => {
  const w = new World();
  w.stock = 1;
  const s = await w.run(w.context({ CART_COOKIE: "" }), start());
  assert.deepEqual(Object.keys(w.cart("own-1.sig")), [PRODUCT_ID]);
  await w.run(w.context({ CART_COOKIE: "", PRODUCTS: OTHER_URL, STOCK_RULES: OTHER_RULE }), s);
  assert.deepEqual(w.cart("own-1.sig"), {});
});

test("a shop without an adapter is watched through a stock rule: alerted, never reserved", async () => {
  const w = new World();
  const ctx = w.context({ PRODUCTS: `${SLUG}, ${OTHER_URL}`, STOCK_RULES: OTHER_RULE });
  let s = await w.run(ctx, start());
  assert.deepEqual(s.products[OTHER_URL].seen, {
    adapter: "text",
    name: "Moon Lamp | Other",
    price: null,
    imageUrl: "https://other.example/img/moon.jpg",
    available: false,
    stock: null,
    cartItem: null,
    checkedAt: T0,
  });
  w.otherAvailable = true;
  s = await w.run(ctx, s);
  assert.deepEqual(
    w.sent.map((m) => [m.body.title, m.body.message, m.body.url_title]),
    [
      [
        "Moon Lamp | Other is back in stock!",
        "In stock. Open the product and buy it before it sells out again.",
        "Open product",
      ],
    ],
  );
  const watch = s.products[OTHER_URL].watch;
  assert.equal(watch.kind === "alerted" && watch.hold, null);
  const writes = w.cartWrites.length;
  s = await w.run(ctx, s);
  assert.equal(w.cartWrites.length, writes, "no cart writes for a shop that cannot reserve");

  const opened = await openAlert(ctx, s, watch.kind === "alerted" ? watch.token : "");
  assert.equal(opened.url, OTHER_URL, "no userscript claim for a shop without a cart");

  w.otherAvailable = false;
  s = await w.run(ctx, opened.state);
  assert.equal(s.products[OTHER_URL].watch.kind, "watching", "re-arms when sold out again");
});

test("the cart cookie only ever goes to the shop that takes reservations", async () => {
  const w = new World();
  const ctx = w.context({ PRODUCTS: `${OTHER_URL}, ${SLUG}`, STOCK_RULES: OTHER_RULE });
  w.stock = 1;
  w.otherAvailable = true;
  await w.run(ctx, start());
  assert.ok(w.requests.filter((r) => r.host === "other.example").every((r) => r.cookie === null));
  assert.deepEqual(w.cart(USER_COOKIE), {
    [PRODUCT_ID]: { quantity: 1, maxStock: 1, expiresAt: T0 + RESERVATION_MS },
  });
});

test("state saved before shop adapters keeps its alerts and holds", async () => {
  const w = new World();
  const ctx = w.context();
  const v1 = {
    shop: "https://shop.example",
    shopListingUrl: SHOP_URL,
    actionId: ACTION,
    products: {
      [SLUG]: {
        watch: {
          kind: "alerted",
          at: T0,
          token: TOKEN1,
          delivered: true,
          receipt: "r9",
          hold: { productId: PRODUCT_ID, quantity: 1, cart: { kind: "user" }, until: T0 + 60 * 60_000 },
        },
        seen: { id: PRODUCT_ID, name: "Comet Dust Candle", stock: 2 },
      },
    },
    events: [{ at: T0, level: "info", slug: SLUG, message: "Stock 0 → 2" }],
    pause: null,
  };
  const s = upgrade(v1);
  assert.deepEqual(s.products[PRODUCT_URL].watch, {
    kind: "alerted",
    at: T0,
    token: TOKEN1,
    delivered: true,
    receipt: "r9",
    hold: { adapter: "next-cart", itemId: PRODUCT_ID, quantity: 1, cart: { kind: "user" }, until: T0 + 60 * 60_000 },
  });
  assert.deepEqual(s.memos, { "https://shop.example": { actionId: ACTION } });
  assert.deepEqual(s.events, [{ at: T0, level: "info", product: SLUG, message: "Stock 0 → 2" }]);
  w.stock = 2;
  const next = await w.run(ctx, s);
  assert.equal(next.products[PRODUCT_URL].watch.kind, "alerted", "the running alert carries on");
  assert.deepEqual(w.sent, [], "and is not sent again");
});

test("incremental persist saves alerted state with delivered:false before sending restock notification", async () => {
  const w = new World();
  const snapshots: { phase: string; delivered: boolean }[] = [];
  let sentCountAtPersist: number[] = [];
  const ctx = {
    ...w.context(),
    persist: async (state: State) => {
      const watch = state.products[PRODUCT_URL]?.watch;
      if (watch?.kind === "alerted") {
        snapshots.push({ phase: watch.delivered ? "after" : "before", delivered: watch.delivered });
        sentCountAtPersist.push(w.sent.length);
      }
    },
  };
  w.stock = 1;
  await w.run(ctx, start());
  assert.deepEqual(snapshots, [
    { phase: "before", delivered: false },
    { phase: "after", delivered: true },
  ]);
  assert.deepEqual(sentCountAtPersist, [0, 1]);
});

test("a quiet check is saved once, by the caller, not after every product", async () => {
  const w = new World();
  let persists = 0;
  const ctx = {
    ...w.context({ PRODUCTS: `${PRODUCT_URL}\n${OTHER_URL}`, STOCK_RULES: OTHER_RULE }),
    persist: async () => void persists++,
  };
  let state = await w.run(ctx, start());
  state = await w.run(ctx, state);
  assert.equal(persists, 0);
  assert.equal(state.products[PRODUCT_URL].seen?.stock, 0);
  assert.equal(state.products[OTHER_URL].seen?.available, false);
});

test("serializer runs operations in order and never poisons the chain on rejection", async () => {
  const serialize = createSerializer();
  const order: string[] = [];
  const p1 = serialize(async () => {
    order.push("1:start");
    await new Promise((r) => setTimeout(r, 15));
    order.push("1:end");
    return "first";
  });
  const p2 = serialize(async () => {
    order.push("2:fail");
    throw new Error("boom");
  });
  const p3 = serialize(async () => {
    order.push("3:ok");
    return "third";
  });
  assert.equal(await p1, "first");
  await assert.rejects(p2, /boom/);
  assert.equal(await p3, "third");
  assert.deepEqual(order, ["1:start", "1:end", "2:fail", "3:ok"]);
});

test("login rate limiter is atomic per client and prunes expired failures", async () => {
  const serialize = createSerializer();
  const compare = async (a: string, b: string) => a === b;
  let failuresByClient: Record<string, number[]> = {};
  const now = T0;

  // 15 parallel wrong attempts from attacker IP: at most LOGIN_MAX_FAILURES return "wrong", rest "locked"
  const parallel = await Promise.all(
    Array.from({ length: 15 }, () =>
      serialize(async () => {
        const res = await attemptLogin({
          given: "bad",
          password: "secret",
          client: "1.2.3.4",
          now,
          failuresByClient,
          compare,
        });
        failuresByClient = res.failuresByClient;
        return res.result;
      }),
    ),
  );
  assert.equal(parallel.filter((r) => r === "wrong").length, LOGIN_MAX_FAILURES);
  assert.equal(parallel.filter((r) => r === "locked").length, 5);

  // Different client (owner) is NOT locked out
  const owner = await attemptLogin({
    given: "secret",
    password: "secret",
    client: "5.6.7.8",
    now,
    failuresByClient,
    compare,
  });
  assert.equal(owner.result, "ok");

  // After LOGIN_WINDOW_MS passes, attacker's old failures are pruned
  const afterWindow = await attemptLogin({
    given: "secret",
    password: "secret",
    client: "1.2.3.4",
    now: now + LOGIN_WINDOW_MS + 1,
    failuresByClient: owner.failuresByClient,
    compare,
  });
  assert.equal(afterWindow.result, "ok");
  assert.deepEqual(afterWindow.failuresByClient, {});
});

const CHECKOUT = {
  CHECKOUT_EMAIL: "ada@example.com",
  CHECKOUT_FULL_NAME: "Ada Lovelace",
  CHECKOUT_ADDRESS_LINE1: "12 Orion Street",
  CHECKOUT_CITY: "Madrid",
  CHECKOUT_POSTAL_CODE: "28001",
  CHECKOUT_COUNTRY: "es",
};

async function openedAlert(w: World, settings: Record<string, string> = {}) {
  const ctx = w.context(settings);
  w.stock = 2;
  const s = await w.run(ctx, start());
  const watch = s.products[PRODUCT_URL].watch;
  const opened = await openAlert(ctx, s, watch.kind === "alerted" ? watch.token : "");
  const claim = opened.url.split("#stargazer=")[1];
  return { ctx, state: opened.state, claim };
}

test("alert link hands the userscript the product, the checkout page and your details", async () => {
  const w = new World();
  const { ctx, state, claim } = await openedAlert(w, CHECKOUT);
  const { value } = await handoff(ctx, state, claim);
  assert.deepEqual(value, {
    product: {
      productId: PRODUCT_ID,
      slug: SLUG,
      name: "Comet Dust Candle",
      priceCents: 5000,
      currency: "EUR",
      imagePath: "5000-comet.webp",
    },
    quantity: 1,
    productUrl: `${SHOP_URL}/${SLUG}`,
    checkoutUrl: "https://shop.example/es/checkout",
    actionId: ACTION,
    heldInYourCart: true,
    details: {
      email: "ada@example.com",
      fullName: "Ada Lovelace",
      line1: "12 Orion Street",
      line2: "",
      city: "Madrid",
      postalCode: "28001",
      country: "ES",
      phone: "",
      taxId: "",
    },
  });
});

test("no checkout details: the userscript only fills the cart", async () => {
  const w = new World();
  const { ctx, state, claim } = await openedAlert(w);
  assert.equal((await handoff(ctx, state, claim)).value.details, null);
});

test("another browser can take the reservation out of your cart", async () => {
  const w = new World();
  const { ctx, state, claim } = await openedAlert(w);
  assert.equal(w.cart(USER_COOKIE)[PRODUCT_ID].quantity, 1);
  const s = await releaseForClaim(ctx, state, claim);
  assert.deepEqual(w.cart(USER_COOKIE), {});
  assert.equal((await handoff(ctx, s, claim)).value.heldInYourCart, false);
});

test("a placed order sends the payment link once; the claim is then spent", async () => {
  const w = new World();
  const { ctx, state, claim } = await openedAlert(w, { LANGUAGE: "es" });
  const s = await orderPlaced(ctx, state, claim, "https://pay.shop.example/i/AbC123");
  const last = w.sent.at(-1)?.body;
  assert.deepEqual(
    { title: last?.title, priority: last?.priority, url: last?.url, url_title: last?.url_title },
    {
      title: "Pedido hecho: paga Comet Dust Candle",
      priority: "1",
      url: "https://pay.shop.example/i/AbC123",
      url_title: "Pagar",
    },
  );
  await assert.rejects(orderPlaced(ctx, s, claim, "https://pay.shop.example/i/AbC123"), ClaimError);
});

test("claims are refused after an hour, and payment links must be https", async () => {
  const w = new World();
  const { ctx, state, claim } = await openedAlert(w);
  await assert.rejects(orderPlaced(ctx, state, claim, "javascript:alert(1)"), ClaimError);
  w.now += CLAIM_TTL_MS;
  await assert.rejects(handoff(ctx, state, claim), ClaimError);
});

test("the userscript is bound to this Worker and the shop, and never submits the form", () => {
  const js = userscript({ worker: "https://stargazer.example.workers.dev", shops: ["https://shop.example"] });
  assert.match(js, /^\/\/ @match {8}https:\/\/shop\.example\/\*$/m);
  assert.match(js, /^\/\/ @connect {6}stargazer\.example\.workers\.dev$/m);
  assert.match(js, /^const WORKER = "https:\/\/stargazer\.example\.workers\.dev";$/m);
  assert.doesNotMatch(js, /\.submit\(|requestSubmit|turnstile/i);
  new Function("GM_xmlhttpRequest", js); // parses
});

const HOUR = 60 * 60_000;

test("paused for 2 hours: no checks, no alerts; the restock is reported when it ends", async () => {
  const w = new World();
  const ctx = w.context();
  let s = await setPause(ctx, start(), { from: null, until: T0 + 2 * HOUR });
  w.stock = 3;
  const fetchesBefore = w.cartWrites.length;
  s = await w.run(ctx, s, 119); // T0 → T0+1h59m
  s = await w.run(ctx, s); // T0+1h59m: still paused
  assert.equal(s.products[PRODUCT_URL].seen, null, "the shop was not even looked at");
  assert.deepEqual(w.sent, []);
  assert.equal(w.cartWrites.length, fetchesBefore);

  s = await w.run(ctx, s); // T0+2h: pause over
  assert.equal(s.pause, null);
  assert.deepEqual(w.titles(), ["Comet Dust Candle is back in stock!"]);
  assert.deepEqual(
    s.events.filter((e) => /^Observation/.test(e.message)).map((e) => e.message),
    ["Observation resumed", "Observation paused"],
  );
});

test("a scheduled pause starts on its date and stops the running alert", async () => {
  const w = new World();
  const ctx = w.context({ CART_COOKIE: "" });
  w.stock = 1;
  let s = await setPause(ctx, start(), { from: T0 + 10 * 60_000, until: T0 + 24 * HOUR });
  s = await w.run(ctx, s, 10); // T0: not paused yet, alert raised and held in stargazer's cart
  assert.equal(s.products[PRODUCT_URL].watch.kind, "alerted");
  assert.deepEqual(Object.keys(w.cart("own-1.sig")), [PRODUCT_ID]);

  s = await w.run(ctx, s); // T0+10m: the pause begins
  assert.equal(s.products[PRODUCT_URL].watch.kind, "watching");
  assert.deepEqual(w.cancelledReceipts, ["r1"], "the emergency alert stops ringing");
  assert.deepEqual(w.cart("own-1.sig"), {}, "stargazer's hold is released");
});

test("resuming early, and invalid pause windows", async () => {
  const w = new World();
  const ctx = w.context();
  let s = await setPause(ctx, start(), { from: null, until: T0 + HOUR });
  s = await setPause(ctx, s, null);
  assert.equal(s.pause, null);
  w.stock = 1;
  s = await w.run(ctx, s);
  assert.equal(w.sent.length, 1, "watching again right away");

  await assert.rejects(setPause(ctx, s, { from: null, until: T0 - 1 }), PauseError);
  await assert.rejects(setPause(ctx, s, { from: T0 + 2 * HOUR, until: T0 + HOUR }), PauseError);
  await assert.rejects(setPause(ctx, s, { from: null, until: T0 + 400 * 24 * HOUR }), PauseError);
});

test("after an upgrade, opening the alert before any check still frees stargazer's hold and starts checkout", async () => {
  const w = new World();
  const ctx = w.context({ CART_COOKIE: "" });
  w.validCookies.add("own-9.sig");
  w.carts.set("own-9.sig", new Map([[PRODUCT_ID, { quantity: 1, expiresAt: T0 + RESERVATION_MS }]]));
  const v1 = {
    shop: "https://shop.example",
    shopListingUrl: SHOP_URL,
    actionId: ACTION,
    products: {
      [SLUG]: {
        watch: {
          kind: "alerted",
          at: T0,
          token: TOKEN1,
          delivered: true,
          receipt: null,
          hold: {
            productId: PRODUCT_ID,
            quantity: 1,
            cart: { kind: "own", cookie: "own-9.sig" },
            until: T0 + RESERVATION_MS,
          },
        },
        seen: {
          id: PRODUCT_ID,
          name: "Comet Dust Candle",
          priceCents: 5000,
          currency: "EUR",
          price: "€50.00",
          imagePath: "5000-comet.webp",
          imageUrl: null,
          stock: 2,
          maxPerOrder: null,
          checkedAt: T0,
        },
      },
    },
    claims: { "11111111-1111-4111-8111-111111111111": { slug: SLUG, heldInYourCart: false, expiresAt: T0 + 60_000 } },
    events: [],
  };
  const opened = await openAlert(ctx, upgrade(v1), TOKEN1);
  assert.deepEqual(w.cart("own-9.sig"), {}, "the hold in stargazer's cart is released");
  assert.match(opened.url, /#stargazer=/);
  const { value } = await handoff(ctx, opened.state, "11111111-1111-4111-8111-111111111111");
  assert.equal(value.product.productId, PRODUCT_ID, "a checkout opened before the upgrade carries on");
});

test("one spelling per product: host case, default port, trailing slash and fragment", () => {
  const w = new World();
  const a = w.context({ PRODUCTS: "https://Shop.Example:443/es/shop/comet-dust-candle/#top" }).config.products;
  const b = w.context({ SHOP_URL: "https://shop.example/es/shop/", PRODUCTS: SLUG }).config.products;
  assert.deepEqual(a, [PRODUCT_URL]);
  assert.deepEqual(b, [PRODUCT_URL]);
});

test("commas inside a product URL stay in it", () => {
  const w = new World();
  const products = w.context({ PRODUCTS: `https://other.example/p?size=m,l, ${SLUG},https://other.example/q` }).config
    .products;
  assert.deepEqual(products, ["https://other.example/p?size=m,l", PRODUCT_URL, "https://other.example/q"]);
});
