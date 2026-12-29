// shipkey issuer: a Cloudflare Worker that hands cloud coding environments short-lived, revocable credentials after
// their owner approves them with a passkey. See README.md.
//
//   POST {base}/grants                          ask for a grant (or renew with x-cloud-grant-token / x-cloud-env-key)
//   GET  {base}/grants/<id>                     collect it once approved (x-grant-claim: <claim>; x-grant-partial: 1)
//   POST {base}/grants/<id>/why                 the asking agent says why, while it waits ({"why"}; x-grant-claim)
//   POST {base}/grants/<id>/mint/<kind>         cloudflare | tailscale: a credential the claim left out (grant token)
//   GET  {base}/services/<service>/env          the values the grant reads, KEY='value' lines (?format=json)
//   GET  {base}/services/<service>/keys/<KEY>   one value
//   GET  {base}/revoked                         {"revoked": [grant ids]}: for the gateway's REVOCATION_URL
//   GET  {base}/jwks.json                       the public keys its JWTs verify with
//   GET  {base}/keys.json                       every public key by purpose: {"gateway", "jwt", "sign"}
//   POST {base}/approvals/find                  {"code"}: the waiting request with that check code
//   POST {base}/grants/<id>/<action>/options    WebAuthn options for approve | reject | revoke ({"code"} to approve)
//   POST {base}/grants/<id>/<action>            {"code", "credential"}: the passkey assertion
//   POST {base}/grants/<id>/confirm[/options]   a member's passkey: theirs and wanted, for an owner to approve (people.ts)
//   GET  {base}/register                        a page that creates an approver passkey (adds nothing by itself)
//   GET  {base}/                                the approval page
//   POST {base}/admin/list[/options]            every grant, behind a passkey
//   POST {base}/admin/enroll[/options]          a one-time enrolment code for a new environment, behind a passkey
//   POST {base}/ci/token                        GitHub Actions OIDC -> a short-lived Cloudflare token (ci.ts)
//   POST {base}/ci/sign                         GitHub Actions OIDC -> a signature over an artifact's sha256
//   GET  {base}/deploy                          the deploy approval page (deploys.ts)
//   POST {base}/ci/approvals/<id>[/<action>[/options]]   a deploy waiting for a passkey: what is asked, approve | reject
//   GET  {base}/config-key.json                 the key secrets are sealed to for <NAME>_SEALED settings (sealed.ts)
//   GET  {base}/wake                            sets up what wakes waiting sessions; POST {base}/wake/... (wake.ts)
//   GET  {base}/pair                            the pairing page; POST {base}/devices/..., {base}/app/...: paired devices (devices.ts)
//   GET  /.well-known/apple-app-site-association           the apps that may use this domain's passkeys and links (app.ts)
//   GET  /.well-known/shipkey.json                         what this deployment is, for an app that pairs with it
//   POST {base}/mcp                             a remote MCP server: ask, explain, wait, check; never a credential (mcp.ts)
//   POST {base}/oauth/token                     a workload authorization grant -> an access token naming the agent (wag.ts)
//   GET  /.well-known/oauth-authorization-server{base}, /.well-known/oauth-protected-resource{base}[/mcp]   (wag.ts)

import { appleAppIds, appLinkPaths, appSiteAssociation, type DeploymentInfo } from "./app";
import { Ci, type CiRule, parseCiRules } from "./ci";
import { type DeployRuleStore, mergeRules, provisionedRules } from "./provisioned";
import { Devices } from "./devices";
import { DEPLOY_ACTIONS, type DeployAction, Deploys } from "./deploys";
import { deployPage } from "./deploy-page";
import { importSigningKey, type SigningKey } from "./crypto";
import { handleMcp, mcpRequest } from "./mcp";
import type { D1Database } from "./db";
import { ACTIONS, type Action, HttpError, Issuer, originOf } from "./grants";
import { capabilityInfo, capabilityNames, profileManifest, profileNames } from "./manifest";
import { ALERT_KINDS, type Mailer } from "./notify";
import { PAGE_CSP } from "./brand";
import { approvalPage } from "./page";
import { pairPage } from "./pair-page";
import { parseWakeTarget, Wake } from "./wake";
import { WAKE_CSP, wakePage } from "./wake-page";
import { cloudflareGroups, permissionGroups } from "./permission-groups";
import { ownersOf } from "./people";
import { registerPage } from "./register";
import { configPublicKey, openValue } from "./sealed";
import { revokedPublisher } from "./revoked-store";
import { parseApprovers } from "./webauthn";
import { parseWagIssuers, type WagRegistration, WagError, WagServer } from "./wag";
import relay, { type Env as RelayEnv } from "../../push-relay/src/index";

