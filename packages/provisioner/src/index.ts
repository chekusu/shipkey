// shipkey provisioner: a Cloudflare Worker that gives products their gateway tokens after a passkey approval
// (provisioner.ts). Mounted under BASE_PATH (default /provision), e.g. on a route of the issuer's host.
//
//   GET  {base}/                      approval page (check code in the URL fragment)
//   GET  {base}/healthz
//   GET  {base}/jwks.json             this provisioner's public key (the gateway's GRANT_PUBLIC_KEYS lists it)
//   GET  {base}/revoked               {"revoked": [...]}: revoked product tokens that have not expired
//   POST {base}/requests              an approved environment asks for a product token (Bearer: its gateway token)
//   GET  {base}/requests/<id>         status (and the App Store setup, the TYO run, the domain and the brand email, when the plan has them)
//   POST {base}/requests/<id>/retry   the asker runs the App Store, brand-email and deploy steps again now (Bearer: its gateway token)
//   POST {base}/approvals/find        {code} -> the request and its plan
//   POST {base}/actions/options       {action, code | token} -> passkey options
//   POST {base}/actions/act           {action, code | token, credential}
//   POST {base}/app/requests          a paired device's inbox: the requests waiting for the owner (signed like /app/vault)
//   POST {base}/app/vault, {base}/vault/..., {base}/keys/...   password manager to gateway, and key plans (vault.ts)
//   GET  {base}/pools, POST {base}/pools/changes, GET {base}/pools/changes/<id>   key pools (pools.ts); approved on the
//                                     same page and endpoints as requests, by check code

import { androidApps, androidOrigins } from "../../issuer/src/app";
import { PAGE_CSP } from "../../issuer/src/brand";
import { importSigningKey, jwkOf, type SigningKey } from "../../issuer/src/crypto";
import type { D1Database } from "../../issuer/src/db";
import { revokedPublisher } from "../../issuer/src/revoked-store";
import { parseApprovers } from "../../issuer/src/webauthn";
import { ownersOf } from "../../issuer/src/people";
import { approvalPage } from "./page";
import { HttpError, type Mailer, Provisioner } from "./provisioner";
import { PoolKeeper, type PoolStoreWriter } from "./pools";
import type { BrandStoreWriter } from "./brands";
import { DEFAULT_DEPLOY_SOURCES, type DeployStoreWriter } from "./deploy";
import { parseGatewayKeys, Vault } from "./vault";

