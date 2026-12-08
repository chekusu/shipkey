// Workload Authorization Grant (WAG, draft-carleton-workload-authz-grant): agent platforms such as Claude Managed
// Agents and Claude Tag give each agent a short-lived JWT signed by the platform's Workload Identity Provider. The
// issuer accepts it as the agent's identity, in place of an environment key or an enrolment code:
//
//   POST {base}/oauth/token   grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=<WAG>&resource=<…>
//       -> {"access_token": "skwa1.…", "token_type": "Bearer", "expires_in": 300}
//
// The access token says which agent this is, for this issuer's API ({base}) or its MCP server ({base}/mcp), and
// nothing more: it holds no credential and approves nothing. Each agent is an environment of its own
// (wag-<registration>-<hash of sub>), and its first request waits for the owner's passkey like any known
// environment's (it is mailed, with the agent's nickname). Once approved, a fresh access token renews it inside the
// approved window the way the environment key does. Revoking the environment ends that: the next request waits again.
//
// Which platforms are trusted is configuration (WAG_ISSUERS), one registration per Workload Identity Provider, made
// once by the owner; no agent is registered. Checks on every assertion (WAG section 6.1, and Anthropic's notes for
// Managed Agents and Claude Tag): the typ header, the registration by iss (and a tenant claim where one issuer
// serves many organizations), the signature under that issuer's keys only (from its discovery document, never from
// the token), alg the key's own (ES256, EdDSA or RS256; never none or HMAC), aud this issuer alone, nbf/exp with a
// minute of skew, a short lifetime, the allowed subjects, and jti once.

import { b64urlDecode, b64urlEncode, randomB64, sha256, utf8 } from "./crypto";
import type { D1Database } from "./db";

export const JWT_BEARER = "urn:ietf:params:oauth:grant-type:jwt-bearer";
export const WAG_PROFILE = "urn:ietf:params:oauth:grant-profile:wag";
export const WAG_TYP = "oauth-wag+jwt";
export const ACCESS_PREFIX = "skwa1.";
export const ACCESS_SECONDS = 300;          // Claude Tag caches a token of 5 minutes to a day; WAG wants it short
const SKEW = 60;
const MAX_ASSERTION_SECONDS = 3600;         // Managed Agents: 45 s; Claude Tag: 10 min
const DEFAULT_MAX_AGENTS = 100;

export interface WagRegistration {
  name: string;                             // [a-z0-9-], part of the agents' environment names
  issuer: string;                           // iss, matched exactly
  claim: { name: string; value: string } | null;   // where one issuer serves many organizations: e.g. tenant
  subjects: string[] | null;                // allowed sub values; a trailing * matches a prefix. null: every agent
  typ: string[];                            // accepted typ headers (default oauth-wag+jwt)
  jwksUri: string | null;                   // default: jwks_uri of the issuer's discovery document
  maxAgents: number;                        // agents (distinct sub) this registration may bring (default 100)
}

export class WagError extends Error {
  constructor(public code: "invalid_request" | "invalid_grant" | "invalid_target" | "unsupported_grant_type", message: string, public status = 400) {
    super(message);
  }
}

const NAME = /^[a-z0-9][a-z0-9-]{0,19}$/;

function httpsUrl(value: unknown, where: string): string {
  let url: URL;
  try { url = new URL(String(value)); } catch { throw new Error(`${where} is not a URL`); }
  if (url.protocol !== "https:" || url.search || url.hash || url.username || url.password) throw new Error(`${where} must be an https URL without query or fragment`);
  return String(value);
}

