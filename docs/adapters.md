# Shops and adapters

stargazer watches **product pages**. Every product you add is a URL, from any shop, and each one is
read by the first **adapter** that recognises its page. Adapters are small TypeScript modules in
[`src/shops/`](../src/shops); adding a shop platform means adding one file.

| Adapter | Shops | Reads | Reserves in a cart | Checkout userscript |
|---|---|---|---|---|
| [`next-cart`](../src/shops/next-cart.ts) | Next.js App Router storefronts that reserve stock with a `writeCartLine` server action and a `__Host-cart_id` cookie | name, price, image, exact stock | yes | yes |
| [`text`](../src/shops/text.ts) | any shop, through a stock rule you write | name and image from the page's metadata, available or not | no | no |

## Watching a shop without an adapter

For any other shop, add a **stock rule** in the dashboard (**Shop → Stock rules**) or in the
`STOCK_RULES` variable. One line per shop:

```text
shop.example: sold out when "Out of stock"
bikes.example: in stock when "Add to basket"
```

- `sold out when "…"`: the product counts as available while that text is **missing** from the page.
- `in stock when "…"`: the product counts as available while that text is **present**.

The text is matched case-insensitively against the page's visible text (scripts and styles are left
out), and a rule for `shop.example` also covers `www.shop.example`. Pick a phrase that only appears
in one of the two states; the button label usually works best.

These shops get the same alerts as any other (emergency priority, the alert link, pausing), but
stargazer cannot hold the item for you: open the link and buy it.

> [!NOTE]
> Shops that render their pages in the browser with JavaScript send the Worker an almost empty
> page. If a rule never matches, open the product with `view-source:` in your browser: if the
> phrase is not there, the shop needs a proper adapter.

## Writing an adapter

An adapter implements the `Adapter` interface from [`src/shops/types.ts`](../src/shops/types.ts):

```ts
export interface Adapter {
  id: string;     // stable; stored with each product
  label: string;  // shown in the dashboard and GET /api/adapters
  read(page: Page, rules: readonly StockRule[]): Listing | null;
  catalog?(page: Page): CatalogEntry[] | null;
  cart?: CartAdapter;
}
```

### 1. Read a product page

`read` gets the fetched page (`{ url, html }`) and returns a `Listing`, or `null` when the page is
not one of yours. **Return `null` rather than throwing**: the next adapter gets a go.

```ts
import type { Adapter } from "./types.ts";

export const myShop: Adapter = {
  id: "my-shop",
  label: "My Shop platform",
  read(page) {
    const data = page.html.match(/window\.__PRODUCT__ = (\{.*?\});/)?.[1];
    if (!data) return null;
    const p = JSON.parse(data);
    return {
      name: p.title,
      price: p.price_formatted,
      imageUrl: p.image ? new URL(p.image, page.url).href : null,
      available: p.inventory > 0,
      stock: p.inventory,   // null if the shop only says available / sold out
      cartItem: null,       // fill in only if you implement `cart`
    };
  },
};
```

Prefer structured data in the page (a JSON payload, `application/ld+json`, a public JSON endpoint)
over scraping markup: it survives redesigns.

### 2. Register it

List it in [`src/shops/index.ts`](../src/shops/index.ts), **before** `text` (the catch-all):

```ts
export const ADAPTERS: readonly Adapter[] = [nextCart, myShop, text];
```

### 3. Optional: a catalog

`catalog(page)` lists the products on a listing page, which powers **Pick from shop** in the
dashboard when `SHOP_URL` points at that page. Return `null` when the page is not a listing you
understand.

### 4. Optional: reservations

Only for shops whose cart **reserves stock** for a while; a cart that does not hold anything gains
nothing from this. Implement `CartAdapter` and return a `cartItem` from `read`:

```ts
export interface CartAdapter {
  write(fetch, memo, req: { productUrl, cookie, itemId, quantity }): Promise<CartWrite>;
  accepts(fetch, memo, productUrl, cookie): Promise<boolean>;
  browserCart(fetch, memo, productUrl): Promise<{ checkoutUrl: string; actionId: string }>;
}
```

- `write` sets the item's quantity in the cart of `cookie` (`quantity: 0` removes it). When the shop
  rejects the cookie and opens a new cart, return the new cookie as `issuedCookie`; stargazer then
  holds the item in that cart of its own and releases it when you open the alert.
- `accepts` tells whether the shop still takes the user's cookie, without changing the cart.
- `memo` is a per-shop scratchpad kept between looks (the `next-cart` adapter keeps its action id
  there and finds it again when the shop redeploys).
- `browserCart` feeds the [checkout userscript](checkout.md). Today the userscript speaks the
  `next-cart` protocol; other cart adapters work without it (the alert link opens the product).

The user's cart cookie is only ever sent to the shop of the first watched product that takes
reservations.

### 5. Test it

Save a real product page as a fixture in `test/fixtures/`, serve it from the in-memory shop in
[`test/world.ts`](../test/world.ts), and assert what a user would see: the alert, its text, the
dashboard status. `npm run check` runs everything.

Then open a pull request. Mention which shops run on the platform and include a fixture with
personal data removed.