export interface Env {
  DB: D1Database;
  BASE_PATH?: string;
  RP_ID: string;
  ORIGIN?: string;                       // default https://<RP_ID>
  APPROVE_URL?: string;                  // default <origin><base>/
  APPROVERS?: unknown;
  ANDROID_APPS?: unknown;                // the Android builds whose passkey signatures count, as the issuer's (issuer/src/app.ts)
  PROVISION_SIGNING_KEY?: string;        // secret: Ed25519 PKCS#8, this provisioner's own
  REQUESTER_PUBLIC_KEYS?: unknown;       // the issuer's gateway-token keys: who may ask
  REQUESTER_AUDIENCE?: string;
  GATEWAY_AUDIENCE?: string;             // "aud" of product tokens
  PROVIDERS?: unknown;                   // providers a product may be given
  PROTECTED_WORKERS?: unknown;           // Workers never written to
  MAX_DAYS?: string;                     // product token lifetime limit (default 365)
  REVOCATIONS?: unknown;                 // optional KV binding: revoked token ids are written here too, for the gateway
  REVOCATION_STORE_KEY?: string;         // the key they are written under; default "revoked"
  CLOUDFLARE_API?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_PROVISION_TOKEN?: string;   // secret: may write Worker secrets ("Workers Scripts Write")
  NOTIFY_EMAIL_TOKEN?: string;           // secret
  NOTIFY_FROM?: string;
  NOTIFY_FROM_NAME?: string;
  NOTIFY_LOCALE?: string;                // "zh" for notices in Chinese (default English)
  NOTIFY_ASSETS_URL?: string;            // where the mails' icons are served (default https://shipkey.dev/brand/mail)
  NOTIFY_TO?: unknown;
  // The App Store part (src/appstore.ts), optional.
  ASC_KEY_ID?: string;                   // App Store Connect API key (Admin or App Manager)
  ASC_ISSUER_ID?: string;
  ASC_PRIVATE_KEY?: string;              // secret: the .p8
  ASC_API?: string;                      // default https://api.appstoreconnect.apple.com
  BACKEND_RUNNER_TOKEN_SHA256?: string;  // sha256 (base64url) of the TYO runner's token; without it no backend block is taken
  APPLE_TEAM_ID?: string;                // default teamId of a release app
  APPLE_TESTERS?: unknown;               // internal testers (team users' emails); default every Admin and the Account Holder
  HAYABUILD_API?: string;                // e.g. https://api.haya.build
  HAYABUILD_OPERATOR_TOKEN?: string;     // secret
  HAYABUILD_USER_ID?: string;            // the account release apps are registered for
  HAYABUILD_ASC_KEY?: string;            // the key Hayabuild signs and uploads with (default "chekusu")
  // The domain part (src/domain.ts), optional.
  CLOUDFLARE_REGISTRAR_TOKEN?: string;   // secret: may check and register domains (Registrar write); nothing else needs it
  DOMAIN_MAX_TOTAL_USD?: string;         // the most one approved plan may cost (default 100)
  // The brand-email part (src/brands.ts), optional.
  BRAND_STORE?: BrandStoreWriter;        // KV binding: the namespace the mail sender reads approved brands from
  BRAND_STORE_KEY?: string;              // default "brands"
  CLOUDFLARE_EMAIL_TOKEN?: string;       // secret: Email Sending Edit, DNS Edit and Zone Read on the product zones; nothing else needs it
  EMAIL_BLOCKED_DOMAINS?: unknown;       // domains (and their subdomains) a product brand may never send from
  // The deploy part (src/deploy.ts), optional.
  DEPLOY_RULES_STORE?: DeployStoreWriter; // KV binding: the namespace the issuer reads the signed Hayabuild deploy rules from
  DEPLOY_RULES_STORE_KEY?: string;       // default "deploy-rules"
  CLOUDFLARE_DEPLOY_TOKEN?: string;      // secret: may create Workers, write their secrets and read zones; default CLOUDFLARE_PROVISION_TOKEN
  DEPLOY_GIT_SOURCES?: unknown;          // {"<server URL>": "<Hayabuild source id>"}: servers deploys are offered for (default github.com, git.chekusu.com)
  // Password manager to gateway (src/vault.ts), optional.
  ISSUER_DB?: D1Database;                // the issuer's database: paired devices are read from it, nothing is written
  GATEWAY_WORKER?: string;               // the Worker whose secrets the vault is copied into
  CLOUDFLARE_GATEWAY_TOKEN?: string;     // secret: a token for that Worker alone; default CLOUDFLARE_PROVISION_TOKEN
  GATEWAY_KEYS?: unknown;                // the provider keys that gateway holds: known ids, or {id, name, secret, console, permissions, automated}
  VAULT_SEAL_KEY?: string;               // secret the configuration key is derived from; default PROVISION_SIGNING_KEY
  KEY_AGENT_TOKEN_SHA256?: string;       // sha256 (base64url) of the key agent's token; without it no agent plan is taken
  // Key pools (src/pools.ts), optional.
  POOL_STORE?: PoolStoreWriter;          // KV binding: the namespace the gateway reads its pools from (its POOL_STORE)
  POOL_STORE_KEY?: string;               // default "pools"
  POOL_PROVIDERS?: unknown;              // the gateway routes a pool may be for; default PROVIDERS
  POOL_SECRETS?: unknown;                // gateway secrets a member may name, besides those in GATEWAY_KEYS
  RATE_LIMITER?: { limit(options: { key: string }): Promise<{ success: boolean }> };
}