export function parseWagIssuers(value: unknown): WagRegistration[] {
  let list = value;
  if (typeof list === "string") {
    if (!list.trim()) return [];
    try { list = JSON.parse(list); } catch { throw new Error("WAG_ISSUERS is not JSON"); }
  }
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new Error("WAG_ISSUERS must be a list");
  const regs = list.map((raw: any, i): WagRegistration => {
    const where = `WAG_ISSUERS[${i}]`;
    if (typeof raw?.name !== "string" || !NAME.test(raw.name)) throw new Error(`${where}.name must be 1-20 lowercase letters, digits and dashes`);
    const issuer = httpsUrl(raw.issuer, `${where}.issuer`);
    let claim: WagRegistration["claim"] = null;
    if (raw.claim !== undefined) {
      if (typeof raw.claim?.name !== "string" || !raw.claim.name || typeof raw.claim.value !== "string" || !raw.claim.value) {
        throw new Error(`${where}.claim needs a name and a value`);
      }
      claim = { name: raw.claim.name, value: raw.claim.value };
    }
    let subjects: string[] | null = null;
    if (raw.subjects !== undefined) {
      if (!Array.isArray(raw.subjects) || !raw.subjects.length || raw.subjects.some((s: unknown) => typeof s !== "string" || !s || s === "*")) {
        throw new Error(`${where}.subjects must list subjects (a trailing * matches a prefix)`);
      }
      subjects = [...raw.subjects];
    }
    const typ = raw.typ === undefined ? [WAG_TYP] : Array.isArray(raw.typ) && raw.typ.length && raw.typ.every((t: unknown) => typeof t === "string" && t) ? [...raw.typ] : null;
    if (!typ) throw new Error(`${where}.typ must list the accepted typ headers`);
    const maxAgents = raw.maxAgents === undefined ? DEFAULT_MAX_AGENTS : Number(raw.maxAgents);
    if (!(Number.isInteger(maxAgents) && maxAgents >= 1 && maxAgents <= 10_000)) throw new Error(`${where}.maxAgents must be 1-10000`);
    return { name: raw.name, issuer, claim, subjects, typ, jwksUri: raw.jwksUri === undefined ? null : httpsUrl(raw.jwksUri, `${where}.jwksUri`), maxAgents };
  });
  // An assertion must match at most one registration (WAG 6.1): one issuer twice only with a claim that tells them apart.
  const names = new Set<string>();
  for (const reg of regs) {
    if (names.has(reg.name)) throw new Error(`WAG_ISSUERS: duplicate name ${reg.name}`);
    names.add(reg.name);
    const same = regs.filter((other) => other.issuer === reg.issuer);
    if (same.length > 1 && (same.some((other) => !other.claim || other.claim.name !== reg.claim?.name)
      || new Set(same.map((other) => other.claim!.value)).size !== same.length)) {
      throw new Error(`WAG_ISSUERS: ${reg.issuer} is registered more than once without one claim that tells them apart`);
    }
  }
  return regs;
}

// ---------------------------------------------------------------------------------------------------------------
// The issuers' keys: from the jwks_uri of the discovery document under the issuer identifier, whose issuer must be
// that identifier. Re-read every 10 minutes, and at once (at most every 30 seconds) for a kid we do not know.

type Fetch = typeof fetch;
interface Key { key: CryptoKey; alg: string }
const keyCache = new Map<string, { keys: Map<string, Key>; fetchedAt: number }>();

export function resetWagKeys(): void {
  keyCache.clear();
}

async function getJson(f: Fetch, url: string): Promise<any> {
  const res = await f(url, { redirect: "manual", headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new WagError("invalid_grant", `the platform's keys cannot be read (${new URL(url).host}: HTTP ${res.status})`, 503);
  return res.json().catch(() => null);
}

async function jwksUri(reg: WagRegistration, f: Fetch): Promise<string> {
  if (reg.jwksUri) return reg.jwksUri;
  const doc = await getJson(f, `${reg.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`);
  if (doc?.issuer !== reg.issuer) throw new WagError("invalid_grant", "the platform's discovery document names another issuer", 503);
  return httpsUrl(doc.jwks_uri, "jwks_uri");
}

async function importJwk(jwk: any): Promise<Key | null> {
  try {
    if (jwk?.kty === "EC" && jwk.crv === "P-256" && (!jwk.alg || jwk.alg === "ES256")) {
      return { alg: "ES256", key: await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, ext: true }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]) };
    }
    if (jwk?.kty === "OKP" && jwk.crv === "Ed25519" && (!jwk.alg || jwk.alg === "EdDSA" || jwk.alg === "Ed25519")) {
      return { alg: "EdDSA", key: await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x: jwk.x, ext: true }, { name: "Ed25519" }, false, ["verify"]) };
    }
    if (jwk?.kty === "RSA" && (!jwk.alg || jwk.alg === "RS256")) {
      return { alg: "RS256", key: await crypto.subtle.importKey("jwk", { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]) };
    }
  } catch { /* a key we cannot use is skipped */ }
  return null;
}

