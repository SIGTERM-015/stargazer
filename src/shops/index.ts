// The shop adapters, most specific first. To support a new platform, add a file next to this one
// that exports an `Adapter` and list it here; docs/adapters.md walks through it.

import { nextCart } from "./next-cart.ts";
import { text } from "./text.ts";
import type { Adapter, CatalogEntry, Fetch, Listing, Page, StockRule } from "./types.ts";
import { normalizeUrl } from "./url.ts";

export const ADAPTERS: readonly Adapter[] = [nextCart, text];

export type { Adapter, CartAdapter, CartItem, CatalogEntry, Fetch, Listing, Memo, StockRule } from "./types.ts";
export { parseRules } from "./text.ts";
export { lastSegment, normalizeUrl, splitProducts } from "./url.ts";

const HEADERS = {
  "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml",
};

export async function fetchPage(fetch: Fetch, url: string): Promise<Page> {
  const res = await fetch(url, { headers: HEADERS, redirect: "follow" });
  if (res.status === 404) throw new Error(`${url} does not exist (404)`);
  if (!res.ok) throw new Error(`${url} answered HTTP ${res.status}`);
  // Read the page where it ended up (a redirect may add a locale), keep watching the URL asked for.
  return { url: new URL(res.url || url), html: await res.text() };
}

export class UnsupportedPageError extends Error {}

/** Reads a product page with the first adapter that recognises it. */
export function readPage(page: Page, rules: readonly StockRule[]): { adapter: Adapter; listing: Listing } {
  for (const adapter of ADAPTERS) {
    const listing = adapter.read(page, rules);
    if (listing) return { adapter, listing };
  }
  throw new UnsupportedPageError(
    `no adapter recognises ${page.url.hostname}; add a stock rule for it (Shop → Stock rules)`,
  );
}

export const adapterById = (id: string): Adapter | null => ADAPTERS.find((a) => a.id === id) ?? null;

/** The products listed on a page, from the first adapter that can read it as a catalog. */
export function readCatalog(page: Page): CatalogEntry[] | null {
  for (const adapter of ADAPTERS) {
    const entries = adapter.catalog?.(page);
    if (entries) return entries.map((e) => ({ ...e, url: normalizeUrl(e.url) }));
  }
  return null;
}