const MAX_BODY = 64 * 1024;

// The Android app signs with its own origin; a broken setting names no app.
function appOrigins(env: Env): string[] {
  try {
    return androidOrigins(androidApps(list(env.ANDROID_APPS)));
  } catch (err) {
    console.error(`provisioner: ${(err as Error).message}`);
    return [];
  }
}

function list(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  const text = String(value ?? "").trim();
  if (!text) return [];
  if (text.startsWith("[")) {
    try { return (JSON.parse(text) as unknown[]).map(String).filter(Boolean); } catch { throw new Error("not a JSON list"); }
  }
  return text.split(",").map((s) => s.trim()).filter(Boolean);
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

async function body(request: Request): Promise<any> {
  const text = await request.text();
  if (text.length > MAX_BODY) throw new HttpError(413, "body_too_large", "Request body is too large");
  if (!text.trim()) return {};
  try { return JSON.parse(text); } catch { throw new HttpError(400, "invalid_json", "Request body is not JSON"); }
}

async function limited(env: Env, request: Request, bucket: string): Promise<boolean> {
  if (!env.RATE_LIMITER) return false;
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  return !(await env.RATE_LIMITER.limit({ key: `provision:${bucket}:${ip}` })).success;
}

let keyCache: { text: string; key: SigningKey } | null = null;
function deploySources(value: unknown): Record<string, string> {
  let v = value;
  if (typeof v === "string") { try { v = v.trim() ? JSON.parse(v) : null; } catch { v = null; } }
  if (!v || typeof v !== "object" || Array.isArray(v)) return DEFAULT_DEPLOY_SOURCES;
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([url, id]) => /^https:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(url) && /^[a-z0-9-]{0,31}$/.test(String(id))).map(([url, id]) => [url, String(id)]));
}

async function signingKey(text: string | undefined): Promise<SigningKey | null> {
  if (!text) return null;
  if (keyCache?.text !== text) keyCache = { text, key: await importSigningKey(text) };
  return keyCache.key;
}

function domainLimit(value: string | undefined): number {
  const n = Number(value || 100);
  return Number.isFinite(n) && n > 0 && n <= 10_000 ? n : 100;
}

export function basePath(env: Env): string {
  const base = String(env.BASE_PATH ?? "/provision").replace(/\/+$/, "");
  return base && !base.startsWith("/") ? `/${base}` : base;
}

