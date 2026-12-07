import assert from "node:assert/strict";
import { test } from "node:test";
import { applyPatch, resolve } from "../src/config.ts";
import { parseCatalog, parseProduct, shopFrom } from "../src/shop.ts";
import { SHOP_HTML } from "./world.ts";

test("dashboard values override env vars; null falls back to the env var", () => {
  const env = { SHOP_URL: "https://shop.example/es/shop", PRODUCTS: "a", NTFY_URL: "https://ntfy.example/t" };
  const r = resolve(env, { PRODUCTS: "b, c", INTERVAL_SECONDS: "15" }, false);
  assert.deepEqual(r.config, {
    shop: { origin: "https://shop.example", listingUrl: "https://shop.example/es/shop" },
    products: ["b", "c"],
    intervalSeconds: 15,
    quantity: 1,
    cookie: null,
    language: "en",
    checkout: null,
  });
  assert.deepEqual(
    r.fields.filter((f) => ["SHOP_URL", "PRODUCTS", "QUANTITY"].includes(f.key)).map((f) => [f.key, f.source, f.value]),
    [
      ["SHOP_URL", "env", "https://shop.example/es/shop"],
      ["PRODUCTS", "ui", "b, c"],
      ["QUANTITY", "unset", null],
    ],
  );
  assert.deepEqual(r.channels, ["ntfy"]);
  assert.deepEqual(r.problems, []);

  const back = resolve(env, applyPatch({ PRODUCTS: "b, c" }, { PRODUCTS: null }), false);
  assert.deepEqual(back.config?.products, ["a"]);
});

test("secrets never reach the browser", () => {
  const r = resolve(
    { PUSHOVER_TOKEN: "secret-token", PUSHOVER_USER: "u" },
    { CART_COOKIE: "__Host-cart_id=abc.sig; Path=/" },
    false,
  );
  assert.equal(JSON.stringify(r.fields).includes("secret-token"), false);
  assert.equal(JSON.stringify(r.fields).includes("abc.sig"), false);
  assert.deepEqual(
    r.fields.filter((f) => f.secret && f.source !== "unset").map((f) => [f.key, f.source, f.value]),
    [
      ["CART_COOKIE", "ui", null],
      ["PUSHOVER_TOKEN", "env", null],
      ["PUSHOVER_USER", "env", null],
    ],
  );
});

test("problems explain what is missing or wrong", () => {
  const r = resolve(
    { SHOP_URL: "http://shop.example", INTERVAL_SECONDS: "7", EMAIL_TO: "a@b.co", EMAIL_FROM: "s@b.co" },
    {},
    false,
  );
  assert.deepEqual(r.problems, [
    "Shop URL (SHOP_URL) must be an https URL.",
    "Check every (INTERVAL_SECONDS) must be one of 15, 30, 60, 120, 300.",
    "Email needs the EMAIL send_email binding in wrangler.jsonc.",
    "Set the shop URL.",
    "Pick at least one product to watch.",
    "Configure at least one notification channel.",
  ]);
  assert.equal(r.config, null);
});

test("invalid dashboard edits are rejected with a readable message", () => {
  assert.throws(() => applyPatch({}, { PRODUCTS: "ok-slug, bad slug!" }), /Products: not a product slug: slug!/);
  assert.throws(() => applyPatch({}, { NOPE: "x" }), /unknown setting NOPE/);
  assert.deepEqual(applyPatch({ QUANTITY: "2" }, { QUANTITY: " 3 ", LANGUAGE: "es" }), {
    QUANTITY: "3",
    LANGUAGE: "es",
  });
});

test("reads the catalog from the storefront payload", () => {
  const shop = shopFrom("https://shop.example/es/shop/?utm=x");
  assert.equal(shop.listingUrl, "https://shop.example/es/shop");
  const catalog = parseCatalog(shop, SHOP_HTML);
  assert.deepEqual(
    catalog.map((c) => [c.slug, c.price, c.stock]),
    [
      ["comet-dust-candle", "50,00\u00a0€", 0],
      ["blue-nebula-tea", "40,00\u00a0€", 0],
      ["orbit-star-map", "100,00\u00a0€", 0],
    ],
  );
  assert.throws(() => parseProduct(shop, SHOP_HTML, "missing-product"), /no product data for "missing-product"/);
});
