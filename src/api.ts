// JSON contract between the worker and the dashboard (src/ui.html).
//
//   GET  /                      dashboard (static HTML; all data comes from the API below)
//   POST /api/login             { password }            -> 204 + session cookie, 401 on bad password
//   POST /api/logout                                    -> 204
//   GET  /api/status                                    -> Status
//   GET  /api/catalog                                   -> CatalogItem[]  (products listed on SHOP_URL)
//   GET  /api/adapters                                  -> AdapterInfo[]  (supported shop platforms)
//   PUT  /api/settings          SettingsPatch           -> Status
//   POST /api/check                                     -> Status         (runs a check now)
//   POST /api/test              { channel: ChannelId }  -> TestResult     (sends a test notification)
//   POST /api/products/reset    { url }                 -> Status         (back to "watching")
//   PUT  /api/pause             { from, until }         -> Status         (pause observing; from null = now)
//   DELETE /api/pause                                   -> Status         (resume now)
//   GET  /go/:token             alert link: marks the alert handled, frees a stargazer-cart hold,
//                               redirects to the product page (with #stargazer=<claim> for the userscript)
//   GET  /stargazer.user.js     the optional checkout userscript, bound to this Worker and SHOP_URL
//   POST /handoff/:claim        userscript: what to put in this browser's cart and the form details
//   POST /handoff/:claim/release  userscript: free the hold in your cart so this browser can take it
//   POST /handoff/:claim/order  { checkoutUrl }: the order was placed; sends the payment link
//
// Every /api route except /api/login answers 401 without a valid session.

export type GroupId = "shop" | "checkout" | ChannelId;
export type ChannelId = "pushover" | "ntfy" | "telegram" | "discord" | "gotify" | "webhook" | "email";

export interface FieldInfo {
  key: string; // environment variable name, e.g. "SHOP_URL"
  group: GroupId;
  label: string;
  help: string; // short markdown-free sentence
  placeholder: string;
  secret: boolean;
  multiline: boolean;
  // Where the effective value comes from: set in the dashboard, a Worker variable/secret, or nowhere.
  source: "ui" | "env" | "unset";
  // Effective value; always null for secrets (never sent to the browser).
  value: string | null;
}

export interface ChannelInfo {
  id: ChannelId;
  label: string;
  configured: boolean;
}

export type CookieState = "unset" | "valid" | "expired" | "unchecked";

export interface Hold {
  cart: "yours" | "stargazer";
  until: number | null; // epoch ms the shop keeps the reservation
}

export interface ProductStatus {
  url: string; // product page; also the product's id
  label: string; // "shop.example · comet-dust-candle", for when the name is not known yet
  adapter: string | null; // id of the adapter that read it; null until first seen
  reserves: boolean | null; // whether stargazer can hold it in a cart; null until first seen
  name: string | null; // null until first seen
  imageUrl: string | null;
  price: string | null;
  available: boolean | null;
  stock: number | null; // null when unknown, or when the shop only says available / sold out
  checkedAt: number | null;
  watch: "watching" | "alerted" | "handedOff";
  alertedAt: number | null;
  hold: Hold | null;
}

export interface LogEvent {
  at: number;
  level: "info" | "alert" | "error";
  product: string | null; // label of the product it is about
  message: string;
}

// No checks, reservations or alerts between `from` and `until` (epoch ms).
export interface Pause {
  from: number;
  until: number;
}

export interface Status {
  now: number;
  pause: Pause | null; // set while paused or when a pause is scheduled
  // Problems that keep stargazer from running correctly (missing SHOP_URL, no channel, bad value…).
  problems: string[];
  intervalSeconds: number;
  lastCheckAt: number | null;
  nextCheckAt: number | null;
  lastError: string | null;
  cookie: CookieState;
  products: ProductStatus[];
  channels: ChannelInfo[];
  fields: FieldInfo[];
  events: LogEvent[]; // newest first, at most 100
}

export interface CatalogItem {
  url: string;
  name: string;
  price: string;
  stock: number | null;
  imageUrl: string | null;
}

export interface AdapterInfo {
  id: string;
  label: string;
  reserves: boolean;
}

// key -> string: store this value in the dashboard ("" stores an explicit empty value).
// key -> null: forget the dashboard value and fall back to the Worker variable/secret.
export interface SettingsPatch {
  values: Record<string, string | null>;
}

export type TestResult = { ok: true } | { ok: false; error: string };
