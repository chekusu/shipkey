// Key pools: several keys of one provider behind the same route. A grant still names only the provider; the gateway
// picks the key. Pools exist for two reasons: to use up quota that comes with keys (a subscription plan's window, a
// gifted credit) before paying, and to keep going when one key is rate limited.
//
// Production and test keys never mix: a pool has one origin, and the signer's key rule says which origin its tokens
// use (KeyRule.origin), so a session token can never reach a production key, whatever the request says.
//
// Where pools come from: the POOLS variable (the deployment's own configuration), or a document a provisioner signs
// and writes to a KV store (POOL_STORE), so that the owner can change pools with a passkey and no deploy. See README.md,
// "Key pools".
import { b64urlDecode } from "./token";

export type MemberKind = "plan" | "credit" | "paid";
export type Origin = "prod" | "test";

export interface PoolMember {
  id: string;             // a name for logs and usage, never the key
  secret: string;         // the Worker secret that holds this member's key
  kind: MemberKind;       // plan: a subscription's quota that resets; credit: a one-off gift; paid: billed per use
  account?: string;       // which provider account the key belongs to (keys of one account share its limits)
  weight?: number;        // relative share among members of the same rank (default 1)
  creditExpires?: string; // credit: the date (YYYY-MM-DD, UTC) after which the gift is gone and the member is not used
  paused?: boolean;       // kept in the pool but not used
}

export interface Pool {
  provider: string;
  origin: Origin;
  members: PoolMember[];
}

export type Pools = Record<string, Pool>;

const POOL_NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;
const MEMBER_ID = /^[a-z0-9][a-z0-9._-]{0,40}$/;
const SECRET = /^[A-Z][A-Z0-9_]{0,63}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const KINDS = new Set(["plan", "credit", "paid"]);

function fail(message: string): never {
  throw new Error(message);
}

// Checks a pools object and returns it in canonical form. Throws on anything it does not understand, so a typo stops
// the pool instead of sending traffic where nobody meant it to go. `providers` are the routes the deployment serves.
export function parsePools(value: unknown, providers?: string[]): Pools {
  if (value === undefined || value === null || value === "") return {};
  let raw = value;
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch { fail("POOLS is not JSON"); }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("POOLS must be an object");
  const pools: Pools = {};
  const secretOrigin = new Map<string, Origin>();
  const seen = new Set<string>();
  for (const [name, item] of Object.entries(raw as Record<string, unknown>)) {
    if (!POOL_NAME.test(name)) fail(`${name}: pool names are lowercase letters, digits and dashes`);
    const pool = item as Record<string, unknown>;
    if (!pool || typeof pool !== "object" || Array.isArray(pool)) fail(`${name}: must be an object`);
    for (const field of Object.keys(pool)) if (!["provider", "origin", "members"].includes(field)) fail(`${name}.${field} is not a pool field`);
    if (typeof pool.provider !== "string" || !pool.provider) fail(`${name}.provider is missing`);
    if (providers && !providers.includes(pool.provider)) fail(`${name}: provider ${pool.provider} is not served`);
    if (pool.origin !== "prod" && pool.origin !== "test") fail(`${name}.origin must be "prod" or "test"`);
    const key = `${pool.provider}:${pool.origin}`;
    if (seen.has(key)) fail(`${name}: a second ${pool.origin} pool for ${pool.provider}`);
    seen.add(key);
    if (!Array.isArray(pool.members) || !pool.members.length) fail(`${name}.members must list at least one member`);
    const ids = new Set<string>();
    const members = pool.members.map((entry, index): PoolMember => {
      const where = `${name}.members[${index}]`;
      const m = entry as Record<string, unknown>;
      if (!m || typeof m !== "object" || Array.isArray(m)) fail(`${where} must be an object`);
      for (const field of Object.keys(m)) {
        if (!["id", "secret", "kind", "account", "weight", "creditExpires", "paused", "credit", "window", "limit", "terms", "note"].includes(field)) fail(`${where}.${field} is not a member field`);
      }
      if (typeof m.id !== "string" || !MEMBER_ID.test(m.id)) fail(`${where}.id must be a short name`);
      if (ids.has(m.id)) fail(`${where}: id ${m.id} twice`);
      ids.add(m.id);
      if (typeof m.secret !== "string" || !SECRET.test(m.secret)) fail(`${where}.secret must be a secret name like OPENAI_API_KEY`);
      // One key, one origin: the same secret in a production pool and a test pool would undo the separation.
      const before = secretOrigin.get(m.secret);
      if (before && before !== pool.origin) fail(`${where}: ${m.secret} is already in a ${before} pool`);
      secretOrigin.set(m.secret, pool.origin as Origin);
      if (typeof m.kind !== "string" || !KINDS.has(m.kind)) fail(`${where}.kind must be plan, credit or paid`);
      if (m.account !== undefined && (typeof m.account !== "string" || m.account.length > 80)) fail(`${where}.account must be text`);
      if (m.weight !== undefined && !(typeof m.weight === "number" && m.weight > 0 && m.weight <= 1000)) fail(`${where}.weight must be a positive number`);
      if (m.creditExpires !== undefined && (typeof m.creditExpires !== "string" || !DATE.test(m.creditExpires))) fail(`${where}.creditExpires must be YYYY-MM-DD`);
      if (m.paused !== undefined && typeof m.paused !== "boolean") fail(`${where}.paused must be true or false`);
      return {
        id: m.id,
        secret: m.secret,
        kind: m.kind as MemberKind,
        ...(m.account !== undefined ? { account: m.account as string } : {}),
        ...(m.weight !== undefined ? { weight: m.weight as number } : {}),
        ...(m.creditExpires !== undefined ? { creditExpires: m.creditExpires as string } : {}),
        ...(m.paused ? { paused: true } : {})
      };
    });
    pools[name] = { provider: pool.provider, origin: pool.origin as Origin, members };
  }
  return pools;
}