export interface Env {
  DB: D1Database;
  GRANT_MANIFEST: unknown;
  APPROVERS?: unknown;
  RP_ID: string;
  RP_ORIGIN?: string;
  RP_NAME?: string;
  ISSUER_URL: string;
  BASE_PATH?: string;
  APPROVE_URL?: string;
  GATEWAY_AUDIENCE?: string;
  GRANT_SIGNING_KEY?: string;
  JWT_SIGNING_KEY?: string;                // secret, optional: JWTs get a key of their own (default GRANT_SIGNING_KEY)
  CI_SIGNING_KEY?: string;                 // secret, optional: /ci/sign gets a key of its own (default GRANT_SIGNING_KEY)
  JWT_COMBINED?: string;                   // "false": no JWT that names every audience, only one per audience (jwtTokens)
  GRANT_PREVIOUS_PUBLIC_KEYS?: unknown;
  ANONYMOUS_TTL_MINUTES?: string;
  KNOWN_TTL_HOURS?: string;                // how long a known environment's request waits for an approval (default 24)
  MAX_LIVE_GRANTS?: string;                // live grants one environment may hold at a time (default 60)
  MINT_ON_DEMAND?: string;                 // "true": Cloudflare token and Tailscale key only when asked (POST /grants/<id>/mint/<kind>)
  ANONYMOUS_REQUESTS?: string;             // "false": a new environment needs an enrolment code (POST /admin/enroll)
  ALERT_EVENTS?: unknown;                  // which alerts are mailed (list or comma separated; notify.ts ALERT_KINDS)
  REVOCATION_UPSTREAMS?: unknown;          // other issuers' revocation lists to publish with ours (a migration)
  REVOCATIONS?: unknown;                   // optional KV binding: the revoked ids are written here too, for the gateway
  REVOCATION_STORE_KEY?: string;           // the key they are written under; default "revoked"
  MEMBER_PROFILES?: unknown;               // manifest profiles a member may approve for their own environments (people.ts); default none
  CI_RULES?: unknown;                      // GitHub Actions OIDC rules (ci.ts)
  DEPLOY_RULES_STORE?: unknown;            // optional KV binding: the provisioner's signed Hayabuild deploy rules (provisioned.ts)
  DEPLOY_RULES_STORE_KEY?: string;         // default "deploy-rules"
  DEPLOY_RULES_KEYS?: unknown;             // the provisioner's public keys (raw Ed25519, base64url) those rules must be signed with
  DEPLOY_RULES_ISSUER?: string;            // the Hayabuild API whose job tokens they take; default https://api.haya.build
  DEPLOY_APPROVE_URL?: string;             // where deploys are approved; default ISSUER_URL + /deploy
  CI_AUDIENCE?: string;                    // the OIDC token's audience; default ISSUER_URL
  APPLE_APP_IDS?: unknown;                 // "<team id>.<bundle id>" of the apps that may approve here (app.ts); default none
  APNS_KEY?: string;                       // secret: Apple's .p8 push key (PKCS#8 PEM); with APNS_KEY_ID, paired devices get pushes
  APNS_KEY_SEALED?: string;                // the same key sealed to this deployment (sealed.ts), instead of the secret
  APNS_KEY_ID?: string;                    // that key's id (10 characters)
  APPLE_APP_LINK_PATHS?: unknown;
  PUSH_RELAY_HOST?: string;                // a host name routed here that serves the push relay (packages/push-relay) with this
                                           // deployment's own push key, for self-hosted nodes; ticket key derived from SEAL_ROOT_KEY
  PUSH_RELAY_URL?: string;                 // a push relay (https): devices of an app whose push key this deployment lacks get pushes through it
  GATEWAY_URL?: string;                    // where this deployment's gateway answers (shipkey.json names it, for an app or a plugin)
  DEPLOYMENT_KIND?: string;                // "node": a self-hosted node (packages/node), named in shipkey.json          // more paths whose links open in those apps, e.g. "/provision/*"
  PROVISIONER_URL?: string;                // where this deployment's provisioner answers, e.g. https://<host>/provision (shipkey.json names it)
  WAKE_PR?: string;                        // "owner/repo#number": the pull request a decided request is noted on, which wakes waiting sessions (wake.ts)
  RATE_LIMITER?: { limit(options: { key: string }): Promise<{ success: boolean }> };
  CLOUDFLARE_API?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_ISSUER_TOKEN?: string;       // secret: "API Tokens Write", mints the manifest's Cloudflare token
  SEAL_ROOT_KEY?: string;                 // secret: derives the manifest's seal keys (at least 32 characters)
  TAILSCALE_API?: string;
  TAILSCALE_OAUTH_CLIENT_ID?: string;     // secret
  TAILSCALE_OAUTH_CLIENT_SECRET?: string; // secret
  NOTIFY_TO?: unknown;                    // who is mailed about requests (list or comma separated)
  NOTIFY_FROM?: string;
  NOTIFY_FROM_NAME?: string;
  NOTIFY_LOCALE?: string;                 // "zh" for notices in Chinese (default English)
  NOTIFY_ASSETS_URL?: string;             // where the mails' icons are served (default https://shipkey.dev/brand/mail)
  NOTIFY_EMAIL_TOKEN?: string;            // secret: may send email for NOTIFY_FROM's domain
  WAG_ISSUERS?: unknown;                  // the agent platforms whose workload authorization grants are accepted (wag.ts)
  MCP_AUTH?: string;                      // "required": /mcp answers 401 to a request that proves no identity (default optional)
  [binding: string]: unknown;
}

interface Context { waitUntil(work: Promise<unknown>): void }

// Work the answer does not wait for. Without a context (the node, the tests) it simply runs on.
function later(ctx: Context | undefined, work: Promise<unknown>): void {
  if (ctx) ctx.waitUntil(work);
}

const MAX_BODY = 64 * 1024;
// Pages are self-contained: inline script and style, calls to this origin only, never framed.
const PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "content-security-policy": PAGE_CSP,
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff"
};

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers }
  });
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

// A value the grant may read is the Worker secret <SERVICE>__<KEY>: the service name upper-cased, "-" as "_".
export function valueBinding(service: string, key: string): string {
  return `${service.toUpperCase().replace(/[^A-Z0-9]/g, "_")}__${key}`;
}

function list(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string" && item.length > 0);
  const text = String(value ?? "").trim();
  if (!text) return [];
  if (text.startsWith("[")) {
    try { return list(JSON.parse(text)); } catch { return []; }
  }
  return text.split(",").map((item) => item.trim()).filter(Boolean);
}

const signingKeys = new Map<string, Promise<SigningKey | null>>();

