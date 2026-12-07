# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

One person running their own stargazer instance: someone waiting for a specific product that sells
out fast on a small online shop, who wants it held for them the moment it is back and to be woken up
for it. They configure it at a desk (shop, products, notification channels) and check it from a phone,
often in a hurry, right after an alert fires and sometimes at night.

## Product Purpose

Watch chosen products on a shop, reserve a unit in the cart the instant stock appears, and alert the
owner loudly enough to act before it sells out again. Success is: the owner opens the alert, the item
is already in their cart, and they check out.

## Positioning

It does not only notify, it holds the item: the reservation is made through the shop's own cart (the
owner's cart when their cookie is set, otherwise stargazer's own cart, released by the alert link) and
renewed until the owner acts.

## Operating Context

- Runs as a single Cloudflare Worker with a Durable Object; checks every 15 s to 5 min.
- The dashboard is the Worker's root URL, behind one password. Alert links (`/go/<token>`) open
  without signing in.
- Notifications: Pushover, ntfy, Telegram, Discord, Gotify, webhook, email (Cloudflare Email Service).
- Settings can come from the dashboard or from Worker variables/secrets; the dashboard wins.
- Supported shops: Next.js App Router storefronts that reserve stock through a `writeCartLine` server
  action and a `__Host-cart_id` cookie.

## Capabilities and Constraints

- JSON API contract in `src/api.ts`; the dashboard is one self-contained HTML file (`src/ui.html`), no
  build step, served under a strict CSP (inline script/style, Google Fonts only).
- States per product: watching, alerted (with or without a hold, in the owner's or stargazer's cart),
  handed off. Cookie states: unset, unchecked, valid, expired.
- Notification language: English or Spanish. Dashboard copy is English.

## Brand Commitments

- Name: stargazer, lowercase.
- The README banner (`assets/banner.png`) is the identity anchor: night sky, one thin gold
  constellation converging on a bright star, a light serif wordmark (Cormorant Garamond) with wide
  letter-spacing. The owner asked to keep the dashboard in the same air as the banner.
- The owner rejected the first dashboard as generic: cards everywhere, a costume "cosmic" theme
  (indigo gradient, sprinkled stars, gold), filler copy, and no character of its own.

## Evidence on Hand

- `assets/banner.png`, `assets/social-preview.png` (and their HTML sources).
- No users, testimonials or metrics; do not invent any.

## Product Principles

1. The moment of restock is the product: everything else on screen is secondary to "is something
   held for me, where, and for how long".
2. Say exactly what is happening, in plain words; no filler.
3. Configuration is occasional; make it complete but quiet.
4. Never surprise the owner's real cart.
