<p align="center">
  <img src="assets/banner.png" alt="stargazer: restock watcher for Cloudflare Workers" width="100%">
</p>

<p align="center">
  <a href="https://deploy.workers.cloudflare.com/?url=https://github.com/SIGTERM-015/stargazer"><img src="https://deploy.workers.cloudflare.com/button" alt="Deploy to Cloudflare"></a>
</p>

<p align="center">
  <a href="https://github.com/SIGTERM-015/stargazer/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/SIGTERM-015/stargazer/ci.yml?branch=main&style=flat-square&label=tests&labelColor=15133A&color=E8C27A" alt="Tests"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-E8C27A?style=flat-square&labelColor=15133A" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/runs%20on-Cloudflare%20Workers-E8C27A?style=flat-square&labelColor=15133A&logo=cloudflare&logoColor=white" alt="Runs on Cloudflare Workers">
  <img src="https://img.shields.io/badge/checks-every%2015%20s-E8C27A?style=flat-square&labelColor=15133A" alt="Checks every 15 seconds">
</p>

**stargazer** watches products on online shops. The moment one is back in stock it **reserves it
in your cart** and **wakes you up** on every channel you set up. Tap the alert and, with the
optional userscript, you land on a checkout that is already filled in: solve the CAPTCHA, pay, done.