function signingKey(text: string | undefined): Promise<SigningKey | null> {
  if (!text) return Promise.resolve(null);
  let key = signingKeys.get(text);
  if (!key) {
    key = importSigningKey(text).catch((err) => {
      console.error(`issuer: a signing key is unusable: ${(err as Error).message}`);
      return null;
    });
    signingKeys.set(text, key);
  }
  return key;
}

function cloudflareIssuer(env: Env) {
  const api = String(env.CLOUDFLARE_API || "https://api.cloudflare.com/client/v4").replace(/\/$/, "");
  return env.CLOUDFLARE_ISSUER_TOKEN && env.CLOUDFLARE_ACCOUNT_ID ? { api, accountId: env.CLOUDFLARE_ACCOUNT_ID, token: env.CLOUDFLARE_ISSUER_TOKEN } : null;
}

function mailerOf(env: Env): Mailer | null {
  const api = String(env.CLOUDFLARE_API || "https://api.cloudflare.com/client/v4").replace(/\/$/, "");
  return env.NOTIFY_EMAIL_TOKEN && env.NOTIFY_FROM && env.CLOUDFLARE_ACCOUNT_ID && list(env.NOTIFY_TO).length
    ? { api, accountId: env.CLOUDFLARE_ACCOUNT_ID, token: env.NOTIFY_EMAIL_TOKEN, from: env.NOTIFY_FROM, fromName: env.NOTIFY_FROM_NAME || undefined, to: list(env.NOTIFY_TO), locale: env.NOTIFY_LOCALE === "zh" ? "zh" as const : "en" as const, assets: env.NOTIFY_ASSETS_URL || undefined }
    : null;
}

// ALERT_EVENTS: unset means the default kinds; set, exactly the kinds it lists (an empty list: none).
function alertKinds(env: Env): readonly string[] | undefined {
  if (env.ALERT_EVENTS === undefined || env.ALERT_EVENTS === null) return undefined;
  return list(env.ALERT_EVENTS).filter((kind) => (ALERT_KINDS as readonly string[]).includes(kind));
}

function configuredRules(env: Env): CiRule[] {
  try {
    return parseCiRules(env.CI_RULES);
  } catch (err) {
    console.error(`issuer: ${(err as Error).message}`);
    throw new HttpError(503, "ci_rules_invalid", "CI rules are misconfigured");
  }
}

// CI_RULES and the deploy rules the provisioner signed (provisioned.ts).
async function ciRules(env: Env): Promise<CiRule[]> {
  const configured = configuredRules(env);
  const provisioned = await provisionedRules(env.DEPLOY_RULES_STORE as DeployRuleStore | undefined, env.DEPLOY_RULES_STORE_KEY || "deploy-rules", list(env.DEPLOY_RULES_KEYS), { issuer: env.DEPLOY_RULES_ISSUER || undefined });
  return mergeRules(configured, provisioned);
}

const opened = new Map<string, Promise<string | null>>();

// A secret that is either a Worker secret or, sealed, a setting (sealed.ts). Null when neither is usable.
function secretOrSealed(env: Env, name: string): Promise<string | null> {
  const plain = env[name];
  if (typeof plain === "string" && plain) return Promise.resolve(plain);
  const sealed = env[`${name}_SEALED`];
  const root = env.SEAL_ROOT_KEY;
  if (typeof sealed !== "string" || !sealed || !root) return Promise.resolve(null);
  let value = opened.get(sealed);
  if (!value) {
    value = openValue(root, name, sealed).catch((err) => {
      console.error(`issuer: ${(err as Error).message}`);
      return null;
    });
    opened.set(sealed, value);
  }
  return value;
}

