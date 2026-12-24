// shipkey gateway: a Cloudflare Worker that lets cloud coding agents call model and media APIs without ever
// holding the API keys. It runs at the Cloudflare location nearest the agent.
//
//   agent ──(grant token as its "API key")──▶ gateway ──(real key)──▶ provider
//
// The grant token is short-lived, signed by the issuer after its owner approved it with a passkey, and lists the
// providers it may call. The real keys are Worker secrets. See README.md.
import { coolDown, coolingUntil, parsePools, poolFor, rankMembers, readVerdict, verifyPoolDocument, type Pool, type PoolMember, type Pools, type PoolStore } from "./pools";
import { configuredRoutes, ruleAllows, type Provider, type Routes } from "./providers";
import { providerJwt } from "./jwt";
import { isRevoked, type RevocationSources, type RevocationStore } from "./revocations";
import { looksLikeGrantToken, parseKeyRules, verifyGrantToken, type GrantClaims, type KeyRule } from "./token";
import { isUpgrade, offeredProtocols, relay, runtime, type Socket } from "./websocket";

export interface Env {
  // JSON list (or comma separated) of base64url raw Ed25519 public keys; an entry may be a key rule instead, with what
  // that key may sign: {"key", "gidPrefix", "maxSeconds", "providers", "audience"} (README.md, "Trusted keys")
  GRANT_PUBLIC_KEYS: string | unknown[];
  REVOCATION_URL?: string;     // where the issuer publishes revoked grant ids
  REVOCATIONS?: RevocationStore;   // optional KV binding the signers also write their revoked ids to (README.md)
  REVOCATION_STORE_KEYS?: string | string[];   // the store's keys, one per signer (JSON list or comma separated); default "revoked"
  REVOCATION_STORE_MAX_AGE_SECONDS?: string;   // a store entry not rewritten for this long is not relied on; default a day
  PROVIDERS?: string | Record<string, unknown>;   // which routes this deployment serves (README.md), as JSON text or a JSON var; unset: every preset
  GRANT_AUDIENCE?: string;     // when set, a token must name this audience ("aud")
  RENEW_HINT?: string;         // added to the "token invalid" answer: how this deployment's agents renew a token
  REVOCATION_MAX_STALE_SECONDS?: string;   // how long the last revocation list is trusted when the issuer is unreachable
  WS_RECHECK_SECONDS?: string;             // how often an open WebSocket's grant is checked against the revocation list (default 120; 0: never)
  // Optional Workers Analytics Engine dataset: one data point per forwarded call, indexed by grant id, for usage
  // reports and budget alerts (README.md, "Usage").
  USAGE?: { writeDataPoint(point: { indexes?: string[]; blobs?: string[]; doubles?: number[] }): void };
  RATE_LIMITER?: { limit(options: { key: string }): Promise<{ success: boolean }> };   // optional rate limit binding
  // Key pools (README.md, "Key pools"): the deployment's own POOLS (JSON), or a document a provisioner signs into a KV
  // store. With POOL_STORE set, only the signed document counts.
  POOLS?: string | Record<string, unknown>;
  POOL_STORE?: PoolStore;
  POOL_STORE_KEY?: string;                  // default "pools"
  POOL_PUBLIC_KEYS?: string | string[];     // the keys that may sign the stored document (JSON list or comma separated)
  POOL_RETRY_MAX_BYTES?: string;            // the largest request body kept to try a second key with (default 2 MiB)
  [secret: string]: unknown;   // provider keys, by name (OPENAI_API_KEY, …)
}

// A deployment's routes, parsed once per isolate and configuration.
let routesCache: { raw: string; routes: Routes } | null = null;
export function routesOf(env: Env): Routes {
  const raw = typeof env.PROVIDERS === "string" ? env.PROVIDERS : env.PROVIDERS ? JSON.stringify(env.PROVIDERS) : "";
  if (!routesCache || routesCache.raw !== raw) routesCache = { raw, routes: configuredRoutes(raw) };
  return routesCache.routes;
}