It is one Cloudflare Worker with a Durable Object: no server to keep alive, no database to run, and
it runs on the **free Workers plan** (see [Cost](#cost)).

<p align="center">
  <img src="assets/dashboard.png" alt="The stargazer dashboard: an observing log with one entry per product, on desktop (light) and phone (dark)" width="100%">
</p>

## Contents

- [Features](#features)
- [Deploy](#deploy)
- [Configuration](#configuration)
- [Notification channels](#notification-channels)
- [From restock to paid](#from-restock-to-paid)
- [Pausing](#pausing)
- [How it works](#how-it-works)
- [Supported shops](#supported-shops)
- [Docs: checkout](docs/checkout.md) · [pausing](docs/pause.md) · [adapters](docs/adapters.md)
- [Development](#development)

## Features

|  |  |
|---|---|
| **Any shop, through adapters** | Products are URLs from any shop. Each is read by the adapter that recognises its page; shops without one are watched through a [stock rule](docs/adapters.md#watching-a-shop-without-an-adapter) you write in the dashboard. |
| **Holds the item for you** | Where the shop's cart reserves stock, stargazer puts the product there on restock, in your cart if you gave it your cart cookie, in its own otherwise. The hold is renewed until you act on the alert (3 hours at most). |
| **Loud where it matters** | Restock alerts go out at each channel's highest priority: Pushover emergency (repeats until acknowledged), ntfy max, Gotify 10… |
| **Seven channels** | Pushover, ntfy, Telegram, Discord, Gotify, a JSON webhook and email through Cloudflare Email Service. One failing never blocks the others. |
| **From alert to payment** | Optional [userscript](docs/checkout.md): the alert link fills your cart and the checkout form, and the shop's payment page is sent to your phone once you order. |
| **A dashboard with character** | An observing notebook at the Worker's URL: live stock, holds with countdowns, a product picker fed by a shop's catalog, per-channel tests, activity log. Light and dark, works on a phone. |
| **Fast** | Checks run on a Durable Object alarm, every 15 s to 5 min. |
| **Self-healing** | Finds the shop's add-to-cart action again after a redeploy, warns when your cart cookie expires, tells you when the shop has been unreachable for 15 minutes. |
| **Pause when you can't act** | [Pause](docs/pause.md) for a few hours or between two dates (a night, a holiday). Running alerts stop ringing, and anything still in stock is reported when the pause ends. |
| **Configurable from anywhere** | Every setting can be a Worker variable or be set from the dashboard; the dashboard wins. |
| **English or Spanish** | Notifications in either language. |

## Deploy

### One click

1. Press **Deploy to Cloudflare** above. Cloudflare copies this repo into your GitHub account,
   builds it and deploys it.
2. When it asks for `ADMIN_PASSWORD`, set a long password (`openssl rand -base64 18`).
3. Open the Worker's URL (`https://stargazer.<your-subdomain>.workers.dev`), sign in, and set the
   shop URL, the products and a notification channel. Press **Send test** on the channel.

### With Wrangler

```sh
git clone https://github.com/SIGTERM-015/stargazer && cd stargazer
npm install
npx wrangler secret put ADMIN_PASSWORD
npm run deploy
```

> [!TIP]
> Open the dashboard once after deploying. stargazer learns its own public URL from that visit and
> uses it for the alert links.

## Configuration

Every setting can come from **the dashboard** or from a **Worker variable or secret** of the same
name. The dashboard wins; **Reset to env** goes back to the variable. Secrets are never sent back to
the browser.

| Setting | Variable | Notes |
|---|---|---|
| Products | `PRODUCTS` | Product page URLs from any shop, one per line or comma-separated. |
| Shop URL | `SHOP_URL` | Optional listing page, e.g. `https://shop.example/en/shop`: enables **Pick from shop**, and lets you write its products as bare slugs. |
| Stock rules | `STOCK_RULES` | For shops without an adapter, e.g. `shop.example: sold out when "Out of stock"`. See [Shops and adapters](docs/adapters.md). |
| Check every | `INTERVAL_SECONDS` | `15`, `30`, `60` (default), `120` or `300`. |
| Quantity to reserve | `QUANTITY` | Default `1`, capped by stock and the shop's per-order limit. |
| Your cart cookie | `CART_COOKIE` | Optional, see [Your cart cookie](#your-cart-cookie). |
| Notification language | `LANGUAGE` | `en` (default) or `es`. |
| Checkout details | `CHECKOUT_*` | Optional, for the [userscript](docs/checkout.md#shipping-details). |
| Dashboard password | `ADMIN_PASSWORD` | **Required secret.** Only settable as a secret. |

Set variables with `npx wrangler secret put NAME`, or in the Cloudflare dashboard under
**Workers & Pages → stargazer → Settings → Variables and Secrets**.

### Your cart cookie

With your cookie, the reservation lands in **your** cart, so it is waiting for you when you open
the shop. Without it, stargazer holds the item in a cart of its own and the alert link releases it
just before you get there.

1. In the browser you buy from, add any in-stock product to the shop's cart and remove it again.
   That makes the shop create your cart cookie.
2. DevTools → **Application** → **Cookies** → the shop's domain → copy the value of `__Host-cart_id`.
3. Paste it into **Your cart cookie** in the dashboard.

Shops expire the cart cookie after some weeks without activity. stargazer checks it daily and tells
you when it stops working; until you paste a new one, holds go to its own cart.

## Notification channels

| Channel | Settings | Get them from |
|---|---|---|
| **Pushover** | `PUSHOVER_TOKEN`, `PUSHOVER_USER` | [Create an app](https://pushover.net/apps/build); the user key is on your dashboard. Restock alerts use emergency priority and repeat every 30 s until you acknowledge them, which counts as "I'm on it". |
| **ntfy** | `NTFY_URL`, `NTFY_TOKEN` (optional) | Any topic URL, e.g. `https://ntfy.sh/<long-random-name>`. Self-hosted servers work too. |
| **Telegram** | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | Create a bot with [@BotFather](https://t.me/BotFather), message it, then read your chat ID from `https://api.telegram.org/bot<token>/getUpdates`. |
| **Discord** | `DISCORD_WEBHOOK_URL` | Channel settings → Integrations → Webhooks. |
| **Gotify** | `GOTIFY_URL`, `GOTIFY_TOKEN` | An application token from your Gotify server. |
| **Webhook** | `WEBHOOK_URL` | Receives `POST {event, urgent, title, message, url}` as JSON. `event` is `restock`, `reserved`, `payment`, `problem` or `test`. |
| **Email** | `EMAIL_TO`, `EMAIL_FROM` | Needs a `send_email` binding, see below. |

<details>
<summary><b>Email setup</b></summary>

Email goes through [Cloudflare Email Service](https://developers.cloudflare.com/email-service/):

1. Uncomment the `send_email` binding in [`wrangler.jsonc`](wrangler.jsonc) and deploy.
2. Onboard the domain of `EMAIL_FROM` to Email Service (Compute → Email Service → Email Sending).
3. Set `EMAIL_FROM` (e.g. `stargazer@yourdomain.com`) and `EMAIL_TO` (comma-separated).

On the Workers Free plan Email Sending only delivers to
[verified destination addresses](https://developers.cloudflare.com/email-service/configuration/destination-addresses/).
</details>

## From restock to paid

<p align="center">
  <img src="assets/checkout-flow.png" alt="Four steps: stargazer reserves it and alerts you, the userscript fills your cart and the checkout, you solve the CAPTCHA and pay, the payment link reaches your phone" width="100%">
</p>

Shop checkouts are protected by a CAPTCHA, and stargazer leaves it that way: it never places an
order for you. What it can do is everything around it. Install the optional
[checkout userscript](docs/checkout.md) (Tampermonkey or Violentmonkey; on Android, Firefox with
either) and an alert link:

1. puts the item in **that** browser's cart, moving the hold over from your other browser if needed;
2. opens the checkout with your shipping details typed in and the terms ticked;
3. after you solve the CAPTCHA and pay, sends the shop's payment page to every channel, so you can
   pay from your phone's wallet.

Install it from the dashboard under **Shop → Checkout**. The full walkthrough, security notes and
troubleshooting are in [docs/checkout.md](docs/checkout.md).

## Pausing

Press **Pause** in the dashboard to stop observing for 1 hour up to a week, or between two dates.
While paused stargazer does not touch the shop or notify you; when the pause begins, running alerts
stop ringing. Anything still in stock is reported as soon as it ends. Details and the API are in
[docs/pause.md](docs/pause.md).

## How it works

```mermaid
flowchart LR
  A[Alarm<br/>every 15 s–5 min] --> B{Stock > 0?}
  B -- no --> A
  B -- yes --> C[Reserve in your cart<br/>or stargazer's]
  C --> D[Alert every channel<br/>with a link]
  D --> E{You open the link<br/>or acknowledge?}
  E -- not yet --> F[Renew the hold<br/>before it expires] --> E
  E -- yes --> G[Hand off:<br/>release stargazer's hold] --> H[Watch again once<br/>it sells out]
  G -. userscript .-> I[Fill cart and checkout] -. you pay .-> J[Payment link<br/>to every channel]
```

- **One Durable Object** holds the state and runs the check loop on an alarm, so checks, dashboard
  edits and alert links never race. An hourly cron only makes sure the loop is running.
- **Alert links** (`/go/<token>`) are unguessable, single-purpose and work without signing in: they
  mark the alert as handled, release stargazer's own hold, and redirect to the product with a
  one-hour claim for the userscript in the URL fragment.
- **The dashboard session** is an HMAC-signed, HttpOnly, SameSite=Strict cookie keyed by
  `ADMIN_PASSWORD`. Failed logins are rate limited per client.
- **Pausing** (`PUT /api/pause`) skips checks entirely, so nothing is reserved or alerted. When a
  pause begins, running alerts are cancelled and stargazer's own holds released. The alarm fires
  exactly at the pause's start, then sleeps until its end: a paused stargazer uses no CPU at all.
- **Every outside call** (shop, notification services) has a timeout, and the alert is persisted
  before it is sent, so a crash never sends it twice.

The JSON API the dashboard and the userscript use is documented in [`src/api.ts`](src/api.ts).

### Cost

stargazer fits in the **free Workers plan**. A look at a product costs well under a millisecond of
CPU; a whole check, with its single storage write, a few milliseconds. Measured on a live
deployment watching two products:

| Free plan limit | Every 60 s (default) | Every 15 s (fastest) |
|---|---|---|
| 100,000 requests a day (Workers and Durable Objects) | ~1,500 | ~5,800 |
| 100,000 storage rows written a day | ~2,900 | ~11,500 |
| 13,000 GB-s of Durable Object duration a day | well under 1,000 | well under 2,000 |
| 10 ms CPU per request | a few ms per check | the same |

Dashboard visits add a request each time the open dashboard refreshes, which it does just after
every check. A pause costs nothing: the alarm sleeps until the pause ends.

Where the free plan runs out:

- **Products per check.** A free invocation may make 50 outgoing requests. Each product is one,
  each alert adds one per channel, and the `next-cart` adapter fetches up to about 20 more when it
  has to find a shop's cart action again after a redeploy. Keep it to around 20 products, or move
  to Workers Paid (10,000).
- **Email** only reaches [verified addresses](https://developers.cloudflare.com/email-service/configuration/destination-addresses/)
  on the free plan.

On Workers Paid everything above is a rounding error of the included allowance.

## Supported shops

Every product is read by the first **adapter** that recognises its page:

| Adapter | Shops | Reserves | Userscript |
|---|---|---|---|
| `next-cart` | Next.js App Router storefronts that reserve stock with a `writeCartLine` server action and a `__Host-cart_id` cookie | yes | yes |
| `text` | any shop, with a stock rule you write: `shop.example: sold out when "Out of stock"` | no, alerts only | no |

Adding a platform is one file in [`src/shops/`](src/shops). The guide, with a worked example, is in
[docs/adapters.md](docs/adapters.md). Contributions welcome.

> [!NOTE]
> Use stargazer on shops whose terms allow automated checks, and keep the interval reasonable:
> every check is one request per watched product.

## Development

```sh
npm install
cp .dev.vars.example .dev.vars   # set ADMIN_PASSWORD, and optionally SHOP_URL / PRODUCTS
npm run dev                      # http://localhost:8787
npm run check                    # typecheck, formatting and tests
```

| Path | What lives there |
|---|---|
| [`src/monitor.ts`](src/monitor.ts) | The check loop: pure state in, state out, all I/O behind a `Context`. |
| [`src/shops/`](src/shops) | Shop adapters: everything that depends on how a shop is built. |
| [`src/notify.ts`](src/notify.ts) | The seven notification channels. |
| [`src/config.ts`](src/config.ts) | Every setting, defined once: dashboard and env resolution, validation. |
| [`src/index.ts`](src/index.ts) | The Worker, the Durable Object, sessions and routes. |
| [`src/userscript.ts`](src/userscript.ts) | The checkout userscript, generated per deployment. |
| [`src/ui.html`](src/ui.html) | The dashboard, one file. Its design is described in [DESIGN.md](DESIGN.md). |

The tests drive the real check loop against two in-memory shops (a Next.js storefront with a cart,
and one watched through a stock rule) and fake notification services.

## License

[MIT](LICENSE)