// An https URL setting without its trailing slash, or null when it is unset or not one.
function httpsUrl(value: string | undefined): string | null {
  return /^https:\/\/[^\s"<>]+$/.test(value ?? "") ? value!.replace(/\/$/, "") : null;
}

// Paired devices (devices.ts). Without a push key (APNS_KEY or APNS_KEY_SEALED, and APNS_KEY_ID) they still pair and
// read their inbox; nothing is pushed.
export async function devicesFor(env: Env): Promise<Devices> {
  let apps: string[] = [];
  try { apps = appleAppIds(list(env.APPLE_APP_IDS)); } catch { /* reported by the well-known documents */ }
  const pushKey = env.APNS_KEY_ID ? await secretOrSealed(env, "APNS_KEY") : null;
  return new Devices({
    db: env.DB,
    approvers: parseApprovers(env.APPROVERS),
    rpId: env.RP_ID,
    origin: env.RP_ORIGIN || `https://${env.RP_ID}`,
    apps,
    push: pushKey && env.APNS_KEY_ID ? { key: pushKey, keyId: env.APNS_KEY_ID } : null,
    relay: httpsUrl(env.PUSH_RELAY_URL),
    capability: (name) => capabilityInfo(env.GRANT_MANIFEST, name),
    knownTtlMs: Number(env.KNOWN_TTL_HOURS) > 0 ? Number(env.KNOWN_TTL_HOURS) * 3_600_000 : undefined
  });
}

// Where a deploy is approved: DEPLOY_APPROVE_URL, or the issuer's own /deploy page.
export async function deploysFor(env: Env, given?: CiRule[]): Promise<Deploys> {
  const rules = given ?? await ciRules(env);
  const issuer = String(env.ISSUER_URL || "").replace(/\/$/, "");
  return new Deploys({
    db: env.DB,
    rules,
    approvers: ownersOf(parseApprovers(env.APPROVERS)),   // a member approves no deploy (people.ts)
    rpId: env.RP_ID,
    origin: env.RP_ORIGIN || `https://${env.RP_ID}`,
    approveUrl: env.DEPLOY_APPROVE_URL || (issuer ? `${issuer}/deploy` : undefined),
    mailer: mailerOf(env),
    push: async (note) => (await devicesFor(env)).push(note)
  });
}

export function wakeFor(env: Env): Wake {
  return new Wake({
    db: env.DB,
    target: parseWakeTarget(env.WAKE_PR),
    root: env.SEAL_ROOT_KEY && env.SEAL_ROOT_KEY.length >= 32 ? env.SEAL_ROOT_KEY : null,
    approvers: ownersOf(parseApprovers(env.APPROVERS)),
    rpId: env.RP_ID,
    origin: env.RP_ORIGIN || `https://${env.RP_ID}`,
    url: apiUrl(env)
  });
}

export async function ciFor(env: Env): Promise<Ci> {
  const rules = await ciRules(env);
  return new Ci({
    db: env.DB,
    rules,
    deploys: rules.some((rule) => rule.approval) ? await deploysFor(env, rules) : null,
    audience: env.CI_AUDIENCE || String(env.ISSUER_URL || "").replace(/\/$/, ""),
    cloudflare: cloudflareIssuer(env),
    signingKey: await signingKey(env.CI_SIGNING_KEY || env.GRANT_SIGNING_KEY),
    mailer: mailerOf(env),
    alerts: alertKinds(env)
  });
}

function wagRegistrations(env: Env): WagRegistration[] {
  try {
    return parseWagIssuers(env.WAG_ISSUERS);
  } catch (err) {
    console.error(`issuer: ${(err as Error).message}`);
    throw new HttpError(503, "wag_issuers_invalid", "WAG_ISSUERS is misconfigured");
  }
}

// The authorization server's issuer identifier: where this issuer's API is, {origin}{base}.
function apiUrl(env: Env): string {
  return `${env.RP_ORIGIN || `https://${env.RP_ID}`}${String(env.BASE_PATH || "").replace(/\/$/, "")}`;
}

export function wagFor(env: Env): WagServer | null {
  const registrations = wagRegistrations(env);
  if (!registrations.length) return null;
  return new WagServer({ db: env.DB, registrations, issuer: apiUrl(env), secret: env.GRANT_SIGNING_KEY || null });
}

export async function issuerFor(env: Env): Promise<Issuer> {
  const origin = env.RP_ORIGIN || `https://${env.RP_ID}`;
  let wagOn = false;
  try { wagOn = parseWagIssuers(env.WAG_ISSUERS).length > 0; } catch { /* refused at the token endpoint */ }
  return new Issuer({
    wag: wagOn && env.GRANT_SIGNING_KEY ? { secret: env.GRANT_SIGNING_KEY, api: apiUrl(env), mcp: `${apiUrl(env)}/mcp` } : null,
    db: env.DB,
    manifest: (profile) => profileManifest(env.GRANT_MANIFEST, profile),
    profiles: () => profileNames(env.GRANT_MANIFEST),
    capabilities: () => capabilityNames(env.GRANT_MANIFEST),
    capability: (name) => capabilityInfo(env.GRANT_MANIFEST, name),
    anonymousRequests: env.ANONYMOUS_REQUESTS !== "false",
    approvers: parseApprovers(env.APPROVERS),
    memberProfiles: list(env.MEMBER_PROFILES),
    rpId: env.RP_ID,
    origin,
    issuer: String(env.ISSUER_URL || "").replace(/\/$/, ""),
    signingKey: await signingKey(env.GRANT_SIGNING_KEY),
    jwtKey: env.JWT_SIGNING_KEY ? await signingKey(env.JWT_SIGNING_KEY) : undefined,
    ciPublicKey: env.CI_SIGNING_KEY ? (await signingKey(env.CI_SIGNING_KEY))?.x ?? null : undefined,
    combinedJwt: env.JWT_COMBINED !== "false",
    previousPublicKeys: list(env.GRANT_PREVIOUS_PUBLIC_KEYS),
    gatewayAudience: env.GATEWAY_AUDIENCE || undefined,
    approveUrl: env.APPROVE_URL || undefined,
    anonymousTtlMs: Number(env.ANONYMOUS_TTL_MINUTES) > 0 ? Number(env.ANONYMOUS_TTL_MINUTES) * 60_000 : undefined,
    knownTtlMs: Number(env.KNOWN_TTL_HOURS) > 0 ? Number(env.KNOWN_TTL_HOURS) * 3_600_000 : undefined,
    maxLiveGrants: Number(env.MAX_LIVE_GRANTS) > 0 ? Math.floor(Number(env.MAX_LIVE_GRANTS)) : undefined,
    mintOnDemand: env.MINT_ON_DEMAND === "true",
    alerts: alertKinds(env),
    cloudflare: cloudflareIssuer(env),
    tailscale: env.TAILSCALE_OAUTH_CLIENT_ID && env.TAILSCALE_OAUTH_CLIENT_SECRET
      ? { api: String(env.TAILSCALE_API || "https://api.tailscale.com").replace(/\/$/, ""), clientId: env.TAILSCALE_OAUTH_CLIENT_ID, clientSecret: env.TAILSCALE_OAUTH_CLIENT_SECRET }
      : null,
    sealRoot: env.SEAL_ROOT_KEY && env.SEAL_ROOT_KEY.length >= 32 ? env.SEAL_ROOT_KEY : null,
    revoked: revokedPublisher(env.REVOCATIONS, env.REVOCATION_STORE_KEY),
    mailer: mailerOf(env),
    push: async (note) => (await devicesFor(env)).push(note),
    value: (service, key) => {
      const value = env[valueBinding(service, key)];
      return typeof value === "string" ? value : null;
    }
  });
}

// REVOCATION_UPSTREAMS strictly: unset or empty means none; anything else must be a JSON list (or comma separated) of
// https URLs, else it throws.
export function upstreamUrls(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  let items: unknown;
  if (Array.isArray(value)) items = value;
  else {
    const text = String(value).trim();
    if (!text) return [];
    if (text.startsWith("[")) {
      try { items = JSON.parse(text); } catch { throw new Error("not a JSON list"); }
    } else items = text.split(",").map((item) => item.trim());
  }
  if (!Array.isArray(items)) throw new Error("not a list");
  return items.map((item) => {
    let url: URL;
    try { url = new URL(String(item)); } catch { throw new Error(`not a URL: ${String(item).slice(0, 80)}`); }
    if (url.protocol !== "https:") throw new Error(`not https: ${url.host}`);
    return url.toString();
  });
}

async function upstreamRevoked(url: string): Promise<string[]> {
  const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000), cf: { cacheTtl: 30 } } as RequestInit);
  if (!res.ok) throw new Error(`${new URL(url).host}: HTTP ${res.status}`);
  const data: any = await res.json().catch(() => null);
  if (!Array.isArray(data?.revoked) || data.revoked.some((id: unknown) => typeof id !== "string")) throw new Error(`${new URL(url).host}: not a revocation list`);
  return data.revoked;
}