// Request headers never passed on: hop-by-hop, Cloudflare's own, and anything that says who or where the agent is.
const DROP_HEADERS = new Set([
  "host", "connection", "keep-alive", "proxy-authorization", "proxy-authenticate", "te", "trailer",
  "transfer-encoding", "cookie", "forwarded", "x-real-ip", "true-client-ip",
  // Some APIs let these replace the request's method: a POST that a rule allows would run as a DELETE that it denies.
  "x-http-method-override", "x-http-method", "x-method-override"
]);

// Whether a header value the provider sent carries the real key, as it is or percent-encoded. A provider that takes its
// key in the query can echo the whole URL back (a redirect's Location, a Link header); that must not reach the agent.
export function carriesKey(value: string, key: string): boolean {
  // "+" is a space in a query string, so both readings are tried.
  for (const text of [value, value.replace(/\+/g, " ")]) {
    if (text.includes(key)) return true;
    try { if (decodeURIComponent(text).includes(key)) return true; } catch { /* not percent-encoded */ }
  }
  return false;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" }
  });
}

// The grant token, wherever the agent's SDK put it: a credential header, or the query for a provider that allows it.
export function findToken(request: Request, url: URL, routes: Routes, provider?: Provider): string | null {
  for (const name of routes.credentialHeaders) {
    const value = request.headers.get(name);
    if (!value) continue;
    const token = value.replace(/^(Bearer|Key|Token)\s+/i, "").trim();
    if (looksLikeGrantToken(token)) return token;
  }
  if (provider?.protocolToken) {
    for (const offered of offeredProtocols(request)) {
      if (!offered.startsWith(provider.protocolToken)) continue;
      const token = offered.slice(provider.protocolToken.length);
      if (looksLikeGrantToken(token)) return token;
    }
  }
  if (!provider?.queryToken) return null;
  for (const name of routes.credentialQuery) {
    const value = url.searchParams.get(name);
    if (looksLikeGrantToken(value)) return value;
  }
  return null;
}

// The trusted keys and their rules, parsed once per isolate and configuration. Throws on a list it does not understand.
let keysCache: { raw: string; keys: KeyRule[] } | null = null;
export function publicKeys(env: Env): KeyRule[] {
  const raw = typeof env.GRANT_PUBLIC_KEYS === "string" ? env.GRANT_PUBLIC_KEYS : JSON.stringify(env.GRANT_PUBLIC_KEYS ?? []);
  if (!keysCache || keysCache.raw !== raw) keysCache = { raw, keys: parseKeyRules(raw) };
  return keysCache.keys;
}

// One data point per forwarded call. Never throws: usage records are a by-product, not a step.
function recordUsage(env: Env, claims: GrantClaims, provider: string, method: string, status: number, ms: number, member = ""): void {
  try {
    env.USAGE?.writeDataPoint({ indexes: [claims.gid], blobs: [claims.env, provider, method, String(status), member], doubles: [1, ms] });
  } catch { /* not recorded */ }
}

// The deployment's pools. From the store: read at most once a minute per isolate, and the last good document is kept
// when the store cannot be read or holds nothing valid. null = pools are configured but none could be read yet.
let staticPoolsCache: { raw: string; pools: Pools } | null = null;
let storedPools: { pools: Pools; at: number; readAt: number } | null = null;
let poolRead: Promise<void> | null = null;
let poolTriedAt = 0;                 // the last read of the store, whatever came of it
const POOL_REFRESH_MS = 60_000;
// Without a document yet (a store that cannot be read, or holds nothing valid), read again at most this often: every
// request in between is answered 503 pool_unavailable rather than becoming a read of its own.
const POOL_RETRY_MS = 10_000;

export function resetPools(): void {
  staticPoolsCache = null;
  storedPools = null;
  poolRead = null;
  poolTriedAt = 0;
}

function listOf(value: string | string[] | undefined): string[] {
  if (Array.isArray(value)) return value.filter((item) => typeof item === "string");
  const text = String(value ?? "").trim();
  if (!text) return [];
  if (text.startsWith("[")) { try { const list = JSON.parse(text); return Array.isArray(list) ? list.filter((item) => typeof item === "string") : []; } catch { return []; } }
  return text.split(",").map((item) => item.trim()).filter(Boolean);
}

