// The contract between stargazer and a shop platform. Every watched product is a URL; the first
// adapter that recognises its page reads it. Adapters that can also reserve stock expose a cart.

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface Page {
  url: URL;
  html: string;
}

/** What one look at a product page tells. */
export interface Listing {
  name: string | null;
  price: string | null;
  imageUrl: string | null;
  available: boolean;
  // Units in stock when the shop says; null when it only says "available" or "sold out".
  stock: number | null;
  // Present when the adapter can reserve this product (see CartAdapter).
  cartItem: CartItem | null;
}

/** What a cart needs to reserve a product, and what a browser cart shows for it. */
export interface CartItem {
  id: string;
  slug: string;
  name: string;
  priceCents: number;
  currency: string;
  imagePath: string | null;
  maxPerOrder: number | null;
}

export interface CatalogEntry {
  url: string;
  name: string;
  price: string;
  stock: number | null;
  imageUrl: string | null;
}

/** A stock rule from the STOCK_RULES setting, used by the text adapter. */
export interface StockRule {
  host: string;
  when: "sold out" | "in stock";
  text: string;
}

export interface Adapter {
  id: string;
  label: string;
  /** Reads the product, or returns null when this adapter does not recognise the page. */
  read(page: Page, rules: readonly StockRule[]): Listing | null;
  /** Lists the products on a listing page, for the dashboard's picker. */
  catalog?(page: Page): CatalogEntry[] | null;
  cart?: CartAdapter;
}

// Per-shop facts an adapter learns and wants kept between looks (e.g. an action id).
export type Memo = Record<string, string>;

export type CartResult =
  | { ok: true; line: { quantity: number; maxStock?: number; expiresAt: number | null } | null }
  | { ok: false; error: string };

export interface CartWrite {
  result: CartResult;
  // Set when the shop did not accept the cookie sent (or none was sent) and opened a new cart,
  // to which the write was applied.
  issuedCookie: string | null;
}

/** Reservations in the shop's own cart, bound to a cart cookie. */
export interface CartAdapter {
  write(
    fetch: Fetch,
    memo: Memo,
    req: { productUrl: string; cookie: string | null; itemId: string; quantity: number },
  ): Promise<CartWrite>;
  /** Whether the shop still accepts this cart cookie; must not change the cart. */
  accepts(fetch: Fetch, memo: Memo, productUrl: string, cookie: string): Promise<boolean>;
  /** What the checkout userscript needs to add the item from the browser. */
  browserCart(fetch: Fetch, memo: Memo, productUrl: string): Promise<{ checkoutUrl: string; actionId: string }>;
}
