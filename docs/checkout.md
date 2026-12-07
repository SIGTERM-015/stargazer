# Checkout userscript

<p align="center">
  <img src="../assets/checkout-flow.png" alt="From restock to paid: stargazer reserves it, the userscript fills the checkout, you solve the CAPTCHA and pay, the payment link reaches your phone" width="100%">
</p>

Restocks of scarce products sell out in minutes. stargazer already holds the item for you; the
userscript removes the rest of the busywork between the alert and the payment.

It is **optional**, and works with shops whose adapter takes reservations (today, `next-cart`; see
[Shops and adapters](adapters.md)). Without it, or for other shops, the alert link simply opens the
product page.

## What it does

1. **You tap the alert.** The link (`/go/<token>`) marks the alert as handled and redirects to the
   product page with a one-hour claim in the URL fragment: `…/product#stargazer=<claim>`. Browsers
   never send the fragment to the shop.
2. **It fills your cart.** The userscript sees the claim, asks your Worker what to buy, and reserves
   it in **this** browser's cart with the shop's own add-to-cart call, mirroring the item into the
   shop's local cart so the page shows it straight away.
   If the hold sits in the cart of a different browser (the one whose cookie stargazer has), it
   asks the Worker to free it first and takes it over. That is how a phone can buy what stargazer
   reserved with your desktop's cookie.
3. **It fills the checkout.** Email, name, address, city, postal code, country, phone and tax ID
   come from the dashboard; the terms box gets ticked. Fields you left empty are left alone, and if
   you saved no details at all it stops at the cart.
4. **You solve the CAPTCHA and pay.** The script never touches the CAPTCHA and never submits the
   form. The shop protects its checkout from bots on purpose, and stargazer respects that.
5. **The payment link reaches your phone.** When the shop accepts the order and answers with its
   payment page, the script sends that URL to your Worker, which forwards it to every channel as
   "Order placed: pay for …". Open it from the notification and pay from your wallet.

## Install

1. Install a userscript manager:
   - **Desktop:** [Tampermonkey](https://www.tampermonkey.net/) or
     [Violentmonkey](https://violentmonkey.github.io/) in Chrome, Firefox, Edge or Safari.
   - **Android:** Firefox with Tampermonkey or Violentmonkey. Chrome for Android has no extensions.
   - **iOS:** Safari with the [Userscripts](https://apps.apple.com/app/userscripts/id1463298887) app.
2. Sign in to your stargazer dashboard and open **Shop → Checkout**.
3. Click **stargazer userscript**. Your manager shows the install page; accept it.
4. Optionally fill in your shipping details on the same page and press **Save checkout details**.

The script is generated for your deployment: it only runs on the domains of your watched shops that
take reservations (`@match`) and may only talk to your Worker (`@connect`). Add such a shop later
and reinstall it from the same link. Installing it requires a dashboard session.

## Shipping details

| Setting | Variable | Notes |
|---|---|---|
| Email | `CHECKOUT_EMAIL` | Leave empty if you sign in to the shop; it fills in your email itself. |
| Full name | `CHECKOUT_FULL_NAME` | |
| Address | `CHECKOUT_ADDRESS_LINE1`, `CHECKOUT_ADDRESS_LINE2` | |
| City | `CHECKOUT_CITY` | |
| Postal code | `CHECKOUT_POSTAL_CODE` | |
| Country | `CHECKOUT_COUNTRY` | Two-letter code, e.g. `ES`. |
| Phone | `CHECKOUT_PHONE` | |
| Tax ID | `CHECKOUT_TAX_ID` | Only where the shop asks for one (NIF/DNI in Spain). |

Like every other setting they can come from the dashboard or from Worker variables. They are stored
in your Worker's Durable Object and only handed to a browser that holds a valid claim, which in turn
only exists right after you open an alert link.

## Security notes

- **Claims** are random UUIDs that live for one hour and are spent once the order is reported.
  Anyone holding one could read your shipping details or the product, so do not share alert links.
- **The fragment stays local.** The claim travels after `#`, which browsers do not send to servers,
  so the shop never sees it. The userscript removes it from the address bar right away.
- **Payment links** must be `https://` URLs; anything else is refused.
- **No form submission, no CAPTCHA solving.** The userscript only types into fields and clicks the
  terms checkbox. Placing the order is always your action.

## Troubleshooting

- **The banner says "this alert link has expired".** Claims last an hour and are single use; open
  the product and add it to your cart by hand.
- **"The shop would not reserve it (INSUFFICIENT_STOCK)".** It sold out between the alert and your
  tap, or someone else's reservation holds the last unit.
- **The form is empty.** Check that the details are saved under **Shop → Checkout**, and that the
  userscript is enabled for the shop's domain.
- **No payment notification.** The script reports the order only when the shop answers with its
  payment page in the same tab. If the shop changes how its checkout answers, open an issue.
