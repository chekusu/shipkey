// The upstream APIs a gateway reaches. Each one names the secret it injects (a Worker secret of the same name) and how
// that provider expects its key. Agents point their SDK's base URL at https://<gateway>/<provider> and put their grant
// token where the SDK puts the API key; the gateway swaps it for the real key, so the key itself never enters the
// agent's environment.
//
// PRESETS below are generic defaults for well-known APIs. Which of them a deployment serves, and any change to them
// (another region's base URL, another secret name, path rules), is the deployment's own configuration: the PROVIDERS
// variable (see README.md). Nothing about a particular deployment belongs in this file.

import { parseJwtSigning, type JwtSigning } from "./jwt";

export type Inject =
  | { type: "bearer" }                       // Authorization: Bearer <key>
  | { type: "prefix"; prefix: string }        // Authorization: <prefix> <key>   (fal: "Key")
  | { type: "header"; name: string }          // <name>: <key>
  | { type: "query"; name: string };          // ?<name>=<key>

// A request the provider route accepts or refuses: any of `methods` (all when absent) on a path that starts with `path`.
export interface Rule {
  methods?: string[];
  path: string;
  // Only for grants of these origins ("test", "prod": the trusted key's origin, README "Key pools"). Unset: every grant.
  // A grant whose key has no origin is never matched by a rule that names origins.
  origins?: string[];
  // Skipped for a grant that names this scope among its providers: a deny rule lifted by an approval. The scope need not
  // be a route ("openai-media": the issuer adds it to a grant only after the owner approved spending on it).
  unless?: string;
}

// What a rule may look at in the grant: its origin and the providers (and scopes) it names.
export interface RuleGrant {
  origin?: string;
  p: string[];
}

export interface Provider {
  base: string;
  key: string;
  inject: Inject[];
  // Accept the grant token in the query string too (?key=, ?api_key=). Off unless the provider's SDKs need it: a
  // token in a URL ends up in logs more easily than one in a header.
  queryToken?: boolean;
  // Accept the grant token as a WebSocket subprotocol "<protocolToken><token>", for browser clients that cannot set
  // headers (OpenAI Realtime: "openai-insecure-api-key."). That subprotocol is never passed on.
  protocolToken?: string;
  // When present, only these requests are forwarded.
  allow?: Rule[];
  // These requests are never forwarded (checked before allow): key management, billing, account deletion, ...
  deny?: Rule[];
  // The secret is a private key: the gateway signs a short-lived JWT with it and injects that instead (jwt.ts).
  jwt?: JwtSigning;
  // The name of a Cloudflare federated credential binding (wrangler `federated_credentials`, provider "openai",
  // "anthropic", "aws" or "gcp"). When the Worker has it, requests go out through env[binding].fetch(): Cloudflare
  // exchanges a short-lived OIDC token for the provider's credential outside the Worker, so no long-lived key is
  // stored and none is in the gateway's memory. `key` is still used for what the binding cannot carry (WebSocket
  // upgrades) and while the binding is not deployed; a key pool for the grant's origin wins over the binding.
  binding?: string;
}

