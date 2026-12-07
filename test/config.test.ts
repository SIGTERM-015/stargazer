import assert from "node:assert/strict";
import { test } from "node:test";
import { applyPatch, resolve } from "../src/config.ts";
import { readCatalog, readPage } from "../src/shops/index.ts";
import { SHOP_HTML } from "./world.ts";

test("dashboard values override env vars; null falls back to the env var", () => {
  const env = { SHOP_URL: "https://shop.example/es/shop", PRODUCTS: "a", NTFY_URL: "https://ntfy.example/t" };
  const r = resolve(env, { PRODUCTS: "b, c", INTERVAL_SECONDS: "15" }, false);
  assert.deepEqual(r.config, {
    products: ["https://shop.example/es/shop/b", "https://shop.example/es/shop/c"],
    listingUrl: "https://shop.example/es/shop",
    rules: [],
    intervalSeconds: 15,
    quantity: 1,
    cookie: null,
    language: "en",
    checkout: null,
  });
  assert.deepEqual(
    r.fields.filter((f) => ["SHOP_URL", "PRODUCTS", "QUANTITY"].includes(f.key)).map((f) => [f.key, f.source, f.value]),
    [
      ["PRODUCTS", "ui", "b, c"],
      ["SHOP_URL", "env", "https://shop.example/es/shop"],
      ["QUANTITY", "unset", null],
    ],
  );
  assert.deepEqual(r.channels, ["ntfy"]);
  assert.deepEqual(r.problems, []);

  const back = resolve(env, applyPatch({ PRODUCTS: "b, c" }, { PRODUCTS: null }), false);
  assert.deepEqual(back.config?.products, ["https://shop.example/es/shop/a"]);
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
    "Pick at least one product to watch.",
    "Configure at least one notification channel.",
  ]);
  assert.equal(r.config, null);
});

test("invalid dashboard edits are rejected with a readable message", () => {
  assert.throws(() => applyPatch({}, { PRODUCTS: "ok-slug, bad slug!" }), /Products: not a product URL or slug: slug!/);
  assert.throws(() => applyPatch({}, { NOPE: "x" }), /unknown setting NOPE/);
  assert.deepEqual(applyPatch({ QUANTITY: "2" }, { QUANTITY: " 3 ", LANGUAGE: "es" }), {
    QUANTITY: "3",
    LANGUAGE: "es",
  });
});

test("products are URLs from any shop; slugs need the shop URL", () => {
  const r = resolve(
    {
      PRODUCTS: "https://a.example/x/one#frag, two\nhttps://b.example/p/three",
      STOCK_RULES: 'b.example: in stock when "Add to bag"',
      NTFY_URL: "https://ntfy.example/t",
    },
    {},
    false,
  );
  assert.deepEqual(r.problems, [
    'Products (PRODUCTS) "two" is a slug; write the full product URL or set the shop URL.',
  ]);
  assert.deepEqual(r.config?.products, ["https://a.example/x/one", "https://b.example/p/three"]);
  assert.deepEqual(r.config?.rules, [{ host: "b.example", when: "in stock", text: "Add to bag" }]);
  assert.throws(() => applyPatch({}, { STOCK_RULES: "b.example: maybe" }), /Stock rules: cannot read rule/);
});

test("reads the catalog from the storefront payload", () => {
  const catalog = readCatalog({ url: new URL("https://shop.example/es/shop/?utm=x"), html: SHOP_HTML });
  assert.deepEqual(
    catalog?.map((c) => [c.url, c.price, c.stock]),
    [
      ["https://shop.example/es/shop/comet-dust-candle", "50,00\u00a0€", 0],
      ["https://shop.example/es/shop/blue-nebula-tea", "40,00\u00a0€", 0],
      ["https://shop.example/es/shop/orbit-star-map", "100,00\u00a0€", 0],
    ],
  );
  assert.throws(
    () => readPage({ url: new URL("https://shop.example/es/shop/missing-product"), html: SHOP_HTML }, []),
    /no adapter recognises shop\.example/,
  );
});

test("a product page with several product records is read by its own slug", () => {
  const record = (slug: string, stock: number) =>
    `{\\"productId\\":\\"7801c0a9-69ae-4084-8838-59dd33f60fa${stock}\\",\\"slug\\":\\"${slug}\\",\\"name\\":\\"${slug}\\",\\"priceCents\\":5000,\\"currency\\":\\"EUR\\",\\"stock\\":${stock},\\"maxPerOrder\\":2}`;
  const html = `<script>self.__next_f.push([1,"${record("related-thing", 7)}${"x".repeat(5000)}${record("comet-dust-candle", 3)}"])</script>`;
  const { adapter, listing } = readPage({ url: new URL("https://shop.example/es/shop/comet-dust-candle"), html }, []);
  assert.equal(adapter.id, "next-cart");
  assert.deepEqual(
    [listing.name, listing.stock, listing.cartItem?.maxPerOrder, listing.imageUrl],
    ["comet-dust-candle", 3, 2, null],
  );
});
