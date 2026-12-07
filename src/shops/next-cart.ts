// Next.js App Router storefronts that embed product data (id, slug, stock) in the page payload
// and reserve stock through a `writeCartLine` server action bound to the `__Host-cart_id` cookie.
// Product pages live at <listing>/<slug>; checkout at <listing>/../checkout.

import { lastSegment } from "./url.ts";
import type { Adapter, CartAdapter, CartResult, CartWrite, CatalogEntry, Fetch, Listing, Memo, Page } from "./types.ts";

// A product id that cannot exist: writing quantity 0 for it touches nothing, but still tells us
// whether the action id and the cart cookie are accepted.
export const NIL_PRODUCT_ID = "00000000-0000-4000-8000-000000000000";

const HEADERS = {
  "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml",
};

export class UnknownActionError extends Error {}

// The RSC payload is embedded as escaped JSON strings inside <script> tags.
const unescape = (html: string) => html.replaceAll('\\"', '"');
const imageUrl = (origin: string, path: string | undefined) => (path ? `${origin}/uploads/${path}` : null);

function formatPrice(cents: number, currency: string): string {
  return new Intl.NumberFormat("en", { style: "currency", currency }).format(cents / 100);
}

const PRODUCT =
  /\{"productId":"([0-9a-f-]{36})","slug":"([^"]+)","name":"((?:[^"\\]|\\.)*)","priceCents":(\d+),"currency":"([A-Z]{3})","stock":(\d+),"maxPerOrder":(null|\d+)(?:,"imagePath":"([^"]+)")?/;

// The product record sits in a ~300-byte stretch of a ~70 KB page. Jumping to each `productId`
// and parsing only that stretch keeps a look well under a millisecond of CPU, and pages from other
// platforms (no `productId` at all) are turned down after a single scan.
const RECORD_BYTES = 1024;

function read(page: Page): Listing | null {
  const slug = lastSegment(page.url);
  const { html } = page;
  for (let at = html.indexOf("productId"); at !== -1; at = html.indexOf("productId", at + 1)) {
    const m = PRODUCT.exec(unescape(html.slice(Math.max(0, at - 3), at + RECORD_BYTES)));
    if (!m || m[2] !== slug) continue;
    const stock = Number(m[6]);
    return {
      name: m[3],
      price: formatPrice(Number(m[4]), m[5]),
      imageUrl: imageUrl(page.url.origin, m[8]),
      available: stock > 0,
      stock,
      cartItem: {
        id: m[1],
        slug,
        name: m[3],
        priceCents: Number(m[4]),
        currency: m[5],
        imagePath: m[8] ?? null,
        maxPerOrder: m[7] === "null" ? null : Number(m[7]),
      },
    };
  }
  return null;
}

const CATALOG =
  /"slug":"([^"]+)","name":"((?:[^"\\]|\\.)*)","formattedPrice":"([^"]*)","stock":(\d+)(?:,"imagePath":"([^"]+)")?/g;

function catalog(page: Page): CatalogEntry[] | null {
  const base = page.url.href.split(/[?#]/)[0].replace(/\/+$/, "");
  const seen = new Map<string, CatalogEntry>();
  for (const m of unescape(page.html).matchAll(CATALOG)) {
    seen.set(m[1], {
      url: `${base}/${encodeURIComponent(m[1])}`,
      name: m[2],
      price: m[3],
      stock: Number(m[4]),
      imageUrl: imageUrl(page.url.origin, m[5]),
    });
  }
  return seen.size ? [...seen.values()] : null;
}

// Server action responses are RSC streams; row 1 holds the returned value.
export function parseActionResult(body: string): CartResult {
  const m = body.match(/^1:(\{.*\})$/m);
  if (!m) throw new Error(`unexpected cart response: ${body.slice(0, 200)}`);
  const result = JSON.parse(m[1]) as
    | { ok: true; line: { quantity: number; maxStock?: number; expiresAt: number | string | null } | null }
    | { ok: false; error: string };
  if (!result.ok || !result.line) return result as CartResult;
  const { expiresAt } = result.line;
  return {
    ok: true,
    line: {
      ...result.line,
      expiresAt: expiresAt === null ? null : typeof expiresAt === "number" ? expiresAt : Date.parse(expiresAt),
    },
  };
}

async function postAction(
  fetch: Fetch,
  actionId: string,
  req: { productUrl: string; cookie: string | null; itemId: string; quantity: number },
): Promise<CartWrite> {
  const url = new URL(req.productUrl);
  const res = await fetch(url.href, {
    method: "POST",
    headers: {
      ...HEADERS,
      Accept: "text/x-component",
      "Content-Type": "text/plain;charset=UTF-8",
      Origin: url.origin,
      "Next-Action": actionId,
      ...(req.cookie ? { Cookie: `__Host-cart_id=${req.cookie}` } : {}),
    },
    body: JSON.stringify([{ productId: req.itemId, quantity: req.quantity }]),
  });
  // Next.js answers 404 to an action id it does not know.
  if (res.status === 404) throw new UnknownActionError(`cart action ${actionId} not found`);
  if (!res.ok) throw new Error(`cart write answered HTTP ${res.status}`);
  const result = parseActionResult(await res.text());
  const setCookie = (res.headers.get("set-cookie") ?? "").match(/__Host-cart_id=([^;,\s]+)/)?.[1] ?? null;
  return { result, issuedCookie: setCookie && setCookie !== req.cookie ? setCookie : null };
}

/** Finds the id of the shop's `writeCartLine` server action in the product page's JS chunks. */
export async function discoverCartAction(fetch: Fetch, productUrl: string): Promise<string> {
  const res = await fetch(productUrl, { headers: HEADERS, redirect: "follow" });
  if (!res.ok) throw new Error(`${productUrl} answered HTTP ${res.status}`);
  const html = await res.text();
  const origin = new URL(productUrl).origin;
  const chunks = [...new Set(html.match(/\/_next\/static\/chunks\/[\w.-]+\.js/g) ?? [])];
  const re = /createServerReference\)\("([0-9a-f]{40,})",[^()"]*"writeCartLine"\)/;
  for (const path of chunks) {
    const chunk = await fetch(origin + path, { headers: HEADERS });
    const id = chunk.ok ? (await chunk.text()).match(re)?.[1] : undefined;
    if (id) return id;
  }
  throw new Error(`could not find the shop's add-to-cart action in ${chunks.length} scripts`);
}

// Uses the known action id, finding it again when the shop redeployed.
async function withAction<T>(
  fetch: Fetch,
  memo: Memo,
  productUrl: string,
  run: (actionId: string) => Promise<T>,
): Promise<T> {
  if (memo.actionId) {
    try {
      return await run(memo.actionId);
    } catch (err) {
      if (!(err instanceof UnknownActionError)) throw err;
    }
  }
  memo.actionId = await discoverCartAction(fetch, productUrl);
  return run(memo.actionId);
}

const cart: CartAdapter = {
  write: (fetch, memo, req) => withAction(fetch, memo, req.productUrl, (id) => postAction(fetch, id, req)),
  async accepts(fetch, memo, productUrl, cookie) {
    const req = { productUrl, cookie, itemId: NIL_PRODUCT_ID, quantity: 0 };
    const write = await withAction(fetch, memo, productUrl, (id) => postAction(fetch, id, req));
    return write.issuedCookie === null;
  },
  async browserCart(fetch, memo, productUrl) {
    if (!memo.actionId) memo.actionId = await discoverCartAction(fetch, productUrl);
    // …/es/shop/<slug> → …/es/checkout
    const product = new URL(productUrl);
    product.pathname = product.pathname.replace(/\/+$/, "");
    return { checkoutUrl: new URL("../checkout", product).href, actionId: memo.actionId };
  },
};

export const nextCart: Adapter = {
  id: "next-cart",
  label: "Next.js storefront with cart reservations",
  read: (page) => read(page),
  catalog,
  cart,
};
