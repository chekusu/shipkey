// shipkey gateway: a Cloudflare Worker that lets cloud coding agents call model and media APIs without ever
// holding the API keys. It runs at the Cloudflare location nearest the agent.
//
//   agent ──(grant token as its "API key")──▶ gateway ──(real key)──▶ provider
//
// The grant token is short-lived, signed by the issuer after its owner approved it with a passkey, and lists the
// providers it may call. The real keys are Worker secrets. See README.md.
import { CREDENTIAL_HEADERS, CREDENTIAL_QUERY, PROVIDERS, type Provider } from "./providers";
import { isRevoked } from "./revocations";
import { looksLikeGrantToken, verifyGrantToken, type GrantClaims } from "./token";

export interface Env {
  GRANT_PUBLIC_KEYS: string;   // JSON list, or comma separated, of base64url raw Ed25519 public keys
  REVOCATION_URL: string;
  [secret: string]: unknown;   // provider keys, by name (OPENAI_API_KEY, …)
}

// Request headers never passed on: hop-by-hop, Cloudflare's own, and anything that says who or where the agent is.
const DROP_HEADERS = new Set([
  "host", "connection", "keep-alive", "proxy-authorization", "proxy-authenticate", "te", "trailer",
  "transfer-encoding", "cookie", "forwarded", "x-real-ip", "true-client-ip"
]);

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" }
  });
}

// The grant token, wherever the agent's SDK put it.
export function findToken(request: Request, url: URL): string | null {
  for (const name of CREDENTIAL_HEADERS) {
    const value = request.headers.get(name);
    if (!value) continue;
    const token = value.replace(/^(Bearer|Key|Token)\s+/i, "").trim();
    if (looksLikeGrantToken(token)) return token;
  }
  for (const name of CREDENTIAL_QUERY) {
    const value = url.searchParams.get(name);
    if (looksLikeGrantToken(value)) return value;
  }
  return null;
}

export function publicKeys(env: Env): string[] {
  const raw = String(env.GRANT_PUBLIC_KEYS || "").trim();
  if (!raw) return [];
  if (raw.startsWith("[")) {
    try {
      return (JSON.parse(raw) as unknown[]).filter((item): item is string => typeof item === "string");
    } catch {
      return [];
    }
  }
  return raw.split(",").map((item) => item.trim()).filter(Boolean);
}

// The provider URL for /<provider>/<rest>. A path that climbs out of the provider's base is refused.
export function upstreamUrl(provider: Provider, rest: string, search: URLSearchParams): URL | null {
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
  for (const name of CREDENTIAL_QUERY) query.delete(name);
  target.search = query.toString();
  return target;
}

export function upstreamHeaders(request: Request, provider: Provider, key: string, target: URL): Headers {
  const headers = new Headers();
  for (const [name, value] of request.headers) {
    const lower = name.toLowerCase();
    if (DROP_HEADERS.has(lower) || lower.startsWith("cf-") || lower.startsWith("x-forwarded-")) continue;
    if (CREDENTIAL_HEADERS.includes(lower)) continue;
    headers.set(name, value);
  }
  for (const inject of provider.inject) {
    if (inject.type === "bearer") headers.set("authorization", `Bearer ${key}`);
    else if (inject.type === "prefix") headers.set("authorization", `${inject.prefix} ${key}`);
    else if (inject.type === "header") headers.set(inject.name, key);
    else target.searchParams.set(inject.name, key);
  }
  return headers;
}

async function authorize(request: Request, url: URL, env: Env, provider: string, ctx?: { waitUntil(p: Promise<unknown>): void }): Promise<GrantClaims | Response> {
  const token = findToken(request, url);
  if (!token) return json(401, { error: "grant_token_required", message: "Send your shipkey grant token where the SDK puts its API key" });
  const claims = await verifyGrantToken(token, publicKeys(env));
  if (!claims) return json(401, { error: "grant_token_invalid", message: "The grant token is not valid or has expired; renew it (cloud-keys ensure)" });
  if (!claims.p.includes(provider)) return json(403, { error: "provider_not_granted", provider });
  if (await isRevoked(claims.gid, env.REVOCATION_URL, Date.now(), (p) => ctx?.waitUntil(p))) return json(401, { error: "grant_revoked", grant: claims.gid });
  return claims;
}

export default {
  async fetch(request: Request, env: Env, ctx?: { waitUntil(p: Promise<unknown>): void }): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/" || url.pathname === "/healthz") {
      return json(200, { ok: true, service: "shipkey-gateway", providers: Object.keys(PROVIDERS) });
    }
    const match = url.pathname.match(/^\/([a-z0-9-]+)(\/.*)?$/);
    const name = match?.[1] || "";
    const provider = Object.hasOwn(PROVIDERS, name) ? PROVIDERS[name] : undefined;
    if (!provider) return json(404, { error: "provider_not_found", providers: Object.keys(PROVIDERS) });

    const claims = await authorize(request, url, env, name, ctx);
    if (claims instanceof Response) return claims;

    const key = env[provider.key];
    if (typeof key !== "string" || !key) return json(503, { error: "key_not_configured", provider: name });
    const target = upstreamUrl(provider, match?.[2] || "/", url.searchParams);
    if (!target) return json(400, { error: "bad_path" });

    const started = Date.now();
    const headers = upstreamHeaders(request, provider, key, target);
    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    const upstream = await fetch(target.toString(), {
      method: request.method,
      headers,
      body: hasBody ? request.body : undefined,
      redirect: "manual",
      // Node and Bun need this to stream a request body; Workers ignore it.
      duplex: "half"
    } as RequestInit);
    // One line per call: who, what, how it went. Never the key or the token.
    console.log(JSON.stringify({ grant: claims.gid, env: claims.env, provider: name, method: request.method, path: target.pathname, status: upstream.status, ms: Date.now() - started }));
    if ((upstream as Response & { webSocket?: unknown }).webSocket) return upstream;
    const out = new Response(upstream.body, upstream);
    out.headers.set("x-shipkey-grant", claims.gid);
    out.headers.set("cache-control", "no-store");
    return out;
  }
};