// The pool that serves a provider for an origin, if any.
export function poolFor(pools: Pools, provider: string, origin: Origin): { name: string; pool: Pool } | null {
  for (const [name, pool] of Object.entries(pools)) if (pool.provider === provider && pool.origin === origin) return { name, pool };
  return null;
}

// ---- the signed document -------------------------------------------------------------------------------------------

// What a provisioner writes to the store: {"doc": base64url(JSON {"v":1,"at":<ms>,"pools":{...}}), "sig": base64url}.
// The signature is Ed25519 over the ASCII bytes "shipkey-pools:v1." + doc, by a key in POOL_PUBLIC_KEYS.
export const POOL_SIGNING_CONTEXT = "shipkey-pools:v1.";

export interface PoolStore {
  get(key: string): Promise<string | null>;
}

const enc = new TextEncoder();
const keyCache = new Map<string, Promise<CryptoKey>>();
function importKey(raw: string): Promise<CryptoKey> {
  let key = keyCache.get(raw);
  if (!key) {
    key = crypto.subtle.importKey("raw", b64urlDecode(raw), { name: "Ed25519" }, false, ["verify"]);
    keyCache.set(raw, key);
  }
  return key;
}

// The pools of a stored document, or null when it is missing, malformed, unsigned or signed by a key not listed.
export async function verifyPoolDocument(text: string | null, publicKeys: string[], providers?: string[]): Promise<{ at: number; pools: Pools } | null> {
  if (!text) return null;
  let envelope: { doc?: unknown; sig?: unknown };
  try { envelope = JSON.parse(text); } catch { return null; }
  if (typeof envelope?.doc !== "string" || typeof envelope.sig !== "string") return null;
  let signature: Uint8Array;
  try { signature = b64urlDecode(envelope.sig); } catch { return null; }
  const signed = enc.encode(`${POOL_SIGNING_CONTEXT}${envelope.doc}`);
  let ok = false;
  for (const key of publicKeys) {
    try {
      if (await crypto.subtle.verify({ name: "Ed25519" }, await importKey(key), signature, signed)) { ok = true; break; }
    } catch { /* a malformed key does not stop the others */ }
  }
  if (!ok) return null;
  let doc: { v?: unknown; at?: unknown; pools?: unknown };
  try { doc = JSON.parse(new TextDecoder().decode(b64urlDecode(envelope.doc))); } catch { return null; }
  if (doc?.v !== 1 || typeof doc.at !== "number") return null;
  try {
    return { at: doc.at, pools: parsePools(doc.pools ?? {}, providers) };
  } catch (err) {
    console.error(`pools: the signed document is not valid: ${(err as Error).message}`);
    return null;
  }
}