export async function poolsOf(env: Env, routes: Routes, now = Date.now(), background?: (work: Promise<unknown>) => void): Promise<Pools | null> {
  const providers = Object.keys(routes.providers);
  if (!env.POOL_STORE) {
    const raw = typeof env.POOLS === "string" ? env.POOLS : env.POOLS ? JSON.stringify(env.POOLS) : "";
    if (!staticPoolsCache || staticPoolsCache.raw !== raw) staticPoolsCache = { raw, pools: parsePools(raw, providers) };
    return staticPoolsCache.pools;
  }
  if (!poolRead && now - poolTriedAt >= (storedPools ? POOL_REFRESH_MS : POOL_RETRY_MS)) {
    const store = env.POOL_STORE;
    poolTriedAt = now;
    poolRead = (async () => {
      try {
        const doc = await verifyPoolDocument(await store.get(env.POOL_STORE_KEY || "pools"), listOf(env.POOL_PUBLIC_KEYS), providers);
        // An older document never replaces a newer one (a stale KV read at another location).
        if (doc && (!storedPools || doc.at >= storedPools.at)) storedPools = { pools: doc.pools, at: doc.at, readAt: Date.now() };
        else if (storedPools) storedPools.readAt = Date.now();
        else console.error("pools: the store holds no document signed by POOL_PUBLIC_KEYS");
      } catch {
        console.error("pools: the store could not be read");
      } finally {
        poolRead = null;
      }
    })();
    // A refresh outlives the response it started with (the Worker's waitUntil), so a new document is not lost.
    background?.(poolRead);
  }
  // Answer from the last document while a refresh runs; wait only when there is none.
  if (!storedPools && poolRead) await poolRead;
  return storedPools?.pools ?? null;
}

// Where this deployment reads revoked grant ids: the issuer's URL, the store binding, or both.
export function revocationSources(env: Env): RevocationSources {
  const store = env.REVOCATIONS && typeof env.REVOCATIONS.get === "function" ? env.REVOCATIONS : undefined;
  let keys: string[] = [];
  if (store) {
    const raw = env.REVOCATION_STORE_KEYS;
    if (Array.isArray(raw)) keys = raw;
    else {
      const text = String(raw ?? "").trim();
      // A list that cannot be parsed leaves no keys, so the store does not count as a source: never a guess.
      if (text.startsWith("[")) { try { keys = JSON.parse(text); } catch { keys = []; } } else keys = text ? text.split(",") : ["revoked"];
    }
    keys = Array.isArray(keys) ? keys.filter((key): key is string => typeof key === "string").map((key) => key.trim()).filter(Boolean) : [];
    if (!keys.length) console.error("revocations: REVOCATION_STORE_KEYS names no key; the store is not read");
  }
  const maxAge = Number(env.REVOCATION_STORE_MAX_AGE_SECONDS);
  return { url: env.REVOCATION_URL || undefined, store, storeKeys: keys, storeMaxAgeMs: maxAge > 0 ? maxAge * 1000 : undefined };
}

// The provider URL for /<provider>/<rest>. A path that climbs out of the provider's base is refused.
export function upstreamUrl(provider: Provider, rest: string, search: URLSearchParams, credentialQuery: string[] = ["key", "api_key"]): URL | null {
  // One slash between segments, no more: "//v1/x" would be forwarded as "/v1/x" but read by the rules as another path.
  if (rest.includes("//")) return null;
  const segments = rest.split("/");
  if (segments.some((segment) => {
    let decoded = segment;
    try { decoded = decodeURIComponent(segment); } catch { return true; }
    return decoded === ".." || decoded === "." || decoded.includes("/") || decoded.includes("\\");
  })) return null;
  const target = new URL(provider.base);
  const basePath = target.pathname.replace(/\/$/, "");
  target.pathname = `${basePath}/${rest.replace(/^\/+/, "")}`;
  const query = new URLSearchParams(search);
  for (const name of credentialQuery) query.delete(name);
  target.search = query.toString();
  return target;
}

