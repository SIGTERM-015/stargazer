import type { Language } from "./config.ts";

export interface Messages {
  restockTitle: (name: string) => string;
  heldYours: (stock: number) => string;
  heldOwn: (stock: number) => string;
  notHeld: (stock: number, why: string) => string;
  reservedTitle: (name: string) => string;
  openProduct: string;
  releaseAndOpen: string;
  cookieTitle: string;
  cookieBody: string;
  outageTitle: string;
  outageBody: (error: string) => string;
  testTitle: string;
  testBody: string;
  paymentTitle: (name: string) => string;
  paymentBody: string;
  pay: string;
}

const en: Messages = {
  restockTitle: (name) => `${name} is back in stock!`,
  heldYours: (stock) =>
    `${stock} in stock. Reserved in your cart. Open the link to check out; with the stargazer userscript ` +
    "your cart and the checkout form fill themselves.",
  heldOwn: (stock) =>
    `${stock} in stock. Held in stargazer's cart because your cart cookie is missing or expired. ` +
    "The link releases the hold and opens the product: add it to your cart right away.",
  notHeld: (stock, why) => `${stock} in stock, but it could not be reserved (${why}). Hurry!`,
  reservedTitle: (name) => `Reserved: ${name}`,
  openProduct: "Open product",
  releaseAndOpen: "Release & open",
  cookieTitle: "stargazer: your cart cookie expired",
  cookieBody:
    "The shop no longer accepts your cart cookie, so reservations go to stargazer's own cart. " +
    "Paste a fresh __Host-cart_id in the dashboard.",
  outageTitle: "stargazer can't check the shop",
  outageBody: (error) => `Checks have been failing for over 15 minutes.\n${error}`,
  testTitle: "stargazer test",
  testBody: "Notifications from stargazer will reach you here.",
  paymentTitle: (name) => `Order placed: pay for ${name}`,
  paymentBody: "Your order is in. Open the payment page for the address and amount, and pay from your wallet.",
  pay: "Pay",
};

const es: Messages = {
  restockTitle: (name) => `¡${name} disponible!`,
  heldYours: (stock) =>
    `${stock} en stock. Reservado en tu carrito. Abre el enlace para comprarlo; con el userscript de stargazer ` +
    "el carrito y el formulario se rellenan solos.",
  heldOwn: (stock) =>
    `${stock} en stock. Reservado en el carrito de stargazer porque tu cookie del carrito falta o ha caducado. ` +
    "El enlace libera la reserva y abre el producto: añádelo al carrito en cuanto cargue.",
  notHeld: (stock, why) => `${stock} en stock, pero no se ha podido reservar (${why}). ¡Corre!`,
  reservedTitle: (name) => `Reservado: ${name}`,
  openProduct: "Abrir producto",
  releaseAndOpen: "Liberar y abrir",
  cookieTitle: "stargazer: tu cookie del carrito ha caducado",
  cookieBody:
    "La tienda ya no acepta tu cookie del carrito, así que las reservas van al carrito de stargazer. " +
    "Pega un __Host-cart_id nuevo en el panel.",
  outageTitle: "stargazer no puede comprobar la tienda",
  outageBody: (error) => `Las comprobaciones llevan más de 15 minutos fallando.\n${error}`,
  testTitle: "Prueba de stargazer",
  testBody: "Las notificaciones de stargazer te llegarán aquí.",
  paymentTitle: (name) => `Pedido hecho: paga ${name}`,
  paymentBody:
    "Tu pedido está hecho. Abre la página de pago para ver la dirección y el importe, y paga desde tu cartera.",
  pay: "Pagar",
};

export const messages: Record<Language, Messages> = { en, es };
