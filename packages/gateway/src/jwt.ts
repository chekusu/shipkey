// Providers that take a short-lived JWT signed with a private key instead of the key itself (App Store Connect: ES256,
// a key id and an issuer id, at most 20 minutes). The provider's `jwt` setting says how to sign; its secret holds the
// private key (PKCS#8 PEM, as the provider hands it out) or a JSON object {"kid", "iss", "key"} when the key id and
// issuer are kept with it rather than in the configuration. The gateway signs, the agent never sees the key, and a
// signed JWT is reused until two minutes before it ends.
import { b64urlEncode } from "./token";

export interface JwtSigning {
  alg: "ES256";
  aud: string;
  ttlSeconds: number;   // 60-3600
  kid?: string;
  iss?: string;
}

const LABEL = /^[A-Za-z0-9._:/-]{1,128}$/;

export function parseJwtSigning(name: string, value: unknown): JwtSigning {
  const v = value as Record<string, unknown> | null;
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${name}.jwt must be an object`);
  if (v.alg !== "ES256") throw new Error(`${name}.jwt.alg must be ES256`);
  if (typeof v.aud !== "string" || !LABEL.test(v.aud)) throw new Error(`${name}.jwt.aud must be an audience`);
  const ttl = v.ttlSeconds === undefined ? 1200 : Number(v.ttlSeconds);
  if (!Number.isInteger(ttl) || ttl < 60 || ttl > 3600) throw new Error(`${name}.jwt.ttlSeconds must be 60-3600`);
  for (const field of ["kid", "iss"] as const) {
    if (v[field] !== undefined && (typeof v[field] !== "string" || !LABEL.test(v[field] as string))) throw new Error(`${name}.jwt.${field} must be an id`);
  }
  return { alg: "ES256", aud: v.aud, ttlSeconds: ttl, ...(v.kid ? { kid: v.kid as string } : {}), ...(v.iss ? { iss: v.iss as string } : {}) };
}

interface Signer { kid: string; iss: string; key: CryptoKey }
const signers = new Map<string, Promise<Signer>>();
const signed = new Map<string, { jwt: string; until: number }>();

async function digest(text: string): Promise<string> {
  return b64urlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));
}

function pemBytes(pem: string): Uint8Array {
  const body = pem.replace(/-----(BEGIN|END) [A-Z ]+-----/g, "").replace(/\s+/g, "");
  const bin = atob(body);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function signer(spec: JwtSigning, secret: string): Promise<Signer> {
  let kid = spec.kid, iss = spec.iss, pem = secret;
  const trimmed = secret.trim();
  if (trimmed.startsWith("{")) {
    let o: Record<string, unknown>;
    try { o = JSON.parse(trimmed); } catch { throw new Error("jwt secret is not JSON"); }
    pem = String(o.key ?? "");
    kid = kid ?? (typeof o.kid === "string" ? o.kid : undefined);
    iss = iss ?? (typeof o.iss === "string" ? o.iss : undefined);
  }
  if (!kid || !iss) throw new Error("jwt needs kid and iss (in the configuration or the secret)");
  const key = await crypto.subtle.importKey("pkcs8", pemBytes(pem), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  return { kid, iss, key };
}

// The JWT to send for this provider's secret now: a cached one while it has more than two minutes left.
export async function providerJwt(spec: JwtSigning, secret: string, now = Date.now()): Promise<string> {
  const id = await digest(`${JSON.stringify(spec)}\n${secret}`);
  const hit = signed.get(id);
  if (hit && hit.until - 120_000 > now) return hit.jwt;
  let s = signers.get(id);
  if (!s) {
    s = signer(spec, secret);
    signers.set(id, s);
    s.catch(() => signers.delete(id));
  }
  const { kid, iss, key } = await s;
  const iat = Math.floor(now / 1000);
  const enc = new TextEncoder();
  const head = b64urlEncode(enc.encode(JSON.stringify({ alg: "ES256", kid, typ: "JWT" })));
  const body = b64urlEncode(enc.encode(JSON.stringify({ iss, iat, exp: iat + spec.ttlSeconds, aud: spec.aud })));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(`${head}.${body}`)));
  const jwt = `${head}.${body}.${b64urlEncode(sig)}`;
  signed.set(id, { jwt, until: now + spec.ttlSeconds * 1000 });
  return jwt;
}
