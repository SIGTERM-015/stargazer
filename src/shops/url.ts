// URL helpers shared by the adapters, the configuration and the watch loop.

/**
 * The one spelling of a product URL that state, config and the dashboard all use: lower-case host,
 * no default port, dot segments resolved, no fragment and no trailing slash. Throws on non-URLs.
 */
export function normalizeUrl(value: string): string {
  const u = new URL(value);
  u.hash = "";
  if (u.pathname.length > 1) u.pathname = u.pathname.replace(/\/+$/, "");
  return u.href;
}

/**
 * Splits a product list: entries are separated by whitespace or commas, except that a comma
 * inside a URL (`?size=m,l`) belongs to it unless another URL follows.
 */
export function splitProducts(value: string): string[] {
  const out: string[] = [];
  for (const token of value.split(/\s+/).filter(Boolean)) {
    const items: string[] = [];
    for (const piece of token.split(",")) {
      if (!piece) continue;
      const last = items.length - 1;
      if (last >= 0 && /^https?:\/\//i.test(items[last]) && !/^https?:\/\//i.test(piece)) items[last] += `,${piece}`;
      else items.push(piece);
    }
    out.push(...items);
  }
  return out;
}

/** Last path segment, decoded when it can be. */
export function lastSegment(url: URL): string {
  const raw = url.pathname.replace(/\/+$/, "").split("/").pop() ?? "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}
