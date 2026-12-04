// Grant tokens: sk1.<payload>.<signature>, base64url, Ed25519 over "sk1.<payload>".
// The issuer signs one after the owner approved the request with a passkey; the gateway checks it with the
// issuer's public key alone, so a request never waits on a round trip to the issuer.

export interface GrantClaims {
  v: 1;
  gid: string;      // grant id, used for revocation and logs
  env: string;      // the cloud environment it was granted to
  exp: number;      // unix seconds
  p: string[];      // providers it may call
  aud?: string | string[];   // the gateway(s) it is for; checked when the gateway names its audience
  iat?: number;     // unix seconds; when present, the lifetime a key may sign is measured from it
  kid?: string;     // the signing key's id at its issuer (for logs; the signature decides which key signed)
  // Not part of a token: set by verifyGrantToken from the signing key's rule (KeyRule.origin), so a token cannot pick
  // its own. Which key pools the grant draws from ("test" or "prod"); absent: no pools, the provider's single key.
  origin?: "prod" | "test";
}

// A trusted public key and what it may sign. A bare key (a string) may sign anything, as before; a deployment that
// trusts several issuers gives each one its own limits, so one issuer's key cannot stand in for another's.
export interface KeyRule {
  key: string;            // raw 32-byte Ed25519 public key, base64url
  gidPrefix?: string;     // grant ids it may sign must start with this ("cg-", "pg-")
  maxSeconds?: number;    // the longest lifetime it may sign: no token is accepted with more than this left
  providers?: string[];   // the providers its tokens may call; others named in a token are ignored
  audience?: string;      // its tokens must name this audience (instead of the deployment's GRANT_AUDIENCE)
  origin?: "prod" | "test";   // the key pools its tokens draw from (README.md, "Key pools"); absent: no pools
}

// Clock difference allowed between an issuer and the gateway when a key's maxSeconds is checked.
const SKEW_SECONDS = 300;

// GRANT_PUBLIC_KEYS: a JSON list of keys (strings) and key rules (objects), or comma separated keys. Throws on an
// entry it does not understand, so a mistyped limit stops the gateway instead of trusting the key without it.
export function parseKeyRules(value: unknown): KeyRule[] {
  let items: unknown = value;
  if (typeof items === "string") {
    const raw = items.trim();
    if (!raw) return [];
    if (raw.startsWith("[")) {
      try { items = JSON.parse(raw); } catch { throw new Error("GRANT_PUBLIC_KEYS is not JSON"); }
    } else items = raw.split(",").map((item) => item.trim()).filter(Boolean);
  }
  if (items === undefined || items === null) return [];
  if (!Array.isArray(items)) throw new Error("GRANT_PUBLIC_KEYS must be a list");
  return items.map((item, index): KeyRule => {
    const where = `GRANT_PUBLIC_KEYS[${index}]`;
    if (typeof item === "string" && item) return { key: item };
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`${where} must be a key or a key rule`);
    const rule = item as Record<string, unknown>;
    for (const field of Object.keys(rule)) {
      if (!["key", "gidPrefix", "maxSeconds", "providers", "audience", "origin"].includes(field)) throw new Error(`${where}.${field} is not a key rule field`);
    }
    if (typeof rule.key !== "string" || !rule.key) throw new Error(`${where}.key is missing`);
    if (rule.gidPrefix !== undefined && (typeof rule.gidPrefix !== "string" || !rule.gidPrefix)) throw new Error(`${where}.gidPrefix must be text`);
    if (rule.maxSeconds !== undefined && !(typeof rule.maxSeconds === "number" && rule.maxSeconds > 0)) throw new Error(`${where}.maxSeconds must be a positive number`);
    if (rule.providers !== undefined && (!Array.isArray(rule.providers) || rule.providers.some((name) => typeof name !== "string"))) throw new Error(`${where}.providers must be a list of names`);
    if (rule.audience !== undefined && (typeof rule.audience !== "string" || !rule.audience)) throw new Error(`${where}.audience must be text`);
    if (rule.origin !== undefined && rule.origin !== "prod" && rule.origin !== "test") throw new Error(`${where}.origin must be "prod" or "test"`);
    return {
      key: rule.key,
      ...(rule.gidPrefix !== undefined ? { gidPrefix: rule.gidPrefix as string } : {}),
      ...(rule.maxSeconds !== undefined ? { maxSeconds: rule.maxSeconds as number } : {}),
      ...(rule.providers !== undefined ? { providers: rule.providers as string[] } : {}),
      ...(rule.audience !== undefined ? { audience: rule.audience as string } : {}),
      ...(rule.origin !== undefined ? { origin: rule.origin as "prod" | "test" } : {})
    };
  });
}

