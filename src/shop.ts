// Everything that depends on how the shop is built. Supported storefronts are Next.js App Router
// shops that embed product data (id, slug, stock) in the page payload and reserve stock through a
// `writeCartLine` server action bound to the `__Host-cart_id` cookie.

export interface Shop {
  origin: string;
  listingUrl: string;
}

export function shopFrom(listingUrl: string): Shop {
  const u = new URL(listingUrl);
  u.search = "";
  u.hash = "";
  return { origin: u.origin, listingUrl: u.href.replace(/\/$/, "") };
}

export const productUrl = (shop: Shop, slug: string) => `${shop.listingUrl}/${encodeURIComponent(slug)}`;

// The checkout page sits next to the listing: …/es/shop -> …/es/checkout.
export const checkoutUrl = (shop: Shop) => new URL("checkout", `${shop.listingUrl}/`.replace(/[^/]+\/$/, "")).href;

// A product id that cannot exist: writing quantity 0 for it touches nothing, but still tells us
// whether the action id and the cart cookie are accepted.
export const NIL_PRODUCT_ID = "00000000-0000-4000-8000-000000000000";

const HEADERS = {
  "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml",
};

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface Product {
  id: string;
  slug: string;
  name: string;
  stock: number;
  maxPerOrder: number | null;
  priceCents: number;
  currency: string;
  price: string | null;
  // Path under /uploads/ as the shop stores it (the browser cart keeps it), and the full URL.
  imagePath: string | null;
  imageUrl: string | null;
}

export interface CatalogEntry {
  slug: string;
  name: string;
  price: string;
  stock: number;
  imageUrl: string | null;
}

export interface CartLine {
  quantity: number;
  expiresAt: number | string | null;
}

export type CartResult = { ok: true; line: CartLine | null } | { ok: false; error: string };

export interface CartWrite {
  result: CartResult;
  // Set when the shop did not accept the cookie we sent (or we sent none) and opened a new cart;
  // the write was applied to that new cart.
  issuedCookie: string | null;
}

export class UnknownActionError extends Error {}

// The RSC payload is embedded as escaped JSON strings inside <script> tags.
const unescape = (html: string) => html.replaceAll('\\"', '"');
const imageUrl = (shop: Shop, path: string | undefined) => (path ? `${shop.origin}/uploads/${path}` : null);

function formatPrice(cents: number, currency: string): string {
  return new Intl.NumberFormat("en", { style: "currency", currency }).format(cents / 100);
}

export function parseProduct(shop: Shop, html: string, slug: string): Product {
  const text = unescape(html);
  const re =
    /\{"productId":"([0-9a-f-]{36})","slug":"([^"]+)","name":"((?:[^"\\]|\\.)*)","priceCents":(\d+),"currency":"([A-Z]{3})","stock":(\d+),"maxPerOrder":(null|\d+)(?:,"imagePath":"([^"]+)")?/g;
  for (const m of text.matchAll(re)) {
    if (m[2] !== slug) continue;
    return {
      id: m[1],
      slug,
      name: m[3],
      stock: Number(m[6]),
      maxPerOrder: m[7] === "null" ? null : Number(m[7]),
      priceCents: Number(m[4]),
      currency: m[5],
      price: formatPrice(Number(m[4]), m[5]),
      imagePath: m[8] ?? null,
      imageUrl: imageUrl(shop, m[8]),
    };
  }
  throw new Error(`no product data for "${slug}" on its page`);
}

export function parseCatalog(shop: Shop, html: string): CatalogEntry[] {
  const text = unescape(html);
  const re =
    /"slug":"([^"]+)","name":"((?:[^"\\]|\\.)*)","formattedPrice":"([^"]*)","stock":(\d+)(?:,"imagePath":"([^"]+)")?/g;
  const seen = new Map<string, CatalogEntry>();
  for (const m of text.matchAll(re)) {
    seen.set(m[1], { slug: m[1], name: m[2], price: m[3], stock: Number(m[4]), imageUrl: imageUrl(shop, m[5]) });
  }
  return [...seen.values()];
}

async function getHtml(fetchFn: Fetch, url: string): Promise<string> {
  const res = await fetchFn(url, { headers: HEADERS, redirect: "follow" });
  if (res.status === 404) throw new Error(`${url} does not exist (404)`);
  if (!res.ok) throw new Error(`${url} answered HTTP ${res.status}`);
  return res.text();
}

export async function fetchProduct(fetchFn: Fetch, shop: Shop, slug: string): Promise<Product> {
  return parseProduct(shop, await getHtml(fetchFn, productUrl(shop, slug)), slug);
}

export async function fetchCatalog(fetchFn: Fetch, shop: Shop): Promise<CatalogEntry[]> {
  return parseCatalog(shop, await getHtml(fetchFn, shop.listingUrl));
}

// Server action responses are RSC streams; row 1 holds the returned value.
export function parseActionResult(body: string): CartResult {
  const m = body.match(/^1:(\{.*\})$/m);
  if (!m) throw new Error(`unexpected cart response: ${body.slice(0, 200)}`);
  return JSON.parse(m[1]) as CartResult;
}

export async function writeCartLine(
  fetchFn: Fetch,
  shop: Shop,
  opts: { actionId: string; cookie: string | null; slug: string; productId: string; quantity: number },
): Promise<CartWrite> {
  const res = await fetchFn(productUrl(shop, opts.slug), {
    method: "POST",
    headers: {
      ...HEADERS,
      Accept: "text/x-component",
      "Content-Type": "text/plain;charset=UTF-8",
      Origin: shop.origin,
      "Next-Action": opts.actionId,
      ...(opts.cookie ? { Cookie: `__Host-cart_id=${opts.cookie}` } : {}),
    },
    body: JSON.stringify([{ productId: opts.productId, quantity: opts.quantity }]),
  });
  // Next.js answers 404 to an action id it does not know.
  if (res.status === 404) throw new UnknownActionError(`cart action ${opts.actionId} not found`);
  if (!res.ok) throw new Error(`cart write answered HTTP ${res.status}`);
  const result = parseActionResult(await res.text());
  const setCookie = (res.headers.get("set-cookie") ?? "").match(/__Host-cart_id=([^;,\s]+)/)?.[1] ?? null;
  const issuedCookie = setCookie && setCookie !== opts.cookie ? setCookie : null;
  return { result, issuedCookie };
}

/** Finds the id of the shop's `writeCartLine` server action in its JS chunks. */
export async function discoverCartAction(fetchFn: Fetch, shop: Shop, slug: string): Promise<string> {
  const html = await getHtml(fetchFn, productUrl(shop, slug));
  const chunks = [...new Set(html.match(/\/_next\/static\/chunks\/[\w.-]+\.js/g) ?? [])];
  const re = /createServerReference\)\("([0-9a-f]{40,})",[^()"]*"writeCartLine"\)/;
  for (const path of chunks) {
    const res = await fetchFn(shop.origin + path, { headers: HEADERS });
    const id = res.ok ? (await res.text()).match(re)?.[1] : undefined;
    if (id) return id;
  }
  throw new Error(`could not find the shop's add-to-cart action in ${chunks.length} scripts`);
}

export function expiresAtMs(line: CartLine): number | null {
  if (line.expiresAt === null) return null;
  return typeof line.expiresAt === "number" ? line.expiresAt : Date.parse(line.expiresAt);
}
