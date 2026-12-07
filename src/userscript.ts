// The optional checkout userscript (Tampermonkey, Violentmonkey, Firefox for Android…).
//
// The shop keeps its cart in the browser and protects checkout with a CAPTCHA, so the last mile
// has to happen in the user's own browser. Opened from an alert link (…#stargazer=<claim>), the
// script asks this Worker what to buy, reserves it in this browser's cart, fills the checkout
// form with the details from the dashboard and ticks the terms box. The user solves the CAPTCHA
// and presses pay; when the shop answers with its payment page, the script hands that URL back so
// every notification channel gets it. It never submits the form or touches the CAPTCHA.

const SCRIPT = String.raw`
(() => {
  "use strict";
  const KEY = "stargazer-checkout";
  const DONE = "stargazer-checkout-done";

  // Everything that touches the shop's page runs in the page itself (its CSP allows inline
  // scripts), so requests carry the shop's origin and cookies in every browser and manager.
  function inPage(fn, arg) {
    return new Promise((resolve, reject) => {
      const id = "stargazer-" + Math.random().toString(36).slice(2);
      addEventListener(id, function on(e) {
        removeEventListener(id, on);
        const r = JSON.parse(e.detail);
        r.ok ? resolve(r.value) : reject(new Error(r.error));
      });
      const s = document.createElement("script");
      s.textContent = "(" + fn + ")(" + JSON.stringify(arg) + ").then(" +
        "(value) => ({ ok: true, value }), (err) => ({ ok: false, error: String(err && err.message || err) }))" +
        ".then((r) => dispatchEvent(new CustomEvent(" + JSON.stringify(id) + ", { detail: JSON.stringify(r) })));";
      document.documentElement.append(s);
      s.remove();
    });
  }

  function worker(path, body) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: "POST",
        url: WORKER + path,
        headers: { "Content-Type": "application/json" },
        data: JSON.stringify(body || {}),
        onload: (r) => {
          if (r.status >= 200 && r.status < 300) return resolve(r.responseText ? JSON.parse(r.responseText) : null);
          let msg = "stargazer answered HTTP " + r.status;
          try { msg = JSON.parse(r.responseText).error || msg; } catch {}
          reject(new Error(msg));
        },
        onerror: () => reject(new Error("could not reach stargazer")),
      });
    });
  }

  function banner(text, kind) {
    let el = document.getElementById("stargazer-banner");
    if (!el) {
      el = document.createElement("div");
      el.id = "stargazer-banner";
      el.setAttribute("role", "status");
      el.style.cssText = "position:fixed;left:12px;right:12px;bottom:12px;z-index:2147483647;max-width:560px;margin:0 auto;" +
        "padding:12px 16px;border-radius:6px;font:500 14px/1.4 system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.3)";
      document.body.append(el);
    }
    el.style.background = kind === "error" ? "#A63D2F" : "#1F2A4A";
    el.style.color = "#F4EEDF";
    el.textContent = "stargazer · " + text;
  }

  // Runs in the page: reserves the product in this browser's cart and mirrors it into the shop's
  // own cart storage, exactly as its "Add to cart" button does.
  async function addToCart(h) {
    const res = await fetch(h.productUrl, {
      method: "POST",
      headers: { Accept: "text/x-component", "Content-Type": "text/plain;charset=UTF-8", "Next-Action": h.actionId },
      body: JSON.stringify([{ productId: h.product.productId, quantity: h.quantity }]),
    });
    if (!res.ok) throw new Error("the shop answered HTTP " + res.status);
    const row = (await res.text()).match(/^1:(\{.*\})$/m);
    if (!row) throw new Error("unexpected answer from the shop");
    const result = JSON.parse(row[1]);
    if (!result.ok || !result.line) return { error: result.ok ? "INSUFFICIENT_STOCK" : result.error };
    const line = result.line;
    let cart = { items: [] };
    try { cart = JSON.parse(localStorage.getItem("cart")) || cart; } catch {}
    const item = Object.assign({}, h.product, { quantity: line.quantity, maxStock: line.maxStock });
    if (item.imagePath == null) delete item.imagePath;
    if (line.expiresAt != null) item.reservedUntil = line.expiresAt;
    const items = (Array.isArray(cart.items) ? cart.items : []).filter((i) => i.productId !== item.productId);
    localStorage.setItem("cart", JSON.stringify({ items: items.concat(item), updatedAt: Date.now() }));
    return { quantity: line.quantity };
  }

  // Runs in the page: fills the checkout form the way typing would, so React sees every value.
  async function fill(d) {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    let form = null;
    for (let i = 0; i < 100 && !form; i++) {
      form = document.querySelector("form input[name=email]")?.form ?? null;
      if (!form) await sleep(100);
    }
    if (!form) throw new Error("the checkout form did not show up (is the cart empty?)");
    const set = (name, value) => {
      const el = form.elements.namedItem(name);
      if (!el || value == null || value === "") return;
      if (name === "email" && el.value) return; // signed in: the shop already knows
      const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    };
    if (d) {
      set("email", d.email);
      set("shippingCountry", d.country);
      await sleep(150); // the tax ID field appears for some countries
      set("shippingFullName", d.fullName);
      set("shippingLine1", d.line1);
      set("shippingLine2", d.line2);
      set("shippingCity", d.city);
      set("shippingPostalCode", d.postalCode);
      set("shippingPhone", d.phone);
      set("shippingTaxId", d.taxId);
      const terms = form.elements.namedItem("termsAccepted");
      if (terms && !terms.checked) terms.click();
    }
    const submit = form.querySelector("button[type=submit]");
    (submit || form).scrollIntoView({ block: "center" });
    return null;
  }

  // Runs in the page: watches the checkout answer for the payment page the shop redirects to.
  async function watchOrder(eventName) {
    const original = window.fetch;
    window.fetch = async function (...args) {
      const res = await original.apply(this, args);
      try {
        const init = args[1] || {};
        const action = init.headers && (init.headers["Next-Action"] || init.headers["next-action"] ||
          (init.headers.get && init.headers.get("Next-Action")));
        if (action && init.method === "POST") {
          res.clone().text().then((body) => {
            const m = body.match(/"success":true[^\n]*?"checkoutUrl":"([^"]+)"/) ||
              body.match(/"checkoutUrl":"([^"]+)"[^\n]*?"success":true/);
            if (m) dispatchEvent(new CustomEvent(eventName, { detail: JSON.parse('"' + m[1] + '"') }));
          });
        }
      } catch {}
      return res;
    };
    return null;
  }

  async function onProductPage(claim) {
    banner("putting it in your cart…");
    const h = await worker("/handoff/" + claim);
    let added = await inPage(addToCart, h);
    if (added.error && h.heldInYourCart) {
      // Another browser holds it in your cart (the one whose cookie stargazer has): move it here.
      await worker("/handoff/" + claim + "/release");
      added = await inPage(addToCart, h);
    }
    if (added.error) throw new Error("the shop would not reserve it (" + added.error + ")");
    sessionStorage.setItem(KEY, JSON.stringify({ claim, details: h.details }));
    location.assign(h.checkoutUrl);
  }

  async function onCheckoutPage(pending) {
    const eventName = "stargazer-order-" + Math.random().toString(36).slice(2);
    addEventListener(eventName, (e) => {
      sessionStorage.removeItem(KEY);
      sessionStorage.setItem(DONE, "1");
      worker("/handoff/" + pending.claim + "/order", { checkoutUrl: e.detail }).catch(() => {});
    });
    await inPage(watchOrder, eventName);
    await inPage(fill, pending.details);
    banner(pending.details
      ? "your details are in. Check them, solve the CAPTCHA and pay; the payment link will reach your phone too."
      : "it is in your cart. Fill in the form, solve the CAPTCHA and pay; the payment link will reach your phone too.");
  }

  async function main() {
    const claim = (location.hash.match(/(?:^#|&)stargazer=([0-9a-f-]{36})/) || [])[1];
    if (claim) {
      history.replaceState(history.state, "", location.pathname + location.search);
      return onProductPage(claim);
    }
    const pending = JSON.parse(sessionStorage.getItem(KEY) || "null");
    if (pending && /\/checkout\/?$/.test(location.pathname)) return onCheckoutPage(pending);
  }

  const start = () => main().catch((err) => banner(err.message + ". Carry on by hand.", "error"));
  document.readyState === "loading" ? addEventListener("DOMContentLoaded", start) : start();
})();
`;

/** The userscript for one deployment: this Worker and the watched shops that take reservations. */
export function userscript(o: { worker: string; shops: string[] }): string {
  const worker = new URL(o.worker);
  const header = [
    "// ==UserScript==",
    "// @name         stargazer checkout",
    `// @namespace    ${worker.origin}`,
    "// @version      1",
    "// @description  Opens stargazer alert links straight into a filled-in checkout: you solve the CAPTCHA and pay.",
    ...o.shops.map((shop) => `// @match        ${new URL(shop).origin}/*`),
    "// @grant        GM_xmlhttpRequest",
    `// @connect      ${worker.hostname}`,
    "// @run-at       document-idle",
    "// @noframes",
    "// ==/UserScript==",
  ].join("\n");
  return `${header}\n\nconst WORKER = ${JSON.stringify(worker.origin)};\n${SCRIPT}`;
}