// The path after /<provider> with each segment percent-decoded, for the provider's allow and deny rules.
export function decodedPath(rest: string): string {
  return rest.split("/").map((segment) => { try { return decodeURIComponent(segment); } catch { return segment; } }).join("/");
}

// `key` null: the request goes through a federated credential binding, which adds the credential itself.
export function upstreamHeaders(request: Request, provider: Provider, key: string | null, target: URL, credentialHeaders: string[]): Headers {
  const headers = new Headers();
  for (const [name, value] of request.headers) {
    const lower = name.toLowerCase();
    if (DROP_HEADERS.has(lower) || lower.startsWith("cf-") || lower.startsWith("x-forwarded-")) continue;
    if (credentialHeaders.includes(lower)) continue;
    // The gateway ends the agent's WebSocket and opens its own to the provider: the handshake's key, version and
    // extensions are the runtime's to choose. Subprotocols pass, except one that carries the token.
    if (lower === "sec-websocket-key" || lower === "sec-websocket-version" || lower === "sec-websocket-extensions") continue;
    if (lower === "sec-websocket-protocol") {
      const kept = offeredProtocols(request).filter((item) => !(provider.protocolToken && item.startsWith(provider.protocolToken)));
      if (kept.length) headers.set(name, kept.join(", "));
      continue;
    }
    headers.set(name, value);
  }
  if (key === null) return headers;
  for (const inject of provider.inject) {
    if (inject.type === "bearer") headers.set("authorization", `Bearer ${key}`);
    else if (inject.type === "prefix") headers.set("authorization", `${inject.prefix} ${key}`);
    else if (inject.type === "header") headers.set(inject.name, key);
    else target.searchParams.set(inject.name, key);
  }
  return headers;
}

// A binding's fetch (a federated credential binding), or null when the Worker has no such binding.
function fetcherOf(binding: unknown): typeof fetch | null {
  const fetcher = (binding as { fetch?: unknown } | null | undefined)?.fetch;
  return typeof fetcher === "function" ? (fetcher.bind(binding) as typeof fetch) : null;
}

async function authorize(request: Request, url: URL, env: Env, routes: Routes, name: string, provider: Provider, ctx?: { waitUntil(p: Promise<unknown>): void }): Promise<GrantClaims | Response> {
  const token = findToken(request, url, routes, provider);
  if (!token) return json(401, { error: "grant_token_required", message: "Send your grant token where the SDK puts its API key" });
  const claims = await verifyGrantToken(token, publicKeys(env), Date.now(), env.GRANT_AUDIENCE || undefined);
  if (!claims) {
    const hint = String(env.RENEW_HINT || "").slice(0, 200);
    return json(401, { error: "grant_token_invalid", message: `The grant token is not valid or has expired; get a new one from your issuer${hint ? ` (${hint})` : ""}` });
  }
  if (!claims.p.includes(name)) return json(403, { error: "provider_not_granted", provider: name });
  const maxStale = Number(env.REVOCATION_MAX_STALE_SECONDS);
  if (await isRevoked(claims.gid, revocationSources(env), Date.now(), (p) => ctx?.waitUntil(p), maxStale > 0 ? maxStale * 1000 : undefined)) return json(401, { error: "grant_revoked", grant: claims.gid });
  return claims;
}

