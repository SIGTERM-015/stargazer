// The generic adapter: for shops without an adapter of their own, a rule from the dashboard says
// which text on the product page means "sold out" (or "in stock"). It can only alert, not reserve.

import type { Adapter, Listing, Page, StockRule } from "./types.ts";

const decode = (s: string) =>
  s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ");

/** The page's visible text: scripts, styles and tags removed, whitespace collapsed, lower case. */
export function visibleText(html: string): string {
  return decode(
    html
      .replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .toLowerCase();
}

const meta = (html: string, property: string) =>
  html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${property}["'][^>]+content=["']([^"']+)`, "i"))?.[1] ??
  html.match(new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${property}["']`, "i"))?.[1] ??
  null;

const hostMatches = (host: string, ruleHost: string) => host === ruleHost || host.endsWith(`.${ruleHost}`);

export function ruleFor(page: Page, rules: readonly StockRule[]): StockRule | null {
  return rules.find((r) => hostMatches(page.url.hostname, r.host)) ?? null;
}

function read(page: Page, rules: readonly StockRule[]): Listing | null {
  const rule = ruleFor(page, rules);
  if (!rule) return null;
  const found = visibleText(page.html).includes(rule.text.toLowerCase());
  const title = meta(page.html, "og:title") ?? page.html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] ?? null;
  const image = meta(page.html, "og:image");
  let imageUrl: string | null = null;
  try {
    imageUrl = image ? new URL(decode(image), page.url).href : null;
  } catch {
    // An unusable image URL is no reason to miss a restock.
  }
  return {
    name: title ? decode(title).trim() : null,
    price: null,
    imageUrl,
    available: rule.when === "sold out" ? !found : found,
    stock: null,
    cartItem: null,
  };
}

/** Parses STOCK_RULES: one rule per line, `host: sold out when "text"` or `host: in stock when "text"`. */
export function parseRules(value: string): StockRule[] {
  return value
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((line) => {
      const m = line.match(/^([a-z0-9.-]+)\s*:\s*(sold out|in stock)\s+when\s+"(.+)"$/i);
      if (!m) throw new Error(`cannot read rule "${line}"; write e.g. shop.example: sold out when "Out of stock"`);
      return {
        host: m[1].toLowerCase().replace(/^www\./, ""),
        when: m[2].toLowerCase() as StockRule["when"],
        text: m[3],
      };
    });
}

export const text: Adapter = {
  id: "text",
  label: "Text rule (alerts only)",
  read,
};