async function body(request: Request): Promise<any> {
  const text = await request.text();
  if (text.length > MAX_BODY) throw new HttpError(413, "body_too_large", "Request body is too large");
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "invalid_json", "Request body is not JSON");
  }
}

async function limited(env: Env, request: Request, bucket: string): Promise<boolean> {
  if (!env.RATE_LIMITER) return false;
  // Per place, not per address: one machine holds a whole IPv6 /64.
  const ip = originOf(request.headers.get("cf-connecting-ip") ?? "") || "unknown";
  const { success } = await env.RATE_LIMITER.limit({ key: `${bucket}:${ip}` });
  return !success;
}

function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, "bad_path", "Malformed path");
  }
}

function wellKnown(pathname: string, base: string, env: Env): Response {
  if (pathname.startsWith("/.well-known/oauth-")) return oauthWellKnown(pathname, base, env);
  let apps: string[];
  let paths: string[];
  try {
    apps = appleAppIds(list(env.APPLE_APP_IDS));
    paths = appLinkPaths(base, list(env.APPLE_APP_LINK_PATHS));
  } catch (err) {
    // A broken setting names no app rather than a wrong one.
    console.error(`issuer: ${(err as Error).message}`);
    return json(503, { error: "app_configuration_invalid" });
  }
  return appWellKnown(pathname, base, env, apps, paths);
}

function oauthWellKnown(pathname: string, base: string, env: Env): Response {
  const oauth = pathname.match(/^\/\.well-known\/(oauth-authorization-server|oauth-protected-resource)(\/.*)?$/);
  if (oauth) {
    // RFC 8414 and RFC 9728 put the path of the issuer or resource after the well-known name.
    const wag = wagFor(env);
    const rest = oauth[2] ?? "";
    const cache = { "cache-control": "public, max-age=300", "access-control-allow-origin": "*" };
    if (!wag) return json(404, { error: "not_found" });
    if (oauth[1] === "oauth-authorization-server" && rest === base) return json(200, wag.metadata(), cache);
    if (oauth[1] === "oauth-protected-resource" && rest === base) return json(200, wag.resourceMetadata("api"), cache);
    if (oauth[1] === "oauth-protected-resource" && rest === `${base}/mcp`) return json(200, wag.resourceMetadata("mcp"), cache);
  }
  return json(404, { error: "not_found" });
}

function appWellKnown(pathname: string, base: string, env: Env, apps: string[], paths: string[]): Response {
  if (pathname === "/.well-known/apple-app-site-association") {
    if (!apps.length) return json(404, { error: "not_found" });
    return json(200, appSiteAssociation(apps, paths), { "cache-control": "public, max-age=300" });
  }
  if (pathname === "/.well-known/shipkey.json") {
    const origin = env.RP_ORIGIN || `https://${env.RP_ID}`;
    let deployApprovals = false;
    // Provisioned deploy rules (provisioned.ts) always ask for an approval.
    try { deployApprovals = list(env.DEPLOY_RULES_KEYS).length > 0 || parseCiRules(env.CI_RULES).some((rule) => rule.approval === "passkey"); } catch { /* reported where the rules are used */ }
    const info: DeploymentInfo = {
      version: 1,
      name: env.RP_NAME || "shipkey issuer",
      rpId: env.RP_ID,
      origin,
      issuer: env.ISSUER_URL,
      api: `${origin}${base}`,
      gatewayAudience: env.GATEWAY_AUDIENCE || null,
      deployApprovals,
      apps,
      provisioner: httpsUrl(env.PROVISIONER_URL),
      gateway: httpsUrl(env.GATEWAY_URL),
      pushRelay: httpsUrl(env.PUSH_RELAY_URL),
      kind: env.DEPLOYMENT_KIND === "node" ? "node" : "workers"
    };
    return json(200, info, { "cache-control": "public, max-age=300", "access-control-allow-origin": "*" });
  }
  return json(404, { error: "not_found" });
}

