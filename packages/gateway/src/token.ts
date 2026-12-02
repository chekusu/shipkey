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

// Returns the claims of a token signed by one of publicKeys (raw 32-byte Ed25519 keys, base64url) that has not
// expired, or null. Several keys let the issuer rotate without a gap. With `audience`, the token must name it, so a
// token issued for another gateway (or another service that trusts the same issuer key) is refused.
export async function verifyGrantToken(token: string, publicKeys: string[], now = Date.now(), audience?: string): Promise<GrantClaims | null> {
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
  let ok = false;
  for (const raw of publicKeys) {
    try {
      if (await crypto.subtle.verify({ name: "Ed25519" }, await importKey(raw), sig, signed)) {
        ok = true;
        break;
      }
    } catch {
      // a malformed key in the list does not stop the others
    }
  }
  if (!ok) return null;
  if (claims?.v !== 1 || typeof claims.gid !== "string" || typeof claims.env !== "string") return null;
  if (!Array.isArray(claims.p) || typeof claims.exp !== "number" || claims.exp * 1000 <= now) return null;
  if (audience && !(Array.isArray(claims.aud) ? claims.aud.includes(audience) : claims.aud === audience)) return null;
  return claims;
}

// For tests and for issuers written in JS: signs claims with an Ed25519 private key.
export async function signGrantToken(claims: GrantClaims, privateKey: CryptoKey): Promise<string> {
  const payload = b64urlEncode(enc.encode(JSON.stringify(claims)));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, privateKey, enc.encode(`${PREFIX}${payload}`)));
  return `${PREFIX}${payload}.${b64urlEncode(sig)}`;
}
