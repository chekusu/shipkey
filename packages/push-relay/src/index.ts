// shipkey push relay: pushes for the published shipkey app on behalf of self-hosted nodes (packages/node).
//
// Apple's push key belongs to whoever publishes an app build, so a node someone runs at home cannot notify the app
// from the App Store itself. The relay holds that key and nothing else:
//
//   POST /v1/register  {"token", "bundleId", "environment"}  the app: its APNs device token -> an opaque ticket
//   POST /v1/push      {"ticket", "kind", "collapse", "urgent"}  a node: notify the device behind that ticket
//   GET  /healthz
//
// - A ticket is the device token sealed with the relay's own key (AES-GCM): the node keeps the ticket and never
//   learns the token; nobody without a ticket can address a device; a ticket cannot be forged or altered.
// - A push says only "grant" or "deploy", whether it is urgent, and a hash to fold repeats together. The relay never
//   learns the environment, the agent, the note, the check code or which node sent it, and it stores nothing.
// - The notification is generic ("A request is waiting"); the app reads what waits from the node itself, over the
//   tailnet, when the owner opens it.
// - Pushes are limited per ticket, registrations per client address.

export interface Env {
  APNS_KEY?: string;        // secret: Apple's .p8 (PKCS#8 PEM)
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  TICKET_KEY?: string;      // secret: 32 random bytes, base64url; changing it voids every ticket (apps register again)
  BUNDLE_IDS?: string | string[];
  RATE_LIMITER?: { limit(options: { key: string }): Promise<{ success: boolean }> };
  APNS_HOST?: string;       // tests
}

const TICKET_PREFIX = "tk1.";
const MAX_BODY = 4096;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function fromB64url(text: string): Uint8Array {
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4)), (c) => c.charCodeAt(0));
}

function list(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  const text = String(value ?? "").trim();
  if (text.startsWith("[")) { try { return list(JSON.parse(text)); } catch { return []; } }
  return text ? text.split(",").map((item) => item.trim()) : [];
}

const ticketKeys = new Map<string, Promise<CryptoKey>>();
function ticketKey(env: Env): Promise<CryptoKey> | null {
  const raw = env.TICKET_KEY;
  if (!raw) return null;
  let key = ticketKeys.get(raw);
  if (!key) {
    const bytes = fromB64url(raw);
    if (bytes.length !== 32) return null;
    key = crypto.subtle.importKey("raw", bytes, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
    ticketKeys.set(raw, key);
  }
  return key;
}

interface Sealed { t: string; b: string; e: "production" | "development" }
const AAD = new TextEncoder().encode("shipkey-push-ticket:v1");

export async function sealTicket(key: CryptoKey, value: Sealed): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const box = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: AAD }, key, new TextEncoder().encode(JSON.stringify(value))));
  const out = new Uint8Array(12 + box.length);
  out.set(iv);
  out.set(box, 12);
  return TICKET_PREFIX + b64url(out);
}

export async function openTicket(key: CryptoKey, ticket: string): Promise<Sealed | null> {
  if (!ticket.startsWith(TICKET_PREFIX) || ticket.length > 1024) return null;
  try {
    const bytes = fromB64url(ticket.slice(TICKET_PREFIX.length));
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData: AAD }, key, bytes.subarray(12));
    const value = JSON.parse(new TextDecoder().decode(plain));
    return typeof value?.t === "string" && typeof value?.b === "string" ? value : null;
  } catch {
    return null;
  }
}

let providerToken: { token: string; at: number; id: string } | null = null;
async function apnsToken(env: Env, now: number): Promise<string> {
  if (providerToken && providerToken.id === env.APNS_KEY_ID && now - providerToken.at < 40 * 60_000) return providerToken.token;
  const der = fromB64url(env.APNS_KEY!.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "").replace(/\+/g, "-").replace(/\//g, "_"));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const part = (value: unknown) => b64url(new TextEncoder().encode(JSON.stringify(value)));
  const head = `${part({ alg: "ES256", kid: env.APNS_KEY_ID })}.${part({ iss: env.APNS_TEAM_ID, iat: Math.floor(now / 1000) })}`;
  const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(head)));
  providerToken = { token: `${head}.${b64url(signature)}`, at: now, id: env.APNS_KEY_ID! };
  return providerToken.token;
}

