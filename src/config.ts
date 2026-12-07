// Every setting has one definition here. Its effective value is the one saved in the dashboard,
// else the Worker variable/secret of the same name, else unset.

import type { ChannelId, FieldInfo, GroupId } from "./api.ts";
import { type StockRule, normalizeUrl, parseRules, splitProducts } from "./shops/index.ts";

export type Language = "en" | "es";

export interface Config {
  // Product page URLs, from any shop. Plain slugs in PRODUCTS are resolved against SHOP_URL.
  products: string[];
  // Listing page the dashboard's picker reads; null without SHOP_URL.
  listingUrl: string | null;
  rules: StockRule[];
  intervalSeconds: number;
  quantity: number;
  // The user's cart cookie (__Host-cart_id); null when not set.
  cookie: string | null;
  language: Language;
  // Details the checkout userscript types into the shop's form; null when none are set.
  checkout: CheckoutDetails | null;
}

export interface CheckoutDetails {
  email: string;
  fullName: string;
  line1: string;
  line2: string;
  city: string;
  postalCode: string;
  country: string; // ISO 3166-1 alpha-2, as the shop's country select uses
  phone: string;
  taxId: string;
}

const CHECKOUT_KEYS: Record<keyof CheckoutDetails, string> = {
  email: "CHECKOUT_EMAIL",
  fullName: "CHECKOUT_FULL_NAME",
  line1: "CHECKOUT_ADDRESS_LINE1",
  line2: "CHECKOUT_ADDRESS_LINE2",
  city: "CHECKOUT_CITY",
  postalCode: "CHECKOUT_POSTAL_CODE",
  country: "CHECKOUT_COUNTRY",
  phone: "CHECKOUT_PHONE",
  taxId: "CHECKOUT_TAX_ID",
};

interface FieldDef {
  key: string;
  group: GroupId;
  label: string;
  help: string;
  placeholder: string;
  secret?: boolean;
  multiline?: boolean;
  // Throws an Error with a user-facing message when the value is invalid.
  validate?: (value: string) => void;
}

export const INTERVALS = [15, 30, 60, 120, 300] as const;

const url = (value: string) => {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new Error("must be a full URL, e.g. https://example.com/…");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("must be an http(s) URL");
};
const intIn = (min: number, max: number) => (value: string) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`must be a whole number from ${min} to ${max}`);
};
const SLUG = /^[a-z0-9][a-z0-9._-]*$/i;
const isHttps = (v: string) => {
  try {
    return new URL(v).protocol === "https:";
  } catch {
    return false;
  }
};
const EMAIL = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;
const list = (value: string) =>
  value
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