const PREFIX = "sk1.";
const enc = new TextEncoder();

export function b64urlDecode(text: string): Uint8Array {
  const pad = text.length % 4 ? "=".repeat(4 - (text.length % 4)) : "";
  const bin = atob(text.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function b64urlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function looksLikeGrantToken(value: string | null | undefined): value is string {
  return typeof value === "string" && value.startsWith(PREFIX) && value.split(".").length === 3;
}

const keyCache = new Map<string, Promise<CryptoKey>>();

function importKey(raw: string): Promise<CryptoKey> {
  let key = keyCache.get(raw);
  if (!key) {
    key = crypto.subtle.importKey("raw", b64urlDecode(raw), { name: "Ed25519" }, false, ["verify"]);
    keyCache.set(raw, key);
  }
  return key;
}

// Returns the claims of a token signed by one of publicKeys (raw 32-byte Ed25519 keys, base64url, or key rules) that
// has not expired and stays inside its key's rule, or null. Several keys let the issuer rotate without a gap. With
// `audience` (or the key rule's own), the token must name it, so a token issued for another gateway (or another service
// that trusts the same issuer key) is refused.
export async function verifyGrantToken(token: string, publicKeys: (string | KeyRule)[], now = Date.now(), audience?: string): Promise<GrantClaims | null> {
  if (!looksLikeGrantToken(token)) return null;
  const [, payload, signature] = token.split(".");
  let sig: Uint8Array;
  let claims: GrantClaims;
  try {
    sig = b64urlDecode(signature);
    claims = JSON.parse(new TextDecoder().decode(b64urlDecode(payload)));
  } catch {
    return null;
  }
  const signed = enc.encode(`${PREFIX}${payload}`);
  let rule: KeyRule | null = null;
  for (const item of publicKeys) {
    const candidate = typeof item === "string" ? { key: item } : item;
    try {
      if (await crypto.subtle.verify({ name: "Ed25519" }, await importKey(candidate.key), sig, signed)) {
        rule = candidate;
        break;
      }
    } catch {
      // a malformed key in the list does not stop the others
    }
  }
  if (!rule) return null;
  if (claims?.v !== 1 || typeof claims.gid !== "string" || typeof claims.env !== "string") return null;
  if (!Array.isArray(claims.p) || typeof claims.exp !== "number" || claims.exp * 1000 <= now) return null;
  const wanted = rule.audience ?? audience;
  if (wanted && !(Array.isArray(claims.aud) ? claims.aud.includes(wanted) : claims.aud === wanted)) return null;
  // What this key may sign. A token outside it is refused whole, except for providers: the ones the key may not
  // grant are dropped, so a token is never worth more than its key.
  if (rule.gidPrefix && !claims.gid.startsWith(rule.gidPrefix)) return null;
  if (rule.maxSeconds !== undefined) {
    const nowSeconds = now / 1000;
    if (claims.exp - nowSeconds > rule.maxSeconds + SKEW_SECONDS) return null;
    if (claims.iat !== undefined) {
      if (typeof claims.iat !== "number" || claims.iat > nowSeconds + SKEW_SECONDS || claims.exp - claims.iat > rule.maxSeconds + SKEW_SECONDS) return null;
    }
  }
  if (rule.providers) claims = { ...claims, p: claims.p.filter((name) => rule!.providers!.includes(name)) };
  // The origin is the key's, never the token's: whatever a token says about it is dropped.
  const { origin: _ignored, ...signedClaims } = claims;
  return rule.origin ? { ...signedClaims, origin: rule.origin } : signedClaims;
}

// For tests and for issuers written in JS: signs claims with an Ed25519 private key.
export async function signGrantToken(claims: GrantClaims, privateKey: CryptoKey): Promise<string> {
  const payload = b64urlEncode(enc.encode(JSON.stringify(claims)));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, privateKey, enc.encode(`${PREFIX}${payload}`)));
  return `${PREFIX}${payload}.${b64urlEncode(sig)}`;
}