export const PRESETS: Record<string, Provider> = {
  // Anthropic's SDKs send the key as x-api-key (or Authorization: Bearer with ANTHROPIC_AUTH_TOKEN); both are read
  // and stripped. anthropic-version and anthropic-beta pass through. Organization (admin) endpoints are never forwarded.
  anthropic: { base: "https://api.anthropic.com", key: "ANTHROPIC_API_KEY", inject: [{ type: "header", name: "x-api-key" }], deny: [{ path: "/v1/organizations" }] },
  openai: { base: "https://api.openai.com", key: "OPENAI_API_KEY", inject: [{ type: "bearer" }], protocolToken: "openai-insecure-api-key." },
  xai: { base: "https://api.x.ai", key: "XAI_API_KEY", inject: [{ type: "bearer" }] },
  deepseek: { base: "https://api.deepseek.com", key: "DEEPSEEK_API_KEY", inject: [{ type: "bearer" }] },
  openrouter: { base: "https://openrouter.ai/api", key: "OPENROUTER_API_KEY", inject: [{ type: "bearer" }] },
  trustedrouter: { base: "https://api.trustedrouter.com", key: "TRUSTEDROUTER_API_KEY", inject: [{ type: "bearer" }] },
  // Volcano Engine Ark. Other regions use the same paths on another host: override `base` in PROVIDERS.
  ark: { base: "https://ark.cn-beijing.volces.com", key: "ARK_API_KEY", inject: [{ type: "bearer" }] },
  gemini: { base: "https://generativelanguage.googleapis.com", key: "GEMINI_API_KEY", inject: [{ type: "header", name: "x-goog-api-key" }], queryToken: true },
  elevenlabs: { base: "https://api.elevenlabs.io", key: "ELEVENLABS_API_KEY", inject: [{ type: "header", name: "xi-api-key" }] },
  fish: { base: "https://api.fish.audio", key: "FISH_AUDIO_KEY", inject: [{ type: "bearer" }] },
  fal: { base: "https://fal.run", key: "FAL_KEY", inject: [{ type: "prefix", prefix: "Key" }] },
  "fal-queue": { base: "https://queue.fal.run", key: "FAL_KEY", inject: [{ type: "prefix", prefix: "Key" }] },
  "fal-rest": { base: "https://rest.alpha.fal.ai", key: "FAL_KEY", inject: [{ type: "prefix", prefix: "Key" }] },
  runpod: { base: "https://api.runpod.ai", key: "RUNPOD_KEY", inject: [{ type: "bearer" }] },
  // RunPod's REST API is api.runpod.io/v2 (v1 at rest.runpod.io is gone); its GraphQL API reads the key from ?api_key=.
  "runpod-rest": { base: "https://api.runpod.io", key: "RUNPOD_KEY", inject: [{ type: "bearer" }] },
  "runpod-graphql": { base: "https://api.runpod.io", key: "RUNPOD_KEY", inject: [{ type: "bearer" }, { type: "query", name: "api_key" }], queryToken: true },
  // App Store Connect API: the secret is the .p8 key (or {"kid","iss","key"}); the gateway signs the 20-minute ES256
  // JWT Apple asks for. Team members and invitations are never reached through it.
  asc: {
    base: "https://api.appstoreconnect.apple.com",
    key: "ASC_PRIVATE_KEY",
    inject: [{ type: "bearer" }],
    jwt: { alg: "ES256", aud: "appstoreconnect-v1", ttlSeconds: 1200 },
    deny: [{ path: "/v1/users" }, { path: "/v1/userInvitations" }]
  },
  browseruse: {
    base: "https://api.browser-use.com",
    key: "BROWSERUSE_API_KEY",
    inject: [{ type: "bearer" }, { type: "header", name: "x-browser-use-api-key" }]
  }
};

// Every place an SDK may put its API key. The gateway looks for the grant token in the headers (and, for providers with
// queryToken, the query) and strips all of them before it forwards, so nothing the agent sent as a credential reaches
// the provider. Header and query names a configured provider injects into are added to these.
export const CREDENTIAL_HEADERS = ["authorization", "x-api-key", "x-goog-api-key", "xi-api-key", "x-browser-use-api-key", "api-key"];
export const CREDENTIAL_QUERY = ["key", "api_key"];

const NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;
const SECRET = /^[A-Z][A-Z0-9_]{0,63}$/;
const HEADER = /^[A-Za-z0-9-]{1,64}$/;
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

function fail(message: string): never {
  throw new Error(message);
}

function rules(value: unknown, label: string): Rule[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) fail(`${label} must be a list`);
  return value.map((item, index) => {
    const rule = item as Rule;
    if (!rule || typeof rule.path !== "string" || !rule.path.startsWith("/")) fail(`${label}[${index}].path must start with /`);
    const methods = rule.methods?.map((method) => String(method).toUpperCase());
    if (methods?.some((method) => !METHODS.has(method))) fail(`${label}[${index}].methods has an unknown method`);
    if (rule.origins !== undefined && (!Array.isArray(rule.origins) || !rule.origins.length || rule.origins.some((o) => typeof o !== "string" || !NAME.test(o)))) {
      fail(`${label}[${index}].origins must list origin names`);
    }
    if (rule.unless !== undefined && (typeof rule.unless !== "string" || !NAME.test(rule.unless))) fail(`${label}[${index}].unless must be a scope name`);
    return {
      ...(methods ? { methods } : {}),
      path: rule.path,
      ...(rule.origins ? { origins: [...rule.origins] } : {}),
      ...(rule.unless ? { unless: rule.unless } : {})
    };
  });
}

function bindingName(name: string, value: unknown, jwt: unknown): string {
  if (typeof value !== "string" || !SECRET.test(value)) fail(`${name}: binding must be a binding name like OPENAI_FEDERATED`);
  if (jwt !== undefined && jwt !== null) fail(`${name}: binding and jwt cannot be used together`);
  return value;
}