// For tests and for signers written in JS.
export async function signPoolDocument(pools: unknown, privateKey: CryptoKey, at = Date.now()): Promise<string> {
  let bin = "";
  for (const byte of enc.encode(JSON.stringify({ v: 1, at, pools }))) bin += String.fromCharCode(byte);
  const doc = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, privateKey, enc.encode(`${POOL_SIGNING_CONTEXT}${doc}`)));
  let sbin = "";
  for (const byte of sig) sbin += String.fromCharCode(byte);
  return JSON.stringify({ doc, sig: btoa(sbin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") });
}

// ---- choosing a member ---------------------------------------------------------------------------------------------

// Members cooling down after a 429, an exhausted credit or a refused key, per isolate: pool:member -> until (ms).
// Each Cloudflare location learns on its own; a shared view of quotas is the next phase (a Durable Object per pool).
const cooldowns = new Map<string, number>();

export function resetCooldowns(): void {
  cooldowns.clear();
}

export function coolDown(pool: string, member: string, until: number): void {
  const before = cooldowns.get(`${pool}:${member}`) ?? 0;
  if (until > before) cooldowns.set(`${pool}:${member}`, until);
}

export function coolingUntil(pool: string, member: string, now: number): number {
  const until = cooldowns.get(`${pool}:${member}`) ?? 0;
  return until > now ? until : 0;
}

// The order members are tried in, best first, for one grant. Leaving out members that are paused, cooling down, past
// their credit's date, or whose secret is not set.
//
//   1. plan: quota that resets; unused, it is lost at the end of its window.
//   2. credit: one-off gifts, the one that runs out first (earliest creditExpires; undated ones after the dated).
//   3. paid.
//
// Within one rank the grant sticks to one member (rendezvous hashing on the grant id, weighted), so a session keeps
// hitting the same account and its prompt cache, and moves only when that member drops out.
export async function rankMembers(poolName: string, pool: Pool, gid: string, hasSecret: (secret: string) => boolean, now = Date.now()): Promise<PoolMember[]> {
  const today = new Date(now).toISOString().slice(0, 10);
  const usable = pool.members.filter((m) =>
    !m.paused && hasSecret(m.secret) && !coolingUntil(poolName, m.id, now) &&
    !(m.kind === "credit" && m.creditExpires && m.creditExpires < today)
  );
  const scored = await Promise.all(usable.map(async (m) => ({ m, score: await rendezvous(gid, m.id, m.weight ?? 1) })));
  const rank = (m: PoolMember) => (m.kind === "plan" ? 0 : m.kind === "credit" ? 1 : 2);
  scored.sort((a, b) => {
    if (rank(a.m) !== rank(b.m)) return rank(a.m) - rank(b.m);
    if (a.m.kind === "credit") {
      const ea = a.m.creditExpires ?? "9999-12-31";
      const eb = b.m.creditExpires ?? "9999-12-31";
      if (ea !== eb) return ea < eb ? -1 : 1;
    }
    return b.score - a.score;
  });
  return scored.map((item) => item.m);
}

// Weighted rendezvous score: -weight / ln(u), u uniform in (0,1) from sha256(gid, member).
async function rendezvous(gid: string, member: string, weight: number): Promise<number> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(`${gid}\n${member}`)));
  let n = 0;
  for (let i = 0; i < 6; i++) n = n * 256 + digest[i];
  const u = (n + 1) / (2 ** 48 + 2);
  return -weight / Math.log(u);
}

// ---- reading the provider's answer ---------------------------------------------------------------------------------

export type Verdict =
  | { kind: "ok" }
  | { kind: "rate_limited"; seconds: number }    // try another member now; this one again after `seconds`
  | { kind: "exhausted"; seconds: number }       // quota or credit used up
  | { kind: "key_refused"; seconds: number };    // the key itself was refused (revoked, rotated)

const MAX_COOLDOWN_SECONDS = 6 * 3600;

function retryAfterSeconds(headers: Headers, now: number): number | null {
  const value = headers.get("retry-after");
  if (value) {
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds;
    const date = Date.parse(value);
    if (!Number.isNaN(date)) return Math.max(0, (date - now) / 1000);
  }
  // Anthropic: anthropic-ratelimit-*-reset is an RFC 3339 time.
  let latest = 0;
  for (const [name, text] of headers) {
    if (!/^anthropic-ratelimit-.*-reset$/.test(name)) continue;
    const date = Date.parse(text);
    if (!Number.isNaN(date)) latest = Math.max(latest, (date - now) / 1000);
  }
  return latest > 0 ? latest : null;
}

// Whether the answer means "this key cannot serve now" and another member should be tried. `bodyText` is the start
// of the body (an error is small), read only for statuses that need it.
export function readVerdict(status: number, headers: Headers, bodyText: string, now = Date.now()): Verdict {
  const clamp = (seconds: number) => Math.min(MAX_COOLDOWN_SECONDS, Math.max(1, Math.ceil(seconds)));
  // Words providers use when an account has no quota or credit left (OpenAI insufficient_quota, Anthropic "credit
  // balance is too low", DeepSeek "Insufficient Balance", ...). Kept narrow: a false match cools down a healthy key.
  const quota = /insufficient_quota|insufficient[_ ]balance|credit balance is too low|exceeded your current quota|out of credits/i;
  if (status === 402) return { kind: "exhausted", seconds: MAX_COOLDOWN_SECONDS };
  if (status === 429) {
    if (quota.test(bodyText)) return { kind: "exhausted", seconds: MAX_COOLDOWN_SECONDS };
    return { kind: "rate_limited", seconds: clamp(retryAfterSeconds(headers, now) ?? 60) };
  }
  if (status === 401) return { kind: "key_refused", seconds: 3600 };
  if ((status === 400 || status === 403) && quota.test(bodyText)) return { kind: "exhausted", seconds: MAX_COOLDOWN_SECONDS };
  return { kind: "ok" };
}
