// Sealed configuration values: a secret anyone can hand to the issuer and only the issuer can read.
//
// Some secrets come from outside (Apple's push key). Whoever has one seals it to the issuer's configuration key and
// puts the result into the configuration as <NAME>_SEALED. It then travels like any other setting, through review
// and an approved deploy, and whoever writes the configuration can neither read a sealed value nor needs the right
// to change the Worker's secrets.
//
//   GET {base}/config-key.json     {"publicKey"}: X25519, raw base64url. Seal with scripts/seal.ts.
//
// The key pair is derived from SEAL_ROOT_KEY, so it needs no secret of its own; replacing that root makes every
// sealed value unreadable (they are sealed again from their originals). A sealed value is
//   sealed1.<ephemeral X25519 public key>.<iv>.<AES-256-GCM ciphertext>      (base64url parts)
// with the AES key = HKDF-SHA256(ECDH shared secret, salt = ephemeral || recipient public keys, info = the value's
// name), and the name as additional data: a value sealed as APNS_KEY cannot be used under another name.

import { b64urlDecode, b64urlEncode, concat, utf8 } from "./crypto";

const X25519_PKCS8 = new Uint8Array([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20]);
const x25519 = { name: "X25519" } as const;

async function privateKey(root: string): Promise<CryptoKey> {
  const mac = await crypto.subtle.importKey("raw", utf8(root), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const seed = new Uint8Array(await crypto.subtle.sign("HMAC", mac, utf8("shipkey/config-key/v1")));
  return crypto.subtle.importKey("pkcs8", concat(X25519_PKCS8, seed), x25519, false, ["deriveBits"]);
}

async function publicOf(key: CryptoKey): Promise<Uint8Array> {
  // The public key is the private one times the curve's base point (u = 9).
  const base = new Uint8Array(32);
  base[0] = 9;
  const point = await crypto.subtle.importKey("raw", base, x25519, false, []);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "X25519", public: point } as any, key, 256));
}

export async function configPublicKey(root: string): Promise<string> {
  return b64urlEncode(await publicOf(await privateKey(root)));
}

async function aesKey(shared: ArrayBuffer, ephemeral: Uint8Array, recipient: Uint8Array, name: string, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: concat(ephemeral, recipient), info: utf8(`shipkey/sealed/v1/${name}`) },
    material, { name: "AES-GCM", length: 256 }, false, [usage]
  );
}

export async function sealValue(publicKey: string, name: string, value: string): Promise<string> {
  const recipient = b64urlDecode(publicKey);
  if (recipient.length !== 32) throw new Error("the configuration key must be 32 bytes");
  const pair = (await crypto.subtle.generateKey(x25519, true, ["deriveBits"])) as CryptoKeyPair;
  const ephemeral = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const shared = await crypto.subtle.deriveBits({ name: "X25519", public: await crypto.subtle.importKey("raw", recipient, x25519, false, []) } as any, pair.privateKey, 256);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await aesKey(shared, ephemeral, recipient, name, "encrypt");
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8(name) }, key, utf8(value));
  return `sealed1.${b64urlEncode(ephemeral)}.${b64urlEncode(iv)}.${b64urlEncode(sealed)}`;
}

// Throws when the value is not sealed to this root's key under this name.
export async function openValue(root: string, name: string, sealed: string): Promise<string> {
  const parts = String(sealed).trim().split(".");
  if (parts.length !== 4 || parts[0] !== "sealed1") throw new Error(`${name}_SEALED is not a sealed value`);
  const [ephemeral, iv, body] = parts.slice(1).map(b64urlDecode);
  const mine = await privateKey(root);
  try {
    const shared = await crypto.subtle.deriveBits({ name: "X25519", public: await crypto.subtle.importKey("raw", ephemeral, x25519, false, []) } as any, mine, 256);
    const key = await aesKey(shared, ephemeral, await publicOf(mine), name, "decrypt");
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: utf8(name) }, key, body));
  } catch {
    throw new Error(`${name}_SEALED was not sealed to this deployment's configuration key under that name`);
  }
}