export default {
  async fetch(request: Request, env: Env, ctx?: { waitUntil(p: Promise<unknown>): void }): Promise<Response> {
    const url = new URL(request.url);
    // Says only that the gateway is up: which providers a deployment serves is not for anonymous callers.
    if (url.pathname === "/" || url.pathname === "/healthz") return json(200, { ok: true, service: "shipkey-gateway" });
    let routes: Routes;
    try {
      routes = routesOf(env);
      publicKeys(env);
    } catch (err) {
      console.error(`gateway misconfigured: ${(err as Error).message}`);
      return json(503, { error: "gateway_misconfigured" });
    }
    const match = url.pathname.match(/^\/([a-z0-9-]+)(\/.*)?$/);
    const name = match?.[1] || "";
    const provider = Object.hasOwn(routes.providers, name) ? routes.providers[name] : undefined;
    if (!provider) return json(404, { error: "provider_not_found" });

    const claims = await authorize(request, url, env, routes, name, provider, ctx);
    if (claims instanceof Response) return claims;

    const rest = match?.[2] || "/";
    if (!upstreamUrl(provider, rest, url.searchParams, routes.credentialQuery)) return json(400, { error: "bad_path" });
    if (!ruleAllows(provider, request.method, decodedPath(rest), claims)) return json(403, { error: "request_not_allowed", provider: name });

    // Which keys may serve: the pool for this provider and the grant's origin, or the provider's one key.
    let pool: { name: string; pool: Pool } | null = null;
    if (claims.origin) {
      let pools: Pools | null;
      try {
        pools = await poolsOf(env, routes, Date.now(), (work) => ctx?.waitUntil(work));
      } catch (err) {
        console.error(`pools misconfigured: ${(err as Error).message}`);
        return json(503, { error: "gateway_misconfigured" });
      }
      // Pools are configured but none could be read: never guess which keys this origin may use.
      if (!pools) return json(503, { error: "pool_unavailable", provider: name });
      pool = poolFor(pools, name, claims.origin);
    }
    const hasSecret = (secret: string) => typeof env[secret] === "string" && !!env[secret];
    // A federated credential binding (provider.binding) serves when there is no pool for this origin and the request is
    // not a WebSocket upgrade, which the binding cannot carry.
    const federated = !pool && provider.binding && !isUpgrade(request) ? fetcherOf(env[provider.binding]) : null;
    let members: (PoolMember | null)[];
    if (federated) {
      members = [null];
    } else if (pool) {
      members = await rankMembers(pool.name, pool.pool, claims.gid, hasSecret);
      if (!members.length) {
        const now = Date.now();
        const waits = pool.pool.members.map((m) => coolingUntil(pool!.name, m.id, now)).filter((until) => until > 0);
        if (!waits.length) return json(503, { error: "key_not_configured", provider: name, pool: pool.name });
        const seconds = Math.max(1, Math.ceil((Math.min(...waits) - now) / 1000));
        return new Response(JSON.stringify({ error: "pool_exhausted", provider: name, pool: pool.name }), {
          status: 429,
          headers: { "content-type": "application/json", "cache-control": "no-store", "retry-after": String(seconds) }
        });
      }
    } else {
      if (!hasSecret(provider.key)) return json(503, { error: "key_not_configured", provider: name });
      members = [null];
    }
    if (env.RATE_LIMITER) {
      const { success } = await env.RATE_LIMITER.limit({ key: `${claims.gid}:${name}` });
      if (!success) return json(429, { error: "rate_limited", provider: name });
    }

    // A second member is tried only when the first one cannot serve now (rate limited, out of quota, key refused), and
    // only when the request can be sent again: a known, small body, kept in memory, and not a WebSocket.
    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    const maxRetryBytes = Number(env.POOL_RETRY_MAX_BYTES) > 0 ? Number(env.POOL_RETRY_MAX_BYTES) : 2 * 1024 * 1024;
    const length = Number(request.headers.get("content-length"));
    const replayable = members.length > 1 && !isUpgrade(request) && (!hasBody || (Number.isFinite(length) && length >= 0 && length <= maxRetryBytes && request.headers.has("content-length")));
    const body: BodyInit | null | undefined = !hasBody ? undefined : replayable ? await request.arrayBuffer() : request.body;
    const attempts = replayable ? members.slice(0, 2) : members.slice(0, 1);

    let upstream!: Response;
    let key = "";
    let used: PoolMember | null = null;
    let target!: URL;
    for (let index = 0; index < attempts.length; index++) {
      used = attempts[index];
      key = federated ? "" : env[used ? used.secret : provider.key] as string;
      if (provider.jwt && !federated) {
        try { key = await providerJwt(provider.jwt, key); } catch (err) {
          console.log(JSON.stringify({ grant: claims.gid, provider: name, error: "jwt_signing_failed", reason: (err as Error)?.message?.slice(0, 100) }));
          return json(503, { error: "key_not_configured", provider: name, message: "The provider's signing key cannot be read" });
        }
      }
      target = upstreamUrl(provider, rest, url.searchParams, routes.credentialQuery)!;
      const started = Date.now();
      const headers = upstreamHeaders(request, provider, federated ? null : key, target, routes.credentialHeaders);
      const log = { grant: claims.gid, env: claims.env, provider: name, ...(pool ? { pool: pool.name, member: used!.id } : {}), ...(federated ? { via: "binding" } : {}), method: request.method, path: target.pathname };
      try {
        upstream = await (federated ?? fetch)(target.toString(), {
          method: request.method,
          headers,
          body,
          redirect: "manual",
          // Node and Bun need this to stream a request body; Workers ignore it.
          duplex: "half"
        } as RequestInit);
      } catch (err) {
        // Never the error's message: it can quote the URL, and for some providers the URL carries the key.
        console.log(JSON.stringify({ ...log, status: 502, error: (err as Error)?.name || "Error", ms: Date.now() - started }));
        recordUsage(env, claims, name, request.method, 502, Date.now() - started, used?.id);
        return json(502, { error: "provider_unreachable", provider: name });
      }
      // One line per call: who, what, how it went. Never the key or the token.
      console.log(JSON.stringify({ ...log, status: upstream.status, ms: Date.now() - started }));
      recordUsage(env, claims, name, request.method, upstream.status, Date.now() - started, used?.id);
      if (!pool || !used || ![400, 401, 402, 403, 429].includes(upstream.status)) break;
      // An error answer is small: read it to tell "slow down" from "no quota left", and keep it to pass on.
      const text = await upstream.text();
      upstream = new Response(text, upstream);
      const verdict = readVerdict(upstream.status, upstream.headers, text.slice(0, 4096));
      if (verdict.kind === "ok") break;
      coolDown(pool.name, used.id, Date.now() + verdict.seconds * 1000);
      console.log(JSON.stringify({ grant: claims.gid, provider: name, pool: pool.name, member: used.id, cooldown: verdict.kind, seconds: verdict.seconds }));
    }
    const socket = (upstream as Response & { webSocket?: Socket | null }).webSocket;
    if (socket && isUpgrade(request) && runtime.available()) {
      const protocol = upstream.headers.get("sec-websocket-protocol");
      const recheck = env.WS_RECHECK_SECONDS === undefined || env.WS_RECHECK_SECONDS === "" ? 120 : Number(env.WS_RECHECK_SECONDS);
      const maxStale = Number(env.REVOCATION_MAX_STALE_SECONDS);
      return relay(socket, {
        expiresAt: claims.exp * 1000,
        now: () => Date.now(),
        // The same lists and the same rule as for a request: revoked, or no list recent enough to tell.
        revoked: () => isRevoked(claims.gid, revocationSources(env), Date.now(), undefined, maxStale > 0 ? maxStale * 1000 : undefined),
        recheckMs: recheck > 0 ? recheck * 1000 : 0,
        protocol: protocol && !(provider.protocolToken && protocol.startsWith(provider.protocolToken)) ? protocol : null,
        log: (entry) => console.log(JSON.stringify({ grant: claims.gid, env: claims.env, provider: name, path: target.pathname, websocket: entry }))
      });
    }
    if (socket) return upstream;
    const out = new Response(upstream.body, upstream);
    // The provider's cookies are for the gateway's own account session, if anything: never the agent's business.
    out.headers.delete("set-cookie");
    for (const [header, value] of [...out.headers]) if (carriesKey(value, key)) out.headers.delete(header);
    out.headers.set("x-shipkey-grant", claims.gid);
    // The pool's name, never the member: which account served is the deployment's business.
    if (pool) out.headers.set("x-shipkey-pool", pool.name);
    out.headers.set("cache-control", "no-store");
    return out;
  }
};