function provider(name: string, value: unknown): Provider {
  const preset = Object.hasOwn(PRESETS, name) ? PRESETS[name] : undefined;
  if (value === true) return preset ?? fail(`${name}: no preset of that name; give base, key and inject`);
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`${name}: must be true or an object`);
  const merged = { ...preset, ...(value as Partial<Provider>) };
  let base: URL;
  try { base = new URL(String(merged.base)); } catch { fail(`${name}: base is not a URL`); }
  if (base.protocol !== "https:" || base.search || base.hash || base.username || base.password) fail(`${name}: base must be a plain https URL`);
  if (typeof merged.key !== "string" || !SECRET.test(merged.key)) fail(`${name}: key must be a secret name like OPENAI_API_KEY`);
  if (!Array.isArray(merged.inject) || !merged.inject.length) fail(`${name}: inject must list how the key is sent`);
  const inject = merged.inject.map((item): Inject => {
    if (item?.type === "bearer") return { type: "bearer" };
    if (item?.type === "prefix" && HEADER.test(String(item.prefix))) return { type: "prefix", prefix: item.prefix };
    if ((item?.type === "header" || item?.type === "query") && HEADER.test(String(item.name))) return { type: item.type, name: item.name };
    return fail(`${name}: unknown inject entry`);
  });
  return {
    base: base.toString().replace(/\/$/, ""),
    key: merged.key,
    inject,
    ...(merged.queryToken ? { queryToken: true } : {}),
    ...(merged.protocolToken !== undefined && merged.protocolToken !== null && merged.protocolToken !== ""
      ? { protocolToken: /^[A-Za-z0-9._-]{1,64}$/.test(String(merged.protocolToken)) ? String(merged.protocolToken) : fail(`${name}: protocolToken must be a subprotocol prefix`) }
      : {}),
    ...(merged.allow !== undefined ? { allow: rules(merged.allow, `${name}.allow`) } : {}),
    ...(merged.deny !== undefined ? { deny: rules(merged.deny, `${name}.deny`) } : {}),
    ...(merged.jwt !== undefined && merged.jwt !== null ? { jwt: parseJwtSigning(name, merged.jwt) } : {}),
    ...(merged.binding !== undefined && merged.binding !== null && merged.binding !== ""
      ? { binding: bindingName(name, merged.binding, merged.jwt) }
      : {})
  };
}

export interface Routes {
  providers: Record<string, Provider>;
  credentialHeaders: string[];
  credentialQuery: string[];
}

// The routes of a deployment, from its PROVIDERS variable: a JSON object of name -> true (the preset as it is) or an
// object (a preset with changes, or a whole provider of the deployment's own). Unset or empty: every preset. Throws on
// a configuration it does not understand, so a typo stops the gateway instead of opening a route nobody meant.
export function configuredRoutes(raw: unknown): Routes {
  const text = typeof raw === "string" ? raw.trim() : "";
  let wanted: Record<string, unknown>;
  if (!text) wanted = Object.fromEntries(Object.keys(PRESETS).map((name) => [name, true]));
  else {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { fail("PROVIDERS is not JSON"); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) fail("PROVIDERS must be a JSON object");
    wanted = parsed as Record<string, unknown>;
  }
  const providers: Record<string, Provider> = {};
  for (const [name, value] of Object.entries(wanted)) {
    if (!NAME.test(name)) fail(`${name}: provider names are lowercase letters, digits and dashes`);
    if (value === false || value === null) continue;
    providers[name] = provider(name, value);
  }
  const headers = new Set(CREDENTIAL_HEADERS);
  const query = new Set(CREDENTIAL_QUERY);
  for (const item of Object.values(providers)) {
    for (const inject of item.inject) {
      if (inject.type === "header") headers.add(inject.name.toLowerCase());
      if (inject.type === "query") query.add(inject.name);
    }
  }
  return { providers, credentialHeaders: [...headers], credentialQuery: [...query] };
}

// Whether a request may be forwarded under the provider's rules. `path` is the path after /<provider>, each segment
// percent-decoded, so an encoded letter cannot slip past a rule. deny is matched without regard to case.
// `grant`: the caller's grant, for rules that name origins (never matched without it) or unless (never lifted without it).
export function ruleAllows(item: Provider, method: string, path: string, grant?: RuleGrant): boolean {
  const applies = (rule: Rule) =>
    (!rule.origins || (!!grant?.origin && rule.origins.includes(grant.origin))) && !(rule.unless && grant?.p.includes(rule.unless));
  const hit = (rule: Rule, text: string, prefix: string) =>
    applies(rule) && (!rule.methods || rule.methods.includes(method.toUpperCase())) && text.startsWith(prefix);
  if (item.deny?.some((rule) => hit(rule, path.toLowerCase(), rule.path.toLowerCase()))) return false;
  if (item.allow && !item.allow.some((rule) => hit(rule, path, rule.path))) return false;
  return true;
}