// What the phone shows: words the app has, in the phone's language; nothing from the request.
export function relayPayload(kind: "grant" | "deploy", urgent: boolean) {
  return {
    aps: {
      alert: { "title-loc-key": kind === "deploy" ? "push.relay.deploy.title" : "push.relay.grant.title", "loc-key": "push.relay.body" },
      sound: "default",
      "thread-id": kind,
      ...(urgent ? { "interruption-level": "time-sensitive" } : {})
    },
    shipkey: { kind, relay: true }
  };
}

async function body(request: Request): Promise<any> {
  const text = await request.text();
  if (text.length > MAX_BODY) return null;
  try { return JSON.parse(text); } catch { return null; }
}

async function limited(env: Env, key: string): Promise<boolean> {
  if (!env.RATE_LIMITER) return false;
  return !(await env.RATE_LIMITER.limit({ key })).success;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/healthz")) return json(200, { ok: true, service: "shipkey-push-relay" });
    if (request.method !== "POST") return json(404, { error: "not_found" });
    const key = ticketKey(env);
    if (!key || !env.APNS_KEY || !env.APNS_KEY_ID || !env.APNS_TEAM_ID) return json(503, { error: "relay_not_configured" });

    if (url.pathname === "/v1/register") {
      if (await limited(env, `register:${request.headers.get("cf-connecting-ip") ?? "unknown"}`)) return json(429, { error: "rate_limited" });
      const input = await body(request);
      const token = String(input?.token ?? "").toLowerCase();
      const bundle = String(input?.bundleId ?? "");
      if (!/^[0-9a-f]{64,200}$/.test(token)) return json(400, { error: "token_invalid" });
      if (!list(env.BUNDLE_IDS).includes(bundle)) return json(403, { error: "app_not_served" });
      const ticket = await sealTicket(await key, { t: token, b: bundle, e: input?.environment === "development" ? "development" : "production" });
      return json(200, { ticket });
    }

    if (url.pathname === "/v1/push") {
      const input = await body(request);
      const ticket = String(input?.ticket ?? "");
      const kind = input?.kind === "deploy" ? "deploy" : input?.kind === "grant" ? "grant" : null;
      const collapse = String(input?.collapse ?? "");
      if (!kind || !/^[A-Za-z0-9_-]{1,64}$/.test(collapse)) return json(400, { error: "push_invalid" });
      const sealed = await openTicket(await key, ticket);
      if (!sealed || !list(env.BUNDLE_IDS).includes(sealed.b)) return json(410, { error: "ticket_unknown" });
      if (await limited(env, `push:${ticket.slice(-32)}`)) return json(429, { error: "rate_limited" });
      const now = Date.now();
      const host = env.APNS_HOST ?? (sealed.e === "development" ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com");
      const res = await fetch(`${host}/3/device/${sealed.t}`, {
        method: "POST",
        headers: {
          authorization: `bearer ${await apnsToken(env, now)}`,
          "apns-topic": sealed.b,
          "apns-push-type": "alert",
          "apns-priority": "10",
          "apns-expiration": String(Math.floor(now / 1000) + (input?.urgent ? 3600 : 86_400)),
          "apns-collapse-id": collapse,
          "content-type": "application/json"
        },
        body: JSON.stringify(relayPayload(kind, Boolean(input?.urgent))),
        signal: AbortSignal.timeout(10_000)
      }).catch(() => null);
      if (!res) return json(502, { error: "apns_unreachable" });
      if (res.status === 410 || (res.status === 400 && /BadDeviceToken|DeviceTokenNotForTopic/.test(await res.clone().text()))) return json(410, { error: "ticket_unknown" });
      // One line, without the token or the ticket.
      console.log(JSON.stringify({ event: "push", kind, status: res.status }));
      return res.ok ? json(200, { sent: true }) : json(502, { error: "apns_refused", status: res.status });
    }
    return json(404, { error: "not_found" });
  }
};
