// Passkey (WebAuthn) assertions: how an approver says yes. The challenge commits to exactly what is approved (see
// grants.ts actionChallenge), so a signature cannot approve another request or another manifest.
//
// Approvers are configured, not registered here: each is a credential id and its public key (SPKI, base64url), kept
// in the deployment's configuration, so adding an approver is a reviewed configuration change. ES256 (P-256) and
// Ed25519 keys are accepted.

import { b64urlDecode, concat, sameString, sha256 } from "./crypto";

export interface Approver {
  id: string;           // credential id, base64url
  name?: string;
  publicKey: string;    // SubjectPublicKeyInfo DER, base64url
  person?: string;      // whose passkey it is, when several people approve here (people.ts)
  role?: "owner" | "member";   // default owner
}

const PERSON = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export interface AssertionCredential {
  id?: string;
  rawId?: string;
  response?: {
    clientDataJSON?: string;
    authenticatorData?: string;
    signature?: string;
  };
}

export class AssertionError extends Error {}

function fail(message: string): never {
  throw new AssertionError(`passkey: ${message}`);
}

export function parseApprovers(value: unknown): Approver[] {
  let list = value;
  if (typeof list === "string") {
    if (!list.trim()) return [];
    try { list = JSON.parse(list); } catch { throw new Error("APPROVERS is not JSON"); }
  }
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new Error("APPROVERS must be a list");
  const approvers: Approver[] = list.map((item, index) => {
    if (!item || typeof item.id !== "string" || typeof item.publicKey !== "string" || !item.id || !item.publicKey) {
      throw new Error(`APPROVERS[${index}] needs id and publicKey`);
    }
    const { person, role } = item;
    if (person !== undefined && !(typeof person === "string" && PERSON.test(person))) throw new Error(`APPROVERS[${index}].person must be lowercase letters, digits, - and _`);
    // Strictly: a misspelt role must not read as an owner's.
    if (role !== undefined && role !== "owner" && role !== "member") throw new Error(`APPROVERS[${index}].role must be "owner" or "member"`);
    if (role === "member" && person === undefined) throw new Error(`APPROVERS[${index}] is a member and needs a person`);
    return {
      id: item.id, name: typeof item.name === "string" ? item.name : undefined, publicKey: item.publicKey,
      ...(person !== undefined ? { person } : {}), ...(role !== undefined ? { role } : {})
    };
  });
  for (const member of approvers.filter((item) => item.role === "member")) {
    if (approvers.some((item) => item.role !== "member" && (item.person === member.person || item.id === member.id))) {
      throw new Error(`APPROVERS: "${member.person}" is both an owner and a member`);
    }
  }
  if (approvers.length && approvers.every((item) => item.role === "member")) throw new Error("APPROVERS needs an owner");
  return approvers;
}

// The challenge an assertion signed, read before it is verified (to find which pending action it answers).
export function clientDataOf(credential: AssertionCredential): { type?: string; challenge?: string; origin?: string; crossOrigin?: unknown } {
  try {
    return JSON.parse(new TextDecoder().decode(b64urlDecode(String(credential?.response?.clientDataJSON ?? ""))));
  } catch {
    fail("client data is not JSON");
  }
}

// ECDSA signatures from authenticators are DER; WebCrypto wants r || s, 32 bytes each.
export function derToRaw(der: Uint8Array): Uint8Array {
  const bad = () => fail("signature is not a DER ECDSA signature");
  if (der[0] !== 0x30) bad();
  let at = 2;
  if (der[1] & 0x80) at = 2 + (der[1] & 0x7f);
  const out = new Uint8Array(64);
  for (const offset of [0, 32]) {
    if (der[at] !== 0x02) bad();
    const len = der[at + 1];
    let int = der.subarray(at + 2, at + 2 + len);
    if (int.length !== len) bad();
    while (int.length > 32 && int[0] === 0) int = int.subarray(1);
    if (int.length > 32) bad();
    out.set(int, offset + 32 - int.length);
    at += 2 + len;
  }
  return out;
}

async function verifySignature(publicKey: string, signature: Uint8Array, signed: Uint8Array): Promise<boolean> {
  const spki = b64urlDecode(publicKey);
  // An Ed25519 SPKI is always 44 bytes; anything else is taken for P-256.
  if (spki.length === 44) {
    const key = await crypto.subtle.importKey("spki", spki, { name: "Ed25519" }, false, ["verify"]);
    return crypto.subtle.verify({ name: "Ed25519" }, key, signature, signed);
  }
  const key = await crypto.subtle.importKey("spki", spki, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, derToRaw(signature), signed);
}

// Returns the approver whose passkey signed `challenge` for this relying party, with user presence and user
// verification (Face ID, fingerprint or PIN). Throws AssertionError otherwise.
export async function verifyAssertion(args: {
  credential: AssertionCredential;
  challenge: string;
  rpId: string;
  origin: string | string[];    // the page's; and those of the Android apps the deployment names (app.ts androidOrigins)
  approvers: Approver[];
}): Promise<Approver> {
  const { credential, challenge, rpId, origin, approvers } = args;
  const clientDataJSON = (() => {
    try { return b64urlDecode(String(credential?.response?.clientDataJSON ?? "")); } catch { return fail("client data is not base64url"); }
  })();
  const clientData = clientDataOf(credential);
  if (clientData.type !== "webauthn.get") fail("not an assertion");
  if (![origin].flat().includes(String(clientData.origin ?? ""))) fail("wrong origin");
  // The approval page is never framed (frame-ancestors 'none'), so an assertion made inside another site's frame is
  // not one its owner made on the page.
  if (clientData.crossOrigin === true) fail("made in a cross-origin frame");
  if (!sameString(String(clientData.challenge ?? ""), challenge)) fail("signs a different request");
  let authData: Uint8Array;
  let signature: Uint8Array;
  try {
    authData = b64urlDecode(String(credential?.response?.authenticatorData ?? ""));
    signature = b64urlDecode(String(credential?.response?.signature ?? ""));
  } catch {
    fail("authenticator data or signature is not base64url");
  }
  if (authData.length < 37) fail("authenticator data is too short");
  const rpHash = await sha256(rpId);
  let same = 0;
  for (let i = 0; i < 32; i++) same |= authData[i] ^ rpHash[i];
  if (same !== 0) fail("wrong relying party");
  if (!(authData[32] & 0x01) || !(authData[32] & 0x04)) fail("user presence and verification are required");
  const id = String(credential?.rawId || credential?.id || "");
  const approver = approvers.find((item) => item.id === id);
  if (!approver) fail("not an approver's passkey");
  const signed = concat(authData, await sha256(clientDataJSON));
  let ok = false;
  try {
    ok = await verifySignature(approver.publicKey, signature, signed);
  } catch (err) {
    if (err instanceof AssertionError) throw err;
    fail("the approver's public key is unusable");
  }
  if (!ok) fail("signature is invalid");
  return approver;
}

