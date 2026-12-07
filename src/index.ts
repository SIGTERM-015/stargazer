import { DurableObject } from "cloudflare:workers";
import type { AdapterInfo, ChannelId, SettingsPatch, Status, TestResult } from "./api.ts";
import { type LoginResult, attemptLogin, createSerializer } from "./auth.ts";
import { CHANNELS, type Resolved, type Values, applyPatch, resolve } from "./config.ts";
import { messages } from "./messages.ts";
import {
  ClaimError,
  PauseError,
  setPause,
  type Context,
  type Handoff,
  type State,
  NotWatchedError,
  cartOrigins,
  cookieState,
  handoff,
  upgrade,
  openAlert,
  orderPlaced,
  productStatuses,
  rearm,
  releaseForClaim,
  tick,
} from "./monitor.ts";
import { userscript } from "./userscript.ts";
import { type EmailBinding, type Transport, sendOne } from "./notify.ts";
import { ADAPTERS, type Fetch, fetchPage, readCatalog } from "./shops/index.ts";
import UI from "./ui.html";

interface Env {
  STARGAZER: DurableObjectNamespace<Stargazer>;
  ADMIN_PASSWORD?: string;
  EMAIL?: EmailBinding;
  [key: string]: unknown;
}

const FETCH_TIMEOUT_MS = 15_000;
const SESSION_DAYS = 30;

const timedFetch: Fetch = (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Durable Object RPC only carries an Error's message across, so methods that can fail with an
// HTTP status return an Outcome instead of throwing.
type Outcome<T> = { ok: true; value: T } | { ok: false; status: number; error: string };

async function outcome<T>(fn: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    if (err instanceof HttpError) return { ok: false, status: err.status, error: err.message };
    throw err;
  }
}

function unwrap<T>(o: Outcome<T>): T {
  if (!o.ok) throw new HttpError(o.status, o.error);
  return o.value;
}

// One instance owns all state; mutations are serialized through an in-memory promise chain so
// checks, dashboard edits and alert links never interleave without holding blockConcurrencyWhile
// across long network I/O.
export class Stargazer extends DurableObject<Env> {
  private readonly serialize = createSerializer();
  // Logins only touch the failure counters, so they never wait behind a slow check.
  private readonly serializeLogin = createSerializer();

  private settings(): Promise<Values> {
    return this.ctx.storage.get<Values>("settings").then((v) => v ?? {});
  }

  private async resolved(): Promise<Resolved> {
    return resolve(this.env, await this.settings(), this.env.EMAIL !== undefined);
  }

  private transport(): Transport {
    return { fetch: timedFetch, email: this.env.EMAIL ?? null };
  }

  private async context(): Promise<Context | null> {
    const r = await this.resolved();
    if (!r.config) return null;
    return {
      config: r.config,
      values: r.values,
      channels: r.channels,
      transport: this.transport(),
      now: Date.now,
      randomId: () => crypto.randomUUID(),
      linkBase: (await this.ctx.storage.get<string>("linkBase")) ?? null,
      persist: async (state) => {
        await this.ctx.storage.put("state", state);
      },
    };
  }

  private mutate<T>(fn: (ctx: Context | null, state: State) => Promise<{ state: State; value: T }>): Promise<T> {
    return this.serialize(async () => {
      const ctx = await this.context();
      const prev = upgrade(await this.ctx.storage.get("state"));
      const { state, value } = await fn(ctx, prev);
      await this.ctx.storage.put("state", state);
      return value;
    });
  }

  private async schedule(delayMs?: number): Promise<void> {
    const r = await this.resolved();
    const now = Date.now();
    let next = now + (delayMs ?? (r.config?.intervalSeconds ?? 60) * 1000);
    const pause = upgrade(await this.ctx.storage.get("state")).pause;
    // While paused there is nothing to look at: sleep through it. Otherwise start a pause on time
    // rather than up to one interval late.
    if (pause && pause.from <= now && pause.until > now) next = pause.until;
    else if (pause && pause.from > now) next = Math.min(next, pause.from);
    await this.ctx.storage.setAlarm(next);
  }

  async alarm(): Promise<void> {
    // The next look is booked even when this one failed, so the loop never stops by itself.
    try {
      await this.check();
    } finally {
      await this.schedule();
    }
  }