async function route(request: Request, env: Env, ctx?: Context): Promise<Response> {
  const url = new URL(request.url);
  const base = String(env.BASE_PATH || "").replace(/\/$/, "");
  // At the root of the domain whatever the base path is: where iOS and a pairing app look.
  if (request.method === "GET" && url.pathname.startsWith("/.well-known/")) return wellKnown(url.pathname, base, env);
  if (base && url.pathname !== base && !url.pathname.startsWith(`${base}/`)) return json(404, { error: "not_found" });
  const path = url.pathname.slice(base.length) || "/";
  const method = request.method;

  if (path === "/healthz") return json(200, { ok: true, service: "shipkey-issuer" });
  if (path === "/" && method === "GET") {
    return new Response(approvalPage(base, env.RP_NAME || "Grants"), { headers: PAGE_HEADERS });
  }
  if (path === "/deploy" && method === "GET") {
    return new Response(deployPage(base), { headers: PAGE_HEADERS });
  }
  if (path === "/register" && method === "GET") {
    return new Response(registerPage(env.RP_ID, env.RP_NAME || "shipkey issuer"), { headers: PAGE_HEADERS });
  }
  if (path === "/config-key.json" && method === "GET") {
    const root = env.SEAL_ROOT_KEY && env.SEAL_ROOT_KEY.length >= 32 ? env.SEAL_ROOT_KEY : null;
    if (!root) return json(404, { error: "not_found" });
    return json(200, { publicKey: await configPublicKey(root), algorithm: "X25519", format: "sealed1" }, { "cache-control": "public, max-age=300" });
  }
  if (path === "/wake" && method === "GET") {
    const target = parseWakeTarget(env.WAKE_PR);
    return new Response(wakePage(base, target && `${target.owner}/${target.repo}`), { headers: { ...PAGE_HEADERS, "content-security-policy": WAKE_CSP } });
  }
  if (path === "/wake/created" && method === "GET") {
    if (await limited(env, request, "act")) return json(429, { error: "rate_limited" });
    const next = await wakeFor(env).created(url.searchParams.get("code") ?? "", url.searchParams.get("state") ?? "");
    return new Response(null, { status: 303, headers: { location: next, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  }
  if ((path === "/wake/status" || path === "/wake/setup" || path === "/wake/setup/options") && method === "POST") {
    if (await limited(env, request, "act")) return json(429, { error: "rate_limited" });
    const wake = wakeFor(env);
    if (path === "/wake/status") return json(200, await wake.status());
    return json(200, path === "/wake/setup" ? await wake.setup(await body(request)) : await wake.setupOptions());
  }
  if (path === "/pair" && method === "GET") {
    return new Response(pairPage(base), { headers: PAGE_HEADERS });
  }
  if (method === "POST" && (path.startsWith("/devices/") || path.startsWith("/app/"))) {
    if (await limited(env, request, path.startsWith("/app/") ? "app" : "act")) return json(429, { error: "rate_limited" });
    const devices = await devicesFor(env);
    if (path === "/devices/pair/options") return json(200, await devices.pairOptions(await body(request)));
    if (path === "/devices/pair") return json(200, await devices.pair(await body(request)));
    const remove = path.match(/^\/devices\/(dv-[0-9a-f]{20})\/remove(\/options)?$/);
    if (remove) return json(200, remove[2] ? await devices.removeOptions(remove[1]) : await devices.remove(remove[1], await body(request)));
    if (path === "/app/inbox" || path === "/app/unpair") {
      // The device signs the body as sent, so it is read once here.
      const text = await request.text();
      if (text.length > MAX_BODY) throw new HttpError(413, "body_too_large", "Request body is too large");
      const device = await devices.authenticate(request, text);
      let input: any = {};
      try { input = text.trim() ? JSON.parse(text) : {}; } catch { throw new HttpError(400, "invalid_json", "Request body is not JSON"); }
      return json(200, path === "/app/inbox" ? await devices.inbox(device, input) : await devices.unpair(device));
    }
    return json(404, { error: "not_found" });
  }
  if (path === "/oauth/token") {
    if (method !== "POST") return json(405, { error: "method_not_allowed" }, { allow: "POST" });
    if (await limited(env, request, "oauth")) return json(429, { error: "slow_down", error_description: "Too many token requests" }, { "retry-after": "10" });
    const wag = wagFor(env);
    if (!wag) return json(400, { error: "unsupported_grant_type", error_description: "This issuer accepts no workload authorization grants (WAG_ISSUERS is empty)" });
    const text = await request.text();
    if (text.length > MAX_BODY) return json(413, { error: "invalid_request", error_description: "Request body is too large" });
    try {
      return json(200, await wag.token(new URLSearchParams(text)), { pragma: "no-cache" });
    } catch (err) {
      if (!(err instanceof WagError)) throw err;
      // Who must act (WAG 7): the description says the owner or the platform. Logged, since Claude never shows it.
      console.log(JSON.stringify({ event: "wag_refused", error: err.code, reason: err.message }));
      return json(err.status, { error: err.code, error_description: err.message }, err.status === 503 ? { "retry-after": "30" } : {});
    }
  }

  const issuer = await issuerFor(env);

  if (path === "/mcp") {
    if (method === "POST" && await limited(env, request, "mcp")) return json(429, { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Rate limited" } });
    // An agent with a workload authorization grant sends its access token; a stale one is answered 401, so its
    // platform exchanges a new grant. With MCP_AUTH=required, a request that proves nothing is sent to the
    // authorization server's metadata (MCP authorization) instead of being served as a stranger.
    const challenge = `Bearer resource_metadata="${new URL(request.url).origin}/.well-known/oauth-protected-resource${base}/mcp"`;
    if (method === "POST") {
      let proven = false;
      try {
        // The identity itself, not just a header: an unknown key or a dead grant token proves nothing.
        proven = Boolean(await issuer.caller(mcpRequest(new Request(request.url, { headers: request.headers }))));
      } catch (err) {
        if (err instanceof HttpError && err.code === "invalid_token") return json(401, { error: "invalid_token" }, { "www-authenticate": `${challenge}, error="invalid_token"` });
        throw err;
      }
      if (env.MCP_AUTH === "required" && !proven && wagFor(env)) return json(401, { error: "unauthorized" }, { "www-authenticate": challenge });
    }
    let apps: string[] = [];
    try { apps = appleAppIds(list(env.APPLE_APP_IDS)); } catch { /* reported by the well-known documents */ }
    let deployApprovals = false;
    // Provisioned deploy rules (provisioned.ts) always ask for an approval.
    try { deployApprovals = list(env.DEPLOY_RULES_KEYS).length > 0 || parseCiRules(env.CI_RULES).some((rule) => rule.approval === "passkey"); } catch { /* reported where the rules are used */ }
    return handleMcp(request, {
      issuer,
      deploys: () => deploysFor(env),
      manifest: env.GRANT_MANIFEST,
      name: env.RP_NAME || "shipkey issuer",
      origin: env.RP_ORIGIN || `https://${env.RP_ID}`,
      base,
      approveUrl: env.APPROVE_URL || null,
      ticketSecret: env.GRANT_SIGNING_KEY || null,
      anonymousRequests: env.ANONYMOUS_REQUESTS !== "false",
      deployApprovals,
      apps
    }, body);
  }

  if (path === "/revoked" && method === "GET") {
    const own = await issuer.revokedIds();
    let upstreams: string[];
    try {
      upstreams = upstreamUrls(env.REVOCATION_UPSTREAMS);
    } catch (err) {
      // A broken setting must not read as "no upstream": the gateway would take our list as complete.
      console.error(`issuer: REVOCATION_UPSTREAMS: ${(err as Error).message}`);
      return json(503, { error: "revocation_upstreams_misconfigured" });
    }
    if (!upstreams.length) return json(200, { revoked: own }, { "cache-control": "public, max-age=30" });
    // While another issuer's tokens are still trusted (a migration), its revocations are published here too, so the
    // gateway needs one REVOCATION_URL. One that cannot be read fails the whole list: the gateway then keeps its last
    // list for a while and refuses everything after that, exactly as if it read the other issuer itself.
    try {
      const theirs = await Promise.all(upstreams.map(upstreamRevoked));
      return json(200, { revoked: [...new Set([...own, ...theirs.flat()])].sort() }, { "cache-control": "public, max-age=30" });
    } catch (err) {
      console.error(`issuer: revocation upstream unreadable: ${(err as Error).message}`);
      return json(503, { error: "revocation_upstream_unavailable" });
    }
  }
  if (path === "/jwks.json" && method === "GET") {
    return json(200, await issuer.jwks(), { "cache-control": "public, max-age=300" });
  }
  if (path === "/keys.json" && method === "GET") {
    return json(200, issuer.publicKeys(), { "cache-control": "public, max-age=300" });
  }
  if (path === "/grants" && method === "POST") {
    if (await limited(env, request, "grants")) return json(429, { error: "rate_limited" });
    const { grant, claim } = await issuer.create(request, await body(request));
    return json(201, { ...grant, claim });
  }
  if (path === "/approvals/find" && method === "POST") {
    // The check code is the only thing standing between a stranger and a request's details: guessing is throttled.
    if (await limited(env, request, "find")) return json(429, { error: "rate_limited" });
    const found = await issuer.findByCode((await body(request)).code);
    // The page draws what is asked as icon tiles, grouped as the app does.
    return json(200, {
      ...found,
      permissions: permissionGroups(found.manifest),
      ...(found.choices ? { choices: found.choices.map((c) => ({ ...c, permissions: permissionGroups(c.manifest) })) } : {})
    });
  }
  if ((path === "/ci/token" || path === "/ci/sign") && method === "POST") {
    if (await limited(env, request, "ci")) return json(429, { error: "rate_limited" });
    const ci = await ciFor(env);
    if (path === "/ci/sign") return json(200, await ci.sign(request, await body(request)));
    const answer = await ci.token(request);
    // 202 while the commit waits for its approval: the run asks again with a fresh OIDC token.
    return json(answer.status === "approval_pending" ? 202 : 200, answer, answer.status === "approval_pending" ? { "retry-after": String(answer.retryAfterSeconds) } : {});
  }
  const approval = path.match(/^\/ci\/approvals\/([^/]+)(?:\/(approve|reject)(\/options)?)?$/);
  if (approval && method === "POST") {
    if (await limited(env, request, "act")) return json(429, { error: "rate_limited" });
    const deploys = await deploysFor(env);
    const id = decode(approval[1]);
    // What the page shows carries what the token may do as icon tiles.
    const shown = (view: Awaited<ReturnType<typeof deploys.view>>) => ({ ...view, permissions: cloudflareGroups(view.cloudflare) });
    if (!approval[2]) return json(200, shown(await deploys.view(id)));
    const action = approval[2] as DeployAction;
    if (!DEPLOY_ACTIONS.includes(action)) return json(404, { error: "not_found" });
    if (approval[3]) return json(200, await deploys.actionOptions(id, action));
    const decided = shown(await deploys.act(id, action, await body(request)));
    later(ctx, wakeFor(env).wake(id));
    return json(200, decided);
  }
  if (path === "/admin/list/options" && method === "POST") {
    if (await limited(env, request, "act")) return json(429, { error: "rate_limited" });
    return json(200, await issuer.listOptions());
  }
  if (path === "/admin/list" && method === "POST") {
    if (await limited(env, request, "act")) return json(429, { error: "rate_limited" });
    return json(200, await issuer.list(await body(request)));
  }
  if (path === "/admin/enroll/options" && method === "POST") {
    if (await limited(env, request, "act")) return json(429, { error: "rate_limited" });
    return json(200, await issuer.enrollOptions(await body(request)));
  }
  if (path === "/admin/enroll" && method === "POST") {
    if (await limited(env, request, "act")) return json(429, { error: "rate_limited" });
    return json(200, await issuer.enroll(await body(request)));
  }
  let match = path.match(/^\/grants\/([^/]+)$/);
  if (match && method === "GET") {
    const partial = request.headers.get("x-grant-partial") === "1" || url.searchParams.get("partial") === "1";
    return json(200, await issuer.claim(decode(match[1]), request.headers.get("x-grant-claim") ?? "", partial));
  }
  match = path.match(/^\/grants\/([^/]+)\/why$/);
  if (match && method === "POST") {
    if (await limited(env, request, "grants")) return json(429, { error: "rate_limited" });
    return json(200, await issuer.explain(decode(match[1]), request.headers.get("x-grant-claim") ?? "", await body(request)));
  }
  match = path.match(/^\/grants\/([^/]+)\/mint\/(cloudflare|tailscale)$/);
  if (match && method === "POST") {
    if (await limited(env, request, "grants")) return json(429, { error: "rate_limited" });
    return json(200, await issuer.mint(request, decode(match[1]), match[2] as "cloudflare" | "tailscale"));
  }
  match = path.match(/^\/grants\/([^/]+)\/(approve|confirm|reject|revoke)(\/options)?$/);
  if (match && method === "POST") {
    if (await limited(env, request, "act")) return json(429, { error: "rate_limited" });
    const id = decode(match[1]);
    const action = match[2] as Action;
    if (!ACTIONS.includes(action)) return json(404, { error: "not_found" });
    const input = await body(request);
    if (match[3]) return json(200, await issuer.actionOptions(id, action, input));
    const done = await issuer.act(id, action, input);
    // A member's confirmation decides nothing, and nobody waits for a revocation.
    if (action === "approve" || action === "reject") later(ctx, wakeFor(env).wake(id));
    return json(200, done);
  }
  match = path.match(/^\/services\/([^/]+)\/env$/);
  if (match && method === "GET") {
    const values = await issuer.readEnv(request, decode(match[1]));
    if (url.searchParams.get("format") === "json") return json(200, values);
    const text = Object.entries(values).map(([key, value]) => `${key}=${shellQuote(value)}`).join("\n");
    return new Response(`${text}\n`, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
  }
  match = path.match(/^\/services\/([^/]+)\/keys\/([^/]+)$/);
  if (match && method === "GET") {
    const value = await issuer.readKey(request, decode(match[1]), decode(match[2]));
    return new Response(value, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
  }
  return json(404, { error: "not_found" });
}

// The push relay (packages/push-relay) served on its own host by this deployment, which already holds the app's push
// key: self-hosted nodes notify the published app through it. Only the relay answers on that host. Its ticket key is
// derived from SEAL_ROOT_KEY under a label of its own, so it needs no secret of its own; the served apps are
// APPLE_APP_IDS, whose prefix is the push key's team.
const relayKeys = new Map<string, Promise<string>>();
function relayTicketKey(root: string): Promise<string> {
  let key = relayKeys.get(root);
  if (!key) {
    key = (async () => {
      const mac = await crypto.subtle.importKey("raw", new TextEncoder().encode(root), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", mac, new TextEncoder().encode("shipkey/push-relay-ticket/v1")));
      return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    })();
    relayKeys.set(root, key);
  }
  return key;
}

export async function relayEnv(env: Env): Promise<RelayEnv> {
  let apps: string[] = [];
  try { apps = appleAppIds(list(env.APPLE_APP_IDS)); } catch { /* reported by the well-known documents */ }
  const teams = [...new Set(apps.map((app) => app.slice(0, app.indexOf("."))))];
  const root = env.SEAL_ROOT_KEY;
  return {
    APNS_KEY: (env.APNS_KEY_ID && (await secretOrSealed(env, "APNS_KEY"))) || undefined,
    APNS_KEY_ID: env.APNS_KEY_ID,
    // One push key belongs to one team: with apps of several teams the relay stays off.
    APNS_TEAM_ID: teams.length === 1 ? teams[0] : undefined,
    TICKET_KEY: root && root.length >= 32 ? await relayTicketKey(root) : undefined,
    BUNDLE_IDS: apps.map((app) => app.slice(app.indexOf(".") + 1)),
    RATE_LIMITER: env.RATE_LIMITER
  };
}

export default {
  async fetch(request: Request, env: Env, ctx?: Context): Promise<Response> {
    if (env.PUSH_RELAY_HOST && new URL(request.url).hostname === env.PUSH_RELAY_HOST) {
      return relay.fetch(request, await relayEnv(env));
    }
    try {
      return await route(request, env, ctx);
    } catch (err) {
      if (err instanceof HttpError) {
        return json(err.status, { error: err.code, message: err.message }, err.code === "invalid_token" ? { "www-authenticate": 'Bearer error="invalid_token"' } : {});
      }
      console.error(`issuer: ${(err as Error).stack || err}`);
      return json(500, { error: "internal_error" });
    }
  },

  async scheduled(_event: unknown, env: Env): Promise<void> {
    const issuer = await issuerFor(env);
    try { await issuer.revokeGone(); } catch (err) { console.error(`issuer: environments of removed people: ${(err as Error).message}`); }
    // Before the upkeep, so nothing that fails there keeps the gateway's copy of the list from being renewed.
    await issuer.publishRevoked();
    const pending: Record<string, string[]> = await issuer.sweep();
    try {
      pending.ciTokensPending = await (await ciFor(env)).sweep();
      await (await deploysFor(env)).sweep();
    } catch (err) {
      console.error(`issuer: CI sweep skipped: ${(err as Error).message}`);
    }
    try {
      const digest = await issuer.digest();
      if (digest !== "not_due" && digest !== "already_sent") console.log(JSON.stringify({ event: "weekly_digest", result: digest }));
    } catch (err) {
      console.error(`issuer: weekly digest skipped: ${(err as Error).message}`);
    }
    for (const [what, ids] of Object.entries(pending)) if (ids.length) console.error(`issuer: ${what}: ${ids.join(", ")}`);
  }
};