async function issuerKey(reg: WagRegistration, kid: string, f: Fetch, now: number): Promise<Key> {
  const cached = keyCache.get(reg.issuer);
  if (!cached || now - cached.fetchedAt > 600_000 || (!cached.keys.has(kid) && now - cached.fetchedAt > 30_000)) {
    const data = await getJson(f, await jwksUri(reg, f));
    const keys = new Map<string, Key>();
    for (const jwk of data?.keys ?? []) {
      if (typeof jwk?.kid !== "string" || (jwk.use && jwk.use !== "sig")) continue;
      const key = await importJwk(jwk);
      if (key) keys.set(jwk.kid, key);
    }
    keyCache.set(reg.issuer, { keys, fetchedAt: now });
  }
  const key = keyCache.get(reg.issuer)!.keys.get(kid);
  if (!key) throw new WagError("invalid_grant", "the assertion's kid is not one of the platform's keys");
  return key;
}

const VERIFY: Record<string, AlgorithmIdentifier | EcdsaParams> = {
  ES256: { name: "ECDSA", hash: "SHA-256" } as EcdsaParams,
  EdDSA: { name: "Ed25519" },
  RS256: { name: "RSASSA-PKCS1-v1_5" }
};

// ---------------------------------------------------------------------------------------------------------------

export interface WagAgent {
  registration: string;
  sub: string;
  env: string;
  nickname: string | null;
  jti: string;
  exp: number;
}

// The environment an agent is: its registration and a hash of its sub (WAG 4: records are kept per provider and sub).
export async function agentEnv(registration: string, sub: string): Promise<string> {
  const digest = await sha256(`${registration}\n${sub}`);
  return `wag-${registration}-${[...digest.subarray(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function decodePart(part: string): any {
  return JSON.parse(new TextDecoder().decode(b64urlDecode(part)));
}

function subjectAllowed(reg: WagRegistration, sub: string): boolean {
  if (!reg.subjects) return true;
  return reg.subjects.some((s) => (s.endsWith("*") ? sub.startsWith(s.slice(0, -1)) : sub === s));
}

// Verifies a WAG against the registrations and the audiences this issuer answers to. Does not record the jti.
export async function verifyWag(assertion: string, opts: { registrations: WagRegistration[]; audiences: string[]; now?: number; fetchImpl?: Fetch }): Promise<WagAgent> {
  const now = opts.now ?? Date.now();
  const parts = String(assertion || "").split(".");
  if (parts.length !== 3) throw new WagError("invalid_grant", "the assertion is not a JWT (the platform must fix this)");
  let header: any;
  let claims: any;
  try {
    header = decodePart(parts[0]);
    claims = decodePart(parts[1]);
  } catch {
    throw new WagError("invalid_grant", "the assertion is not a JWT (the platform must fix this)");
  }
  if (!claims || typeof claims !== "object" || typeof claims.iss !== "string") throw new WagError("invalid_grant", "the assertion names no issuer (the platform must fix this)");
  const matches = opts.registrations.filter((reg) => reg.issuer === claims.iss && (!reg.claim || claims[reg.claim.name] === reg.claim.value));
  if (matches.length !== 1) throw new WagError("invalid_grant", "this platform is not trusted here: the owner must register it in WAG_ISSUERS");
  const reg = matches[0];
  // typ compared case-insensitively, with or without "application/" (RFC 7515 4.1.9).
  const typ = String(header?.typ ?? "").toLowerCase().replace(/^application\//, "");
  if (!reg.typ.some((t) => t.toLowerCase().replace(/^application\//, "") === typ)) throw new WagError("invalid_grant", `the assertion's typ must be ${reg.typ.join(" or ")} (the platform must fix this)`);
  if (typeof header.alg !== "string" || !(header.alg in VERIFY) || typeof header.kid !== "string") throw new WagError("invalid_grant", "the assertion must be signed with ES256, EdDSA or RS256 and name its kid");
  const key = await issuerKey(reg, header.kid, opts.fetchImpl ?? fetch, now);
  if (key.alg !== header.alg) throw new WagError("invalid_grant", "the assertion's alg is not its key's");
  const ok = await crypto.subtle.verify(VERIFY[key.alg], key.key, b64urlDecode(parts[2]) as BufferSource, utf8(`${parts[0]}.${parts[1]}`) as BufferSource);
  if (!ok) throw new WagError("invalid_grant", "the assertion's signature does not verify");
  const aud = Array.isArray(claims.aud) ? (claims.aud.length === 1 ? claims.aud[0] : null) : claims.aud;
  if (typeof aud !== "string" || !opts.audiences.includes(aud)) throw new WagError("invalid_grant", `the assertion's aud must be ${opts.audiences[0]}`);
  const seconds = Math.floor(now / 1000);
  if (typeof claims.exp !== "number" || claims.exp + SKEW <= seconds) throw new WagError("invalid_grant", "the assertion has expired");
  if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || claims.nbf - SKEW > seconds)) throw new WagError("invalid_grant", "the assertion is not valid yet");
  if (typeof claims.iat !== "number" || claims.iat - SKEW > seconds) throw new WagError("invalid_grant", "the assertion has no valid iat");
  if (claims.exp - claims.iat > MAX_ASSERTION_SECONDS) throw new WagError("invalid_grant", "the assertion lives too long (at most an hour)");
  if (typeof claims.sub !== "string" || !claims.sub || claims.sub.length > 512) throw new WagError("invalid_grant", "the assertion names no agent (sub)");
  if (typeof claims.jti !== "string" || !claims.jti || claims.jti.length > 256) throw new WagError("invalid_grant", "the assertion has no jti");
  if (!subjectAllowed(reg, claims.sub)) throw new WagError("invalid_grant", "this agent is not allowed here: the owner must add it to the registration's subjects");
  // Display only, never an input to a decision (WAG 10).
  const nickname = typeof claims.nickname === "string" ? claims.nickname.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 64) || null : null;
  return { registration: reg.name, sub: claims.sub, env: await agentEnv(reg.name, claims.sub), nickname, jti: claims.jti, exp: claims.exp };
}