export const FIELDS: readonly FieldDef[] = [
  {
    key: "PRODUCTS",
    group: "shop",
    label: "Products",
    help: "Product page URLs to watch, from any shop, one per line or comma-separated. With a shop URL set, a bare slug means <shop URL>/<slug>.",
    placeholder: "https://shop.example/en/shop/blue-nebula-tea",
    multiline: true,
    validate: (v) => {
      const bad = splitProducts(v).filter((s) => !SLUG.test(s) && !isHttps(s));
      if (bad.length) throw new Error(`not a product URL or slug: ${bad.join(", ")}`);
    },
  },
  {
    key: "SHOP_URL",
    group: "shop",
    label: "Shop URL",
    help: "Optional. A listing page: lets you pick products from it, and write them as bare slugs.",
    placeholder: "https://shop.example/en/shop",
    validate: (v) => {
      if (!isHttps(v)) throw new Error("must be an https URL");
    },
  },
  {
    key: "STOCK_RULES",
    group: "shop",
    label: "Stock rules",
    help: 'For shops no adapter knows: one line per shop saying which text on the product page means sold out (or in stock), e.g. shop.example: sold out when "Out of stock". These shops can be alerted on, not reserved.',
    placeholder: 'shop.example: sold out when "Out of stock"',
    multiline: true,
    validate: (v) => void parseRules(v),
  },
  {
    key: "INTERVAL_SECONDS",
    group: "shop",
    label: "Check every",
    help: "Seconds between checks.",
    placeholder: "60",
    validate: (v) => {
      if (!INTERVALS.map(String).includes(v)) throw new Error(`must be one of ${INTERVALS.join(", ")}`);
    },
  },
  {
    key: "QUANTITY",
    group: "shop",
    label: "Quantity to reserve",
    help: "Units to hold per product, capped by stock and the shop's per-order limit.",
    placeholder: "1",
    validate: intIn(1, 99),
  },
  {
    key: "CART_COOKIE",
    group: "shop",
    label: "Your cart cookie",
    help: "Value of the shop's __Host-cart_id cookie from your browser, so reservations land in your own cart. Without it stargazer holds the item in its own cart and the alert link releases it.",
    placeholder: "1b2c3d4e-….signature",
    secret: true,
  },
  {
    key: "LANGUAGE",
    group: "shop",
    label: "Notification language",
    help: "Language of the notifications.",
    placeholder: "en",
    validate: (v) => {
      if (v !== "en" && v !== "es") throw new Error("must be en or es");
    },
  },
  {
    key: "CHECKOUT_EMAIL",
    group: "checkout",
    label: "Email",
    help: "Leave empty if you sign in to the shop; it fills in your email itself.",
    placeholder: "you@example.com",
    validate: (v) => {
      if (!EMAIL.test(v)) throw new Error("must be an email address");
    },
  },
  { key: "CHECKOUT_FULL_NAME", group: "checkout", label: "Full name", help: "", placeholder: "Ada Lovelace" },
  { key: "CHECKOUT_ADDRESS_LINE1", group: "checkout", label: "Address", help: "", placeholder: "12 Orion Street" },
  {
    key: "CHECKOUT_ADDRESS_LINE2",
    group: "checkout",
    label: "Address, line 2",
    help: "",
    placeholder: "Flat 3",
  },
  { key: "CHECKOUT_CITY", group: "checkout", label: "City", help: "", placeholder: "Madrid" },
  { key: "CHECKOUT_POSTAL_CODE", group: "checkout", label: "Postal code", help: "", placeholder: "28001" },
  {
    key: "CHECKOUT_COUNTRY",
    group: "checkout",
    label: "Country",
    help: "Two-letter country code.",
    placeholder: "ES",
    validate: (v) => {
      if (!/^[a-z]{2}$/i.test(v)) throw new Error("must be a two-letter country code, e.g. ES");
    },
  },
  { key: "CHECKOUT_PHONE", group: "checkout", label: "Phone", help: "", placeholder: "+34 600 000 000" },
  {
    key: "CHECKOUT_TAX_ID",
    group: "checkout",
    label: "Tax ID",
    help: "Only for countries where the shop asks for one (NIF/DNI in Spain).",
    placeholder: "12345678Z",
  },
  {
    key: "PUSHOVER_TOKEN",
    group: "pushover",
    label: "API token",
    help: "Token of an application created at pushover.net/apps/build.",
    placeholder: "azGDORePK8gMaC0QOYAMyEEuzJnyUi",
    secret: true,
  },
  {
    key: "PUSHOVER_USER",
    group: "pushover",
    label: "User key",
    help: "Your user (or group) key from the pushover.net dashboard.",
    placeholder: "uQiRzpo4DXghDmr9QzzfQu27cmVRsG",
    secret: true,
  },
  {
    key: "NTFY_URL",
    group: "ntfy",
    label: "Topic URL",
    help: "Full URL of the topic; use a long random topic name on ntfy.sh.",
    placeholder: "https://ntfy.sh/stargazer-7f3k2q9x",
    validate: url,
  },
  {
    key: "NTFY_TOKEN",
    group: "ntfy",
    label: "Access token",
    help: "Only for protected topics.",
    placeholder: "tk_…",
    secret: true,
  },
  {
    key: "TELEGRAM_BOT_TOKEN",
    group: "telegram",
    label: "Bot token",
    help: "From @BotFather.",
    placeholder: "123456:ABC-DEF…",
    secret: true,
  },
  {
    key: "TELEGRAM_CHAT_ID",
    group: "telegram",
    label: "Chat ID",
    help: "Your chat ID; message the bot first, then read it from getUpdates.",
    placeholder: "123456789",
  },
  {
    key: "DISCORD_WEBHOOK_URL",
    group: "discord",
    label: "Webhook URL",
    help: "Channel settings → Integrations → Webhooks.",
    placeholder: "https://discord.com/api/webhooks/…",
    secret: true,
    validate: url,
  },
  {
    key: "GOTIFY_URL",
    group: "gotify",
    label: "Server URL",
    help: "Base URL of your Gotify server.",
    placeholder: "https://gotify.example.com",
    validate: url,
  },
  {
    key: "GOTIFY_TOKEN",
    group: "gotify",
    label: "App token",
    help: "Token of a Gotify application.",
    placeholder: "AbCdEf…",
    secret: true,
  },
  {
    key: "WEBHOOK_URL",
    group: "webhook",
    label: "URL",
    help: "Receives a JSON POST for every notification.",
    placeholder: "https://example.com/hooks/stargazer",
    secret: true,
    validate: url,
  },
  {
    key: "EMAIL_TO",
    group: "email",
    label: "To",
    help: "Recipients, comma-separated. On the Workers Free plan they must be verified destination addresses.",
    placeholder: "you@example.com",
    validate: (v) => {
      const bad = list(v).filter((s) => !EMAIL.test(s));
      if (bad.length) throw new Error(`not an email address: ${bad.join(", ")}`);
    },
  },
  {
    key: "EMAIL_FROM",
    group: "email",
    label: "From",
    help: "Sender on a domain onboarded to Cloudflare Email Service.",
    placeholder: "stargazer@yourdomain.com",
    validate: (v) => {
      if (!EMAIL.test(v)) throw new Error("must be an email address");
    },
  },
];

export const FIELD_KEYS = new Set(FIELDS.map((f) => f.key));

