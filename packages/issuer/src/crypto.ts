// Encoding, hashing and the issuer's Ed25519 signatures. WebCrypto only, so it runs unchanged in Workers and Bun.
//
// A signing key signs two kinds of credential, both expiring with the grant (with one key, or one key each):
//   - gateway tokens for the shipkey gateway: sk1.<payload>.<sig>, Ed25519 over the ASCII "sk1.<payload>"
//     (packages/gateway/src/token.ts verifies them);
//   - an EdDSA JWT for other services that trust the issuer (they read the public keys at <issuer>/jwks.json).

const enc = new TextEncoder();

export function b64urlEncode(input: Uint8Array | ArrayBuffer): string {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let bin = "";
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(text: string): Uint8Array {
  const clean = String(text).replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  const pad = clean.length % 4 ? "=".repeat(4 - (clean.length % 4)) : "";
  const bin = atob(clean + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function utf8(text: string): Uint8Array {
  return enc.encode(text);
}

export async function sha256(data: string | Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", typeof data === "string" ? enc.encode(data) : data));
}

export async function sha256b64(data: string | Uint8Array): Promise<string> {
  return b64urlEncode(await sha256(data));
}

export function randomB64(bytes: number): string {
  return b64urlEncode(crypto.getRandomValues(new Uint8Array(bytes)));
}

export function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Constant-time comparison of two strings (their lengths are not secret here: both are hashes or fixed-size codes).
export function sameString(a: string, b: string): boolean {
  const x = enc.encode(String(a));
  const y = enc.encode(String(b));
  if (x.length !== y.length || x.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export interface SigningKey {
  privateKey: CryptoKey;
  x: string;     // raw public key, base64url: what the gateway's GRANT_PUBLIC_KEYS lists
  kid: string;
}

export interface Jwk {
  kty: "OKP";
  crv: "Ed25519";
  x: string;
  kid: string;
  alg: "EdDSA";
  use: "sig";
}

// The key id: a hash of the public key, so the same key always has the same kid wherever it is published.
export async function keyId(x: string): Promise<string> {
  return sha256b64(JSON.stringify({ crv: "Ed25519", kty: "OKP", x }));
}

// An Ed25519 private key in PKCS#8: PEM, or the DER in base64/base64url.
export async function importSigningKey(text: string): Promise<SigningKey> {
  const body = String(text || "").replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "").replace(/\s+/g, "");
  if (!body) throw new Error("no signing key");
  let der: Uint8Array;
  try {
    der = b64urlDecode(body);
  } catch {
    throw new Error("the signing key is not PKCS#8 PEM or base64");
  }
  let privateKey: CryptoKey;
  try {
    privateKey = await crypto.subtle.importKey("pkcs8", der, { name: "Ed25519" }, true, ["sign"]);
  } catch {
    throw new Error("the signing key is not an Ed25519 PKCS#8 key");
  }
  const jwk = (await crypto.subtle.exportKey("jwk", privateKey)) as JsonWebKey;
  if (!jwk.x) throw new Error("the signing key has no public part");
  return { privateKey, x: jwk.x, kid: await keyId(jwk.x) };
}

export async function jwkOf(x: string): Promise<Jwk> {
  return { kty: "OKP", crv: "Ed25519", x, kid: await keyId(x), alg: "EdDSA", use: "sig" };
}

async function sign(key: SigningKey, text: string): Promise<string> {
  return b64urlEncode(await crypto.subtle.sign({ name: "Ed25519" }, key.privateKey, enc.encode(text)));
}

export interface GatewayClaims {
  v: 1;
  gid: string;
  env: string;
  exp: number;
  p: string[];
  aud?: string;
  iat?: number;     // unix seconds: lets the gateway check the lifetime this key may sign
  kid?: string;     // this key's id
}

export async function signGatewayToken(key: SigningKey, claims: GatewayClaims): Promise<string> {
  const payload = b64urlEncode(enc.encode(JSON.stringify(claims)));
  return `sk1.${payload}.${await sign(key, `sk1.${payload}`)}`;
}

export async function signJwt(key: SigningKey, claims: Record<string, unknown>): Promise<string> {
  const part = (value: unknown) => b64urlEncode(enc.encode(JSON.stringify(value)));
  const head = part({ alg: "EdDSA", typ: "JWT", kid: key.kid });
  const body = part(claims);
  return `${head}.${body}.${await sign(key, `${head}.${body}`)}`;
}

// A seal key: a 32-byte encryption key for one name, derived from the issuer's SEAL_ROOT_KEY secret with HMAC-SHA256,
// so it is stored nowhere but in the root secret and is the same every time it is derived.
//   - version: raising it gives a new key that no earlier grant carried (rotation). Version 1 of a shared key keeps
//     the label it had before versions existed, so data sealed then still opens.
//   - project: for a per-project key, the project's name (the issuer's SEAL_PROJECTS says which environments are in it):
//     environments of another project cannot derive it.
//   - env: for a per-environment key, the environment's name and its epoch (raised whenever the environment is
//     revoked): another environment cannot derive it, and after a revocation the same name gets a new one.
// The parts cannot run into each other: names and environments are [a-z0-9-], versions and epochs are numbers.
export async function sealKey(root: string, name: string, opts: { version?: number; env?: { name: string; epoch: number }; project?: string } = {}): Promise<string> {
  const version = opts.version ?? 1;
  const label = version === 1 && !opts.env && !opts.project
    ? `shipkey/seal/v1/${name}`
    : `shipkey/seal/v2/${name}/${version}/${opts.env ? `env/${opts.env.name}/${opts.env.epoch}` : opts.project ? `project/${opts.project}` : "shared"}`;
  const key = await crypto.subtle.importKey("raw", enc.encode(root), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64urlEncode(await crypto.subtle.sign("HMAC", key, enc.encode(label)));
}