// ---------------------------------------------------------------------------------------------------------------
// Access tokens: skwa1.<claims>.<HMAC-SHA256>, the key derived from the issuer's signing key, so only this issuer
// makes or reads them. They name the agent's environment and the resource they are for, and expire in 5 minutes.

export interface AccessClaims {
  v: 1;
  env: string;
  reg: string;
  sub: string;
  aud: string;     // the resource: {origin}{base} or {origin}{base}/mcp
  exp: number;     // unix seconds
  nick?: string;
}

const macKeys = new Map<string, Promise<CryptoKey>>();

function macKey(secret: string): Promise<CryptoKey> {
  let key = macKeys.get(secret);
  if (!key) {
    key = (async () => {
      const base = await crypto.subtle.importKey("raw", utf8(secret) as BufferSource, "HKDF", false, ["deriveKey"]);
      return crypto.subtle.deriveKey(
        { name: "HKDF", hash: "SHA-256", salt: utf8("shipkey-issuer") as BufferSource, info: utf8("wag-access-v1") as BufferSource },
        base, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign", "verify"]
      );
    })();
    macKeys.set(secret, key);
  }
  return key;
}

export async function signAccessToken(secret: string, claims: AccessClaims): Promise<string> {
  const body = b64urlEncode(utf8(JSON.stringify({ ...claims, n: randomB64(6) })));
  const mac = await crypto.subtle.sign("HMAC", await macKey(secret), utf8(`${ACCESS_PREFIX}${body}`) as BufferSource);
  return `${ACCESS_PREFIX}${body}.${b64urlEncode(mac)}`;
}

// The claims of a valid access token for `audience`, or null.
export async function readAccessToken(secret: string, token: string, audience: string, now = Date.now()): Promise<AccessClaims | null> {
  if (!token.startsWith(ACCESS_PREFIX)) return null;
  const [body, mac, extra] = token.slice(ACCESS_PREFIX.length).split(".");
  if (!body || !mac || extra !== undefined) return null;
  let ok = false;
  try {
    ok = await crypto.subtle.verify("HMAC", await macKey(secret), b64urlDecode(mac) as BufferSource, utf8(`${ACCESS_PREFIX}${body}`) as BufferSource);
  } catch { return null; }
  if (!ok) return null;
  let claims: AccessClaims;
  try { claims = decodePart(body); } catch { return null; }
  if (claims?.v !== 1 || claims.aud !== audience || typeof claims.exp !== "number" || claims.exp <= Math.floor(now / 1000)) return null;
  return claims;
}

// The access token a request carries: x-cloud-wag-token, or Authorization: Bearer skwa1.… ("" for none).
export function accessToken(request: Request): string {
  const header = request.headers.get("x-cloud-wag-token");
  if (header) return header;
  const auth = request.headers.get("authorization") ?? "";
  return auth.startsWith(`Bearer ${ACCESS_PREFIX}`) ? auth.slice(7) : "";
}

// ---------------------------------------------------------------------------------------------------------------
// The token endpoint and the metadata documents.