export async function provisionerFor(env: Env, fetchImpl?: typeof fetch, now?: () => number): Promise<Provisioner> {
  const origin = (env.ORIGIN || `https://${env.RP_ID}`).replace(/\/$/, "");
  const base = basePath(env);
  let config;
  try {
    const to = list(env.NOTIFY_TO);
    const mailer: Mailer | null = env.NOTIFY_EMAIL_TOKEN && env.NOTIFY_FROM && env.CLOUDFLARE_ACCOUNT_ID && to.length
      ? { api: env.CLOUDFLARE_API || "https://api.cloudflare.com/client/v4", accountId: env.CLOUDFLARE_ACCOUNT_ID, token: env.NOTIFY_EMAIL_TOKEN, from: env.NOTIFY_FROM, fromName: env.NOTIFY_FROM_NAME, to, locale: env.NOTIFY_LOCALE === "zh" ? "zh" : "en", assets: env.NOTIFY_ASSETS_URL || undefined }
      : null;
    const maxDays = Number(env.MAX_DAYS || 365);
    config = {
      requesterKeys: list(env.REQUESTER_PUBLIC_KEYS),
      providers: list(env.PROVIDERS),
      protectedWorkers: list(env.PROTECTED_WORKERS),
      approvers: ownersOf(parseApprovers(env.APPROVERS)),
      maxDays: Number.isInteger(maxDays) && maxDays >= 1 && maxDays <= 730 ? maxDays : 365,
      mailer,
      appleTesters: list(env.APPLE_TESTERS)
    };
  } catch (err) {
    console.error(`provisioner misconfigured: ${(err as Error).message}`);
    throw new HttpError(503, "misconfigured", "The provisioner is misconfigured");
  }
  return new Provisioner({
    db: env.DB,
    signingKey: await signingKey(env.PROVISION_SIGNING_KEY),
    requesterAudience: env.REQUESTER_AUDIENCE,
    audience: env.GATEWAY_AUDIENCE || undefined,
    cloudflare: env.CLOUDFLARE_PROVISION_TOKEN && env.CLOUDFLARE_ACCOUNT_ID
      ? { api: env.CLOUDFLARE_API || "https://api.cloudflare.com/client/v4", accountId: env.CLOUDFLARE_ACCOUNT_ID, token: env.CLOUDFLARE_PROVISION_TOKEN }
      : null,
    rpId: env.RP_ID,
    origin,
    appOrigins: appOrigins(env),
    revoked: revokedPublisher(env.REVOCATIONS, env.REVOCATION_STORE_KEY),
    approveUrl: env.APPROVE_URL || `${origin}${base}/`,
    asc: env.ASC_KEY_ID && env.ASC_ISSUER_ID && env.ASC_PRIVATE_KEY ? { keyId: env.ASC_KEY_ID, issuerId: env.ASC_ISSUER_ID, privateKey: env.ASC_PRIVATE_KEY } : null,
    ascApi: env.ASC_API || undefined,
    appleTeamId: env.APPLE_TEAM_ID || undefined,
    backendRunnerTokenHash: env.BACKEND_RUNNER_TOKEN_SHA256 || null,
    registrar: env.CLOUDFLARE_REGISTRAR_TOKEN && env.CLOUDFLARE_ACCOUNT_ID
      ? { api: env.CLOUDFLARE_API || "https://api.cloudflare.com/client/v4", accountId: env.CLOUDFLARE_ACCOUNT_ID, token: env.CLOUDFLARE_REGISTRAR_TOKEN }
      : null,
    domainMaxTotal: domainLimit(env.DOMAIN_MAX_TOTAL_USD),
    emailCloudflare: env.CLOUDFLARE_EMAIL_TOKEN ? { api: env.CLOUDFLARE_API || "https://api.cloudflare.com/client/v4", token: env.CLOUDFLARE_EMAIL_TOKEN } : null,
    brandStore: env.BRAND_STORE && typeof env.BRAND_STORE.put === "function" ? env.BRAND_STORE : null,
    brandStoreKey: env.BRAND_STORE_KEY || "brands",
    emailBlockedDomains: list(env.EMAIL_BLOCKED_DOMAINS),
    deployStore: env.DEPLOY_RULES_STORE && typeof env.DEPLOY_RULES_STORE.put === "function" ? env.DEPLOY_RULES_STORE : null,
    deployStoreKey: env.DEPLOY_RULES_STORE_KEY || "deploy-rules",
    deployCloudflare: env.CLOUDFLARE_DEPLOY_TOKEN && env.CLOUDFLARE_ACCOUNT_ID
      ? { api: env.CLOUDFLARE_API || "https://api.cloudflare.com/client/v4", accountId: env.CLOUDFLARE_ACCOUNT_ID, token: env.CLOUDFLARE_DEPLOY_TOKEN }
      : null,
    deploySources: deploySources(env.DEPLOY_GIT_SOURCES),
    hayabuild: env.HAYABUILD_API && env.HAYABUILD_OPERATOR_TOKEN && env.HAYABUILD_USER_ID
      ? { api: env.HAYABUILD_API, token: env.HAYABUILD_OPERATOR_TOKEN, userId: env.HAYABUILD_USER_ID, ascKey: env.HAYABUILD_ASC_KEY || "chekusu" }
      : null,
    fetchImpl,
    now,
    ...config
  });
}