  // Called hourly by the cron trigger: starts the loop after the first deploy without a visit,
  // and restarts it should the alarm ever be lost.
  async ensureScheduled(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) await this.schedule(1000);
  }

  async check(): Promise<void> {
    await this.mutate(async (ctx, prev) => {
      if (!ctx) return { state: prev, value: undefined };
      return { state: await tick(ctx, prev), value: undefined };
    });
  }

  /** The dashboard's status, also remembering the public origin it was opened at for alert links. */
  async dashboard(origin: string): Promise<Status> {
    if ((await this.ctx.storage.get<string>("linkBase")) !== origin) await this.ctx.storage.put("linkBase", origin);
    return this.status();
  }

  async status(): Promise<Status> {
    const r = await this.resolved();
    const state = upgrade(await this.ctx.storage.get("state"));
    const alarm = await this.ctx.storage.getAlarm();
    const config = r.config;
    return {
      now: Date.now(),
      pause:
        state.pause && state.pause.until > Date.now() ? { from: state.pause.from, until: state.pause.until } : null,
      problems: r.problems,
      intervalSeconds: r.config?.intervalSeconds ?? 60,
      lastCheckAt: state.lastCheckAt,
      nextCheckAt: alarm,
      lastError: state.lastError,
      cookie: cookieState(config, state),
      products: productStatuses(config, state),
      channels: CHANNELS.map((c) => ({ id: c.id, label: c.label, configured: r.channels.includes(c.id) })),
      fields: r.fields,
      events: state.events,
    };
  }

  updateSettings(patch: SettingsPatch): Promise<Outcome<Status>> {
    return outcome(() =>
      this.serialize(async () => {
        if (!patch || typeof patch.values !== "object" || patch.values === null)
          throw new HttpError(400, "expected {values}");
        for (const v of Object.values(patch.values)) {
          if (v !== null && typeof v !== "string") throw new HttpError(400, "setting values must be strings or null");
        }
        let next: Values;
        try {
          next = applyPatch(await this.settings(), patch.values);
        } catch (err) {
          throw new HttpError(400, (err as Error).message);
        }
        await this.ctx.storage.put("settings", next);
        await this.schedule(1000);
        return this.status();
      }),
    );
  }

  async checkNow(): Promise<Status> {
    await this.check();
    await this.schedule();
    return this.status();
  }

  async test(channel: ChannelId): Promise<TestResult> {
    const r = await this.resolved();
    if (!CHANNELS.some((c) => c.id === channel)) return { ok: false, error: `unknown channel ${channel}` };
    if (!r.channels.includes(channel)) return { ok: false, error: "fill in this channel's settings first" };
    const m = messages[r.config?.language ?? "en"];
    try {
      await sendOne(this.transport(), r.values, channel, { kind: "test", title: m.testTitle, message: m.testBody });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  catalog() {
    return outcome(async () => {
      const r = await this.resolved();
      const listing = r.config?.listingUrl ?? r.values.SHOP_URL;
      if (!listing) throw new HttpError(400, "set the shop URL first");
      let entries;
      try {
        entries = readCatalog(await fetchPage(timedFetch, listing));
      } catch (err) {
        throw new HttpError(502, (err as Error).message);
      }
      if (!entries) throw new HttpError(422, "no adapter can list the products on this page; add product URLs by hand");
      return entries;
    });
  }

  rearm(url: string): Promise<Outcome<Status>> {
    return outcome(async () => {
      await this.mutate(async (ctx, prev) => {
        if (!ctx) throw new HttpError(400, "stargazer is not configured yet");
        try {
          return { state: await rearm(ctx, prev, url), value: undefined };
        } catch (err) {
          if (err instanceof NotWatchedError) throw new HttpError(404, err.message);
          throw err;
        }
      });
      return this.status();
    });
  }

  // Calls from the checkout userscript, authorized by the claim in the alert link.
  private claim<T>(fn: (ctx: Context, prev: State) => Promise<{ state: State; value: T }>): Promise<Outcome<T>> {
    return outcome(() =>
      this.mutate(async (ctx, prev) => {
        if (!ctx) throw new HttpError(503, "stargazer is not configured");
        try {
          return await fn(ctx, prev);
        } catch (err) {
          if (err instanceof ClaimError) throw new HttpError(410, err.message);
          throw err;
        }
      }),
    );
  }

  handoff(claim: string): Promise<Outcome<Handoff>> {
    return this.claim((ctx, prev) => handoff(ctx, prev, claim));
  }

  releaseForClaim(claim: string): Promise<Outcome<null>> {
    return this.claim(async (ctx, prev) => ({ state: await releaseForClaim(ctx, prev, claim), value: null }));
  }

  orderPlaced(claim: string, paymentUrl: string): Promise<Outcome<null>> {
    return this.claim(async (ctx, prev) => ({ state: await orderPlaced(ctx, prev, claim, paymentUrl), value: null }));
  }

  async cartOrigins(): Promise<string[]> {
    return cartOrigins((await this.resolved()).config, upgrade(await this.ctx.storage.get("state")));
  }

  pause(window: { from: number | null; until: number } | null): Promise<Outcome<Status>> {
    return outcome(async () => {
      await this.mutate(async (ctx, prev) => {
        if (!ctx) throw new HttpError(400, "stargazer is not configured yet");
        try {
          return { state: await setPause(ctx, prev, window), value: undefined };
        } catch (err) {
          if (err instanceof PauseError) throw new HttpError(400, err.message);
          throw err;
        }
      });
      await this.schedule();
      return this.status();
    });
  }

  async openAlert(token: string): Promise<string | null> {
    return this.mutate(async (ctx, prev) => {
      if (!ctx) return { state: prev, value: null };
      const { state, url } = await openAlert(ctx, prev, token);
      return { state, value: url };
    });
  }

  /** Atomically checks rate limit per client, verifies ADMIN_PASSWORD, and records failures. */
  async login(given: string, client: string): Promise<LoginResult> {
    return this.serializeLogin(async () => {
      const password = this.env.ADMIN_PASSWORD;
      if (!password) return "wrong";
      const stored = (await this.ctx.storage.get<Record<string, number[]>>("loginFailuresByClient")) ?? {};
      const { result, failuresByClient } = await attemptLogin({
        given,
        password,
        client,
        now: Date.now(),
        failuresByClient: stored,
        compare: sameSecret,
      });
      await this.ctx.storage.put("loginFailuresByClient", failuresByClient);
      return result;
    });
  }
}

// --- sessions -------------------------------------------------------------------------------
// A session cookie is "<expiry>.<HMAC(expiry)>" keyed by ADMIN_PASSWORD, so changing the password
// signs everyone out. Over https (every deployment) it is a Secure __Host- cookie; plain http only
// happens under `wrangler dev`, where browsers refuse both.

const enc = new TextEncoder();
const b64url = (buf: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

const sessionCookie = (request: Request) => {
  const secure = new URL(request.url).protocol === "https:";
  return {
    name: secure ? "__Host-stargazer" : "stargazer",
    attrs: `Path=/; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`,
  };
};

async function hmac(password: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(`stargazer-session:${password}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return b64url(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}

async function sameSecret(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(da, db);
}

async function newSession(request: Request, password: string): Promise<string> {
  const { name, attrs } = sessionCookie(request);
  const exp = String(Date.now() + SESSION_DAYS * 86_400_000);
  return `${name}=${exp}.${await hmac(password, exp)}; Max-Age=${SESSION_DAYS * 86_400}; ${attrs}`;
}

function endSession(request: Request): string {
  const { name, attrs } = sessionCookie(request);
  return `${name}=; Max-Age=0; ${attrs}`;
}

async function hasSession(request: Request, password: string): Promise<boolean> {
  const { name } = sessionCookie(request);
  const value = (request.headers.get("Cookie") ?? "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`))?.[1];
  if (!value) return false;
  const [exp, sig] = value.split(".");
  if (!exp || !sig || !(Number(exp) > Date.now())) return false;
  return sameSecret(sig, await hmac(password, exp));
}

// --- HTTP -----------------------------------------------------------------------------------

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    ...init,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...init.headers },
  });

const CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; " +
  "font-src https://fonts.gstatic.com; img-src https: data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

const page = (html: string) =>
  new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": CSP,
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });

const SETUP_PAGE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>stargazer</title>
<body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0d1f;color:#ece6d8;font:16px system-ui,sans-serif">
<main style="max-width:34rem;padding:2rem"><h1 style="font-weight:400;letter-spacing:.3em">stargazer</h1>
<p>Set an <code>ADMIN_PASSWORD</code> secret to open the dashboard:</p>
<pre style="background:#15133a;padding:1rem;border-radius:8px">npx wrangler secret put ADMIN_PASSWORD</pre>
<p>or in the Cloudflare dashboard: Workers &amp; Pages → this Worker → Settings → Variables and Secrets.</p></main>`;

async function readJson<T>(request: Request): Promise<T> {
  try {
    return (await request.json()) as T;
  } catch {
    throw new HttpError(400, "invalid JSON body");
  }
}

async function api(request: Request, env: Env, stub: DurableObjectStub<Stargazer>, path: string): Promise<Response> {
  const password = env.ADMIN_PASSWORD;
  if (!password) throw new HttpError(503, "ADMIN_PASSWORD is not set");
  if (request.method !== "GET") {
    // Session cookies are SameSite=Strict; this also refuses cross-site form posts outright.
    const origin = request.headers.get("Origin");
    if (origin !== null && origin !== new URL(request.url).origin) throw new HttpError(403, "cross-origin request");
  }

  if (path === "/api/login" && request.method === "POST") {
    const { password: given } = await readJson<{ password?: unknown }>(request);
    const client = request.headers.get("CF-Connecting-IP") ?? "unknown";
    const result = await stub.login(typeof given === "string" ? given : "", client);
    if (result === "locked") throw new HttpError(429, "too many failed logins; try again in 15 minutes");
    if (result === "wrong") throw new HttpError(401, "wrong password");
    return new Response(null, { status: 204, headers: { "Set-Cookie": await newSession(request, password) } });
  }
  if (path === "/api/logout" && request.method === "POST") {
    return new Response(null, { status: 204, headers: { "Set-Cookie": endSession(request) } });
  }
  if (!(await hasSession(request, password))) throw new HttpError(401, "sign in first");

  const route = `${request.method} ${path}`;
  switch (route) {
    case "GET /api/status":
      return json(await stub.dashboard(new URL(request.url).origin));
    case "GET /api/catalog":
      return json(unwrap(await stub.catalog()));
    case "GET /api/adapters":
      return json(ADAPTERS.map((a): AdapterInfo => ({ id: a.id, label: a.label, reserves: a.cart !== undefined })));
    case "POST /api/products/reset": {
      const { url } = await readJson<{ url?: unknown }>(request);
      if (typeof url !== "string") throw new HttpError(400, "expected {url}");
      return json(unwrap(await stub.rearm(url)));
    }
    case "PUT /api/settings":
      return json(unwrap(await stub.updateSettings(await readJson<SettingsPatch>(request))));
    case "POST /api/check":
      return json(await stub.checkNow());
    case "PUT /api/pause": {
      const { from, until } = await readJson<{ from?: unknown; until?: unknown }>(request);
      if (typeof until !== "number" || (from != null && typeof from !== "number")) {
        throw new HttpError(400, "expected {from: number | null, until: number} in epoch ms");
      }
      return json(unwrap(await stub.pause({ from: (from as number | null | undefined) ?? null, until })));
    }
    case "DELETE /api/pause":
      return json(unwrap(await stub.pause(null)));
    case "POST /api/test": {
      const { channel } = await readJson<{ channel?: ChannelId }>(request);
      return json(await stub.test(channel as ChannelId));
    }
  }
  throw new HttpError(404, "not found");
}

// The userscript calls these with GM_xmlhttpRequest, which ignores CORS, so they need no CORS
// headers; the claim id (random, one hour) is the credential.
async function handoffRoute(request: Request, stub: DurableObjectStub<Stargazer>, path: string): Promise<Response> {
  const m = path.match(/^\/handoff\/([0-9a-f-]{36})(?:\/(release|order))?$/);
  if (!m || request.method !== "POST") throw new HttpError(404, "not found");
  const [, claim, action] = m;
  if (!action) return json(unwrap(await stub.handoff(claim)));
  if (action === "release") unwrap(await stub.releaseForClaim(claim));
  else {
    const { checkoutUrl } = await readJson<{ checkoutUrl?: unknown }>(request);
    if (typeof checkoutUrl !== "string") throw new HttpError(400, "expected {checkoutUrl}");
    unwrap(await stub.orderPlaced(claim, checkoutUrl));
  }
  return new Response(null, { status: 204 });
}

async function userscriptRoute(request: Request, env: Env, stub: DurableObjectStub<Stargazer>): Promise<Response> {
  if (!env.ADMIN_PASSWORD || !(await hasSession(request, env.ADMIN_PASSWORD))) {
    throw new HttpError(401, "sign in to the dashboard first, then install the userscript from there");
  }
  const shops = await stub.cartOrigins();
  if (shops.length === 0) {
    throw new HttpError(
      400,
      "none of the watched shops takes reservations, so there is nothing for the userscript to do",
    );
  }
  return new Response(userscript({ worker: new URL(request.url).origin, shops }), {
    headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" },
  });
}

const stubOf = (env: Env) => env.STARGAZER.get(env.STARGAZER.idFromName("stargazer"));

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const stub = stubOf(env);
    try {
      if (url.pathname.startsWith("/api/")) return await api(request, env, stub, url.pathname);
      if (url.pathname.startsWith("/handoff/")) return await handoffRoute(request, stub, url.pathname);
      if (request.method === "GET" && url.pathname === "/stargazer.user.js") {
        return await userscriptRoute(request, env, stub);
      }
      if (request.method === "GET" && url.pathname === "/") return page(env.ADMIN_PASSWORD ? UI : SETUP_PAGE);
      const go = url.pathname.match(/^\/go\/([0-9a-f-]{36})$/);
      if (request.method === "GET" && go) {
        const target = await stub.openAlert(go[1]);
        return target ? Response.redirect(target, 302) : new Response("stargazer is not configured", { status: 404 });
      }
      return new Response("not found", { status: 404 });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof HttpError) return json({ error: message }, { status: err.status });
      console.error(JSON.stringify({ event: "request_failed", path: url.pathname, message }));
      return json({ error: message }, { status: 500 });
    }
  },

  async scheduled(_controller, env) {
    await stubOf(env).ensureScheduled();
  },
} satisfies ExportedHandler<Env>;