export interface WagServerConfig {
  db: D1Database;
  registrations: WagRegistration[];
  issuer: string;          // this authorization server's issuer identifier: {origin}{base}
  secret: string | null;   // GRANT_SIGNING_KEY: the access tokens' key is derived from it
  now?: () => number;
  fetchImpl?: Fetch;
}

export function resources(issuer: string): { api: string; mcp: string } {
  return { api: issuer, mcp: `${issuer}/mcp` };
}

export class WagServer {
  constructor(private readonly config: WagServerConfig) {}

  private now(): number {
    return this.config.now?.() ?? Date.now();
  }

  get tokenEndpoint(): string {
    return `${this.config.issuer}/oauth/token`;
  }

  // RFC 8414, with the WAG grant profile (WAG 8).
  metadata() {
    return {
      issuer: this.config.issuer,
      token_endpoint: this.tokenEndpoint,
      grant_types_supported: [JWT_BEARER],
      authorization_grant_profiles_supported: [WAG_PROFILE],
      token_endpoint_auth_methods_supported: ["none"],
      response_types_supported: [],
      service_documentation: "https://github.com/chekusu/shipkey/tree/main/packages/issuer#workload-authorization-grant"
    };
  }

  // RFC 9728, for the API and the MCP server.
  resourceMetadata(which: "api" | "mcp") {
    const res = resources(this.config.issuer);
    return {
      resource: res[which],
      authorization_servers: [this.config.issuer],
      bearer_methods_supported: ["header"],
      resource_name: which === "mcp" ? "shipkey MCP server" : "shipkey issuer API"
    };
  }

  // POST /oauth/token: a WAG for an access token naming the agent.
  async token(form: URLSearchParams) {
    if (!this.config.secret) throw new WagError("invalid_request", "this issuer has no signing key yet", 503);
    const grantType = form.get("grant_type");
    if (grantType !== JWT_BEARER) throw new WagError("unsupported_grant_type", `grant_type must be ${JWT_BEARER}`);
    const assertion = form.get("assertion");
    if (!assertion) throw new WagError("invalid_request", "assertion is missing");
    const res = resources(this.config.issuer);
    const resource = form.get("resource") || res.api;
    if (resource !== res.api && resource !== res.mcp) throw new WagError("invalid_target", `resource must be ${res.api} or ${res.mcp}`);
    const now = this.now();
    const agent = await verifyWag(assertion, {
      registrations: this.config.registrations,
      audiences: [this.config.issuer, this.tokenEndpoint],
      now,
      fetchImpl: this.config.fetchImpl
    });
    const reg = this.config.registrations.find((r) => r.name === agent.registration)!;
    // Each assertion once (WAG 9 leaves it optional; Managed Agents asks for it).
    const db = this.config.db;
    await db.prepare("DELETE FROM wag_assertions WHERE expires_at <= ?").bind(now).run();
    const { meta } = await db.prepare("INSERT INTO wag_assertions (registration, jti, expires_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING")
      .bind(agent.registration, agent.jti, (agent.exp + SKEW) * 1000).run();
    if (meta.changes !== 1) throw new WagError("invalid_grant", "this assertion was already used");
    // New agents are accepted on their first assertion, up to a cap per registration (WAG 10).
    const known = await db.prepare("SELECT 1 AS k FROM wag_agents WHERE env = ?").bind(agent.env).first();
    if (!known) {
      const count = await db.prepare("SELECT COUNT(*) AS n FROM wag_agents WHERE registration = ?").bind(agent.registration).first<{ n: number }>();
      if ((count?.n ?? 0) >= reg.maxAgents) throw new WagError("invalid_grant", "this platform has brought as many agents as the owner allows (maxAgents)");
    }
    await db.prepare(
      `INSERT INTO wag_agents (env, registration, sub, nickname, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (env) DO UPDATE SET nickname = excluded.nickname, last_seen = excluded.last_seen`
    ).bind(agent.env, agent.registration, agent.sub, agent.nickname, now, now).run();
    const exp = Math.floor(now / 1000) + ACCESS_SECONDS;
    const token = await signAccessToken(this.config.secret, {
      v: 1, env: agent.env, reg: agent.registration, sub: agent.sub, aud: resource, exp, ...(agent.nickname ? { nick: agent.nickname } : {})
    });
    console.log(JSON.stringify({ event: "wag_token", registration: agent.registration, env: agent.env, resource, newAgent: !known }));
    return { access_token: token, token_type: "Bearer", expires_in: ACCESS_SECONDS, issued_token_type: "urn:ietf:params:oauth:token-type:access_token" };
  }
}