export function vaultFor(env: Env, fetchImpl?: typeof fetch, now?: () => number): Vault {
  let keys;
  let approvers;
  try {
    keys = parseGatewayKeys(env.GATEWAY_KEYS);
    approvers = ownersOf(parseApprovers(env.APPROVERS));
  } catch (err) {
    console.error(`provisioner misconfigured: ${(err as Error).message}`);
    throw new HttpError(503, "misconfigured", "The provisioner is misconfigured");
  }
  return new Vault({
    db: env.DB,
    devices: env.ISSUER_DB ?? null,
    approvers,
    rpId: env.RP_ID,
    origin: (env.ORIGIN || `https://${env.RP_ID}`).replace(/\/$/, ""),
    appOrigins: appOrigins(env),
    sealRoot: env.VAULT_SEAL_KEY || env.PROVISION_SIGNING_KEY || null,
    keys,
    gatewayWorker: env.GATEWAY_WORKER || null,
    cloudflare: (env.CLOUDFLARE_GATEWAY_TOKEN || env.CLOUDFLARE_PROVISION_TOKEN) && env.CLOUDFLARE_ACCOUNT_ID
      ? { api: env.CLOUDFLARE_API || "https://api.cloudflare.com/client/v4", accountId: env.CLOUDFLARE_ACCOUNT_ID, token: (env.CLOUDFLARE_GATEWAY_TOKEN || env.CLOUDFLARE_PROVISION_TOKEN)! }
      : null,
    agentTokenHash: env.KEY_AGENT_TOKEN_SHA256 || null,
    fetchImpl,
    now
  });
}

export async function poolKeeperFor(env: Env, fetchImpl?: typeof fetch, now?: () => number): Promise<PoolKeeper> {
  let config;
  try {
    const to = list(env.NOTIFY_TO);
    const providers = list(env.POOL_PROVIDERS);
    config = {
      requesterKeys: list(env.REQUESTER_PUBLIC_KEYS),
      approvers: ownersOf(parseApprovers(env.APPROVERS)),
      providers: providers.length ? providers : list(env.PROVIDERS),
      secrets: [...new Set([...parseGatewayKeys(env.GATEWAY_KEYS).map((k) => k.secret), ...list(env.POOL_SECRETS)])],
      mailer: env.NOTIFY_EMAIL_TOKEN && env.NOTIFY_FROM && env.CLOUDFLARE_ACCOUNT_ID && to.length
        ? { api: env.CLOUDFLARE_API || "https://api.cloudflare.com/client/v4", accountId: env.CLOUDFLARE_ACCOUNT_ID, token: env.NOTIFY_EMAIL_TOKEN, from: env.NOTIFY_FROM, fromName: env.NOTIFY_FROM_NAME, to, locale: (env.NOTIFY_LOCALE === "zh" ? "zh" : "en") as "zh" | "en", assets: env.NOTIFY_ASSETS_URL || undefined }
        : null
    };
  } catch (err) {
    console.error(`provisioner misconfigured: ${(err as Error).message}`);
    throw new HttpError(503, "misconfigured", "The provisioner is misconfigured");
  }
  const origin = (env.ORIGIN || `https://${env.RP_ID}`).replace(/\/$/, "");
  return new PoolKeeper({
    db: env.DB,
    signingKey: await signingKey(env.PROVISION_SIGNING_KEY),
    requesterAudience: env.REQUESTER_AUDIENCE,
    rpId: env.RP_ID,
    origin,
    appOrigins: appOrigins(env),
    approveUrl: env.APPROVE_URL || `${origin}${basePath(env)}/`,
    store: env.POOL_STORE && typeof env.POOL_STORE.put === "function" ? env.POOL_STORE : null,
    storeKey: env.POOL_STORE_KEY || "pools",
    fetchImpl,
    now,
    ...config
  });
}