export const CHANNELS: readonly { id: ChannelId; label: string; required: string[] }[] = [
  { id: "pushover", label: "Pushover", required: ["PUSHOVER_TOKEN", "PUSHOVER_USER"] },
  { id: "ntfy", label: "ntfy", required: ["NTFY_URL"] },
  { id: "telegram", label: "Telegram", required: ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"] },
  { id: "discord", label: "Discord", required: ["DISCORD_WEBHOOK_URL"] },
  { id: "gotify", label: "Gotify", required: ["GOTIFY_URL", "GOTIFY_TOKEN"] },
  { id: "webhook", label: "Webhook", required: ["WEBHOOK_URL"] },
  { id: "email", label: "Email", required: ["EMAIL_TO", "EMAIL_FROM"] },
];

export type Values = Record<string, string>;

export interface Resolved {
  values: Values; // effective, valid values only
  fields: FieldInfo[];
  config: Config | null; // null while SHOP_URL or PRODUCTS is missing
  channels: ChannelId[]; // configured channels
  problems: string[];
}

export function resolve(env: Record<string, unknown>, ui: Values, hasEmailBinding: boolean): Resolved {
  const values: Values = {};
  const problems: string[] = [];
  const fields: FieldInfo[] = FIELDS.map((def) => {
    const fromUi = Object.hasOwn(ui, def.key) ? ui[def.key] : undefined;
    const fromEnv = typeof env[def.key] === "string" ? (env[def.key] as string) : undefined;
    const raw = (fromUi ?? fromEnv ?? "").trim();
    const source = fromUi !== undefined ? "ui" : fromEnv !== undefined && raw ? "env" : "unset";
    if (raw) {
      try {
        def.validate?.(raw);
        values[def.key] = raw;
      } catch (err) {
        problems.push(`${def.label} (${def.key}) ${(err as Error).message}.`);
      }
    }
    return {
      key: def.key,
      group: def.group,
      label: def.label,
      help: def.help,
      placeholder: def.placeholder,
      secret: def.secret ?? false,
      multiline: def.multiline ?? false,
      source: raw ? source : source === "ui" ? "ui" : "unset",
      value: def.secret ? null : raw || null,
    };
  });

  const channels = CHANNELS.filter(
    (c) => c.required.every((k) => values[k]) && (c.id !== "email" || hasEmailBinding),
  ).map((c) => c.id);
  if ((values.EMAIL_TO || values.EMAIL_FROM) && !hasEmailBinding) {
    problems.push("Email needs the EMAIL send_email binding in wrangler.jsonc.");
  }
  const listingUrl = values.SHOP_URL ? normalizeUrl(values.SHOP_URL.split(/[?#]/)[0]) : null;
  const products: string[] = [];
  for (const entry of splitProducts(values.PRODUCTS ?? "")) {
    if (isHttps(entry)) products.push(normalizeUrl(entry));
    else if (listingUrl) products.push(normalizeUrl(`${listingUrl}/${encodeURIComponent(entry)}`));
    else problems.push(`Products (PRODUCTS) "${entry}" is a slug; write the full product URL or set the shop URL.`);
  }
  if (products.length === 0 && !problems.some((p) => p.startsWith("Products"))) {
    problems.push("Pick at least one product to watch.");
  }
  const rules = values.STOCK_RULES ? parseRules(values.STOCK_RULES) : [];
  if (channels.length === 0) problems.push("Configure at least one notification channel.");

  const config: Config | null = products.length
    ? {
        products: [...new Set(products)],
        listingUrl,
        rules,
        intervalSeconds: Number(values.INTERVAL_SECONDS ?? 60),
        quantity: Number(values.QUANTITY ?? 1),
        cookie: values.CART_COOKIE?.replace(/^__Host-cart_id=/, "").split(";")[0] || null,
        language: values.LANGUAGE === "es" ? "es" : "en",
        checkout: checkoutDetails(values),
      }
    : null;
  return { values, fields, config, channels, problems };
}

function checkoutDetails(values: Values): CheckoutDetails | null {
  const entries = Object.entries(CHECKOUT_KEYS).map(([k, key]) => [k, values[key] ?? ""]);
  if (entries.every(([, v]) => !v)) return null;
  const details = Object.fromEntries(entries) as CheckoutDetails;
  return { ...details, country: details.country.toUpperCase() };
}

/** Validates a dashboard patch; returns the new dashboard values or throws with a message. */
export function applyPatch(ui: Values, patch: Record<string, string | null>): Values {
  const next: Values = { ...ui };
  for (const [key, value] of Object.entries(patch)) {
    const def = FIELDS.find((f) => f.key === key);
    if (!def) throw new Error(`unknown setting ${key}`);
    if (value === null) {
      delete next[key];
      continue;
    }
    const v = value.trim();
    if (v) {
      try {
        def.validate?.(v);
      } catch (err) {
        throw new Error(`${def.label}: ${(err as Error).message}`);
      }
    }
    next[key] = v;
  }
  return next;
}