// A check code as the approval page sends it, in the stored form (XXXX-XXXX), or "".
function checkCode(value: unknown): string {
  const raw = String(value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return raw.length === 8 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : "";
}

// Key pools (pools.ts). The approval endpoints are shared with product token requests: a check code that belongs to a
// pool change is answered here. null when the path or the code is not the pools'.
async function poolRoute(request: Request, env: Env, path: string): Promise<Response | null> {
  const method = request.method;
  if (path === "/pools" && method === "GET") {
    if (await limited(env, request, "ask")) return json(429, { error: "rate_limited" });
    return json(200, await (await poolKeeperFor(env)).list(request));
  }
  if (path === "/pools/changes" && method === "POST") {
    if (await limited(env, request, "ask")) return json(429, { error: "rate_limited" });
    return json(200, await (await poolKeeperFor(env)).propose(request, await body(request)));
  }
  const status = path.match(/^\/pools\/changes\/([a-z0-9-]+)$/);
  if (status && method === "GET") return json(200, await (await poolKeeperFor(env)).status(status[1]));
  if (method !== "POST" || !["/approvals/find", "/actions/options", "/actions/act"].includes(path)) return null;
  const data = await body(request.clone());
  const code = checkCode(data?.code);
  if (!code) return null;
  const keeper = await poolKeeperFor(env);
  const row = await keeper.byCode(code);
  if (!row) return null;
  if (await limited(env, request, path === "/approvals/find" ? "find" : "act")) return json(429, { error: "rate_limited" });
  if (path === "/approvals/find") return json(200, await keeper.find(row));
  if (path === "/actions/options") return json(200, await keeper.options(row, String(data?.action ?? "")));
  return json(200, await keeper.act(row, String(data?.action ?? ""), data?.credential));
}

// Password manager to gateway and key plans (vault.ts). null when the path is not one of them.
async function vaultRoute(request: Request, env: Env, path: string): Promise<Response | null> {
  const method = request.method;
  if (path === "/app/vault" && method === "POST") {
    if (await limited(env, request, "app")) return json(429, { error: "rate_limited" });
    const text = await request.text();
    if (text.length > MAX_BODY) throw new HttpError(413, "body_too_large", "Request body is too large");
    return json(200, await vaultFor(env).forDevice(request, text));
  }
  if (path === "/app/requests" && method === "POST") {
    if (await limited(env, request, "app")) return json(429, { error: "rate_limited" });
    const text = await request.text();
    if (text.length > MAX_BODY) throw new HttpError(413, "body_too_large", "Request body is too large");
    await vaultFor(env).authenticateDevice(request, text);
    return json(200, await (await provisionerFor(env)).waiting());
  }
  if (path === "/keys/agent/plans" && method === "GET") {
    if (await limited(env, request, "runner")) return json(429, { error: "rate_limited" });
    return json(200, await vaultFor(env).agentPlans(request));
  }
  const result = path.match(/^\/keys\/agent\/plans\/([a-z0-9-]+)\/result$/);
  if (result && method === "POST") {
    if (await limited(env, request, "runner")) return json(429, { error: "rate_limited" });
    return json(200, await vaultFor(env).agentResult(request, result[1], await body(request)));
  }
  const remove = path.match(/^\/keys\/plans\/([a-z0-9-]+)\/remove(\/options)?$/);
  const action = /^\/(vault\/connect|vault\/disconnect|keys\/plans)(\/options)?$/.exec(path);
  if ((!action && !remove) || method !== "POST") return null;
  if (await limited(env, request, "act")) return json(429, { error: "rate_limited" });
  const v = vaultFor(env);
  const data = await body(request);
  if (remove) return json(200, remove[2] ? await v.removePlanOptions(remove[1]) : await v.removePlan(remove[1], data));
  const options = Boolean(action![2]);
  if (action![1] === "vault/connect") return json(200, options ? await v.connectOptions(data) : await v.connect(data));
  if (action![1] === "vault/disconnect") return json(200, options ? await v.disconnectOptions() : await v.disconnect(data));
  return json(200, options ? await v.planOptions(data) : await v.plan(data));
}

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const base = basePath(env);
  if (url.pathname !== base && !url.pathname.startsWith(`${base}/`)) return json(404, { error: "not_found" });
  const path = url.pathname.slice(base.length) || "/";
  const method = request.method;

  if (path === "/healthz" && method === "GET") return json(200, { ok: true, service: "shipkey-provisioner" });
  if (path === "/" && method === "GET") {
    return new Response(approvalPage({ base, title: "Product tokens" }), {
      headers: {
        "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "referrer-policy": "no-referrer",
        "content-security-policy": PAGE_CSP
      }
    });
  }
  if (path === "/jwks.json" && method === "GET") {
    const key = await signingKey(env.PROVISION_SIGNING_KEY);
    return json(200, { keys: key ? [await jwkOf(key.x)] : [] });
  }
  const vault = await vaultRoute(request, env, path);
  if (vault) return vault;
  const pools = await poolRoute(request, env, path);
  if (pools) return pools;
  const p = await provisionerFor(env);
  if (path === "/revoked" && method === "GET") return json(200, { revoked: await p.revokedIds() });
  if (path === "/requests" && method === "POST") {
    if (await limited(env, request, "ask")) return json(429, { error: "rate_limited" });
    return json(200, await p.create(request, await body(request)));
  }
  const status = path.match(/^\/requests\/([a-z0-9-]+)$/);
  if (status && method === "GET") return json(200, await p.status(status[1]));
  const retry = path.match(/^\/requests\/([a-z0-9-]+)\/retry$/);
  if (retry && method === "POST") {
    if (await limited(env, request, "ask")) return json(429, { error: "rate_limited" });
    return json(200, await p.retry(request, retry[1]));
  }
  // The TYO runner (src/backend.ts): approved backend plans, and its outcome for one of them.
  if (path === "/backend/approved" && method === "GET") {
    if (await limited(env, request, "runner")) return json(429, { error: "rate_limited" });
    return json(200, await p.approvedBackends(request));
  }
  const backendResult = path.match(/^\/backend\/([a-z0-9-]+)\/result$/);
  if (backendResult && method === "POST") {
    if (await limited(env, request, "runner")) return json(429, { error: "rate_limited" });
    return json(200, await p.backendResult(request, backendResult[1], await body(request)));
  }
  if (path === "/approvals/find" && method === "POST") {
    if (await limited(env, request, "find")) return json(429, { error: "rate_limited" });
    return json(200, await p.find(await body(request)));
  }
  if ((path === "/actions/options" || path === "/actions/act") && method === "POST") {
    if (await limited(env, request, "act")) return json(429, { error: "rate_limited" });
    const data = await body(request);
    return json(200, path === "/actions/options" ? await p.options(data) : await p.act(data));
  }
  return json(404, { error: "not_found" });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await route(request, env);
    } catch (err) {
      if (err instanceof HttpError) return json(err.status, { error: err.code, message: err.message });
      console.error(`provisioner: ${(err as Error).message}`);
      return json(500, { error: "internal" });
    }
  },
  async scheduled(_event: unknown, env: Env): Promise<void> {
    await (await provisionerFor(env)).sweep();
    // After the provisioner's own upkeep, and never in its way: plans whose rotation is due, then the vault sync.
    try { await vaultFor(env).sweep(); } catch (err) { console.error(`vault: ${(err as Error).message}`); }
    // Pools: lapse old proposals and write the signed pools to the store again, so a lost write is made good.
    try { await (await poolKeeperFor(env)).sweep(); } catch (err) { console.error(`pools: ${(err as Error).message}`); }
  }
};
