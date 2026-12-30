// Paired devices: the approval app on the owner's phone (chekusu/shipkey-ios, and apps/android in this repository).
//
//   POST {base}/devices/pair/options     {"publicKey", "name"}: WebAuthn options whose challenge names the device's key
//   POST {base}/devices/pair             {"publicKey", "name", "credential"}: an approver's passkey pairs the device
//   POST {base}/devices/<id>/remove[/options]   an approver's passkey removes a device (a lost phone)
//   POST {base}/app/inbox                signed by the device: what waits for an approval; also reports its push token
//   POST {base}/app/unpair               signed by the device: forget this device
//   GET  {base}/pair                     the pairing page (pair-page.ts)
//
// What a device may do: list the requests that are also mailed (with their check codes, as the mail has them), list
// the deploy approvals that wait, and receive a push when one arrives. It cannot approve: every decision still needs
// an approver's passkey signature over the request itself. So a stolen device key shows what waits and nothing more,
// and an approver removes the device.
//
// A device signs each /app request with its key (ECDSA P-256, SHA-256, DER) over
//   "shipkey-app:v1\n<METHOD>\n<path>\n<x-shipkey-time>\n<base64url SHA-256 of the body>"
// and sends x-shipkey-device, x-shipkey-time (unix ms, within five minutes) and x-shipkey-signature (base64url).
//
// Pushes go to APNs with a provider token (APNS_KEY, APNS_KEY_ID; the team is the app id's prefix). A push names
// the request and holds no check code and no secret; the app reads the inbox to show it.
//
// The Android app (apps/android) registers a Firebase token instead, and its pushes go through FCM with a Google
// service account (FCM_SERVICE_ACCOUNT). They are data only: the kind and the request's id, and no word of what it is.
// The app reads its inbox with its own key and writes the notification itself, so Google learns no more than that.
//
// A deployment that holds no push key of the app's team (a self-hosted node using the published app) sends through a
// push relay instead (PUSH_RELAY_URL): the app registers its APNs token with the relay and hands this deployment an
// opaque ticket in its place, and a push carries only the ticket, the kind and a hash of the request's id. The relay
// learns neither the environment nor the note; this deployment never learns the APNs token.

import { b64urlDecode, b64urlEncode, randomB64, sha256, sha256b64 } from "./crypto";
import type { D1Database } from "./db";
import { HttpError } from "./grants";
import { membersOf, roleOf } from "./people";
import { type Approver, AssertionError, type AssertionCredential, clientDataOf, derToRaw, verifyAssertion } from "./webauthn";

const CHALLENGE_TTL_MS = 5 * 60_000;
const CLOCK_SKEW_MS = 5 * 60_000;
const MAX_DEVICES = 20;
const DAY = 86_400_000;
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const DECIDED_DAYS = 14;        // how far back a member's phone hears how their requests ended

export interface PushKey {
  key: string;      // the .p8 from Apple (PKCS#8 PEM)
  keyId: string;
  host?: string;    // tests
}

// What a Google service account's JSON key says, as far as sending needs it.
export interface FcmAccount {
  project: string;
  email: string;
  key: string;      // PKCS#8 PEM
}

export function serviceAccount(json: string | null): FcmAccount | null {
  if (!json) return null;
  try {
    const { project_id: project, client_email: email, private_key: key } = JSON.parse(json);
    if (/^[a-z0-9-]{1,64}$/.test(project) && typeof email === "string" && typeof key === "string") return { project, email, key };
  } catch { /* said below */ }
  console.error("issuer: FCM_SERVICE_ACCOUNT is not a service account's JSON key");
  return null;
}

export interface DevicesConfig {
  db: D1Database;
  approvers: Approver[];
  rpId: string;
  origin: string;
  appOrigins?: string[];               // the origins of the Android apps the deployment names (app.ts)
  apps: string[];                 // "<team id>.<bundle id>": the apps whose devices may register a push token
  push?: PushKey | null;
  androidApps?: string[];         // "<application id>:<certificate SHA-256>": the Android builds that may register one
  fcm?: FcmAccount | null;
  // A capability in the manifest's words, for what was decided; throws for one the manifest no longer has.
  capability?: (name: string) => { name: string; description?: string; effect?: string; worst?: string; tier?: string };
  relay?: string | null;          // a push relay's URL (PUSH_RELAY_URL): devices hand in a ticket instead of a token
  knownTtlMs?: number;            // how long a known environment's request waits (as the issuer's)
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface DeviceRow {
  id: string;
  name: string;
  public_key: string;
  paired_by: string;
  created_at: number;
  last_seen_at: number | null;
  push_token: string | null;
  push_environment: string | null;
  bundle_id: string | null;
  person?: string | null;         // whose it is (people.ts); null: an owner's
}

// What a push says. The app has the words (loc keys), so each phone shows them in its own language.
export interface PushNote {
  kind: "grant" | "deploy";
  id: string;
  subject: string;                // the environment, or the rule
  detail: string;                 // the note, or the repository and commit
  urgent?: boolean;               // a CI run is waiting
  to?: string;                    // the member it is for (people.ts); none: the owners
}

const iso = (ms: number | null | undefined) => (typeof ms === "number" ? new Date(ms).toISOString() : null);

// What a passkey signs to pair or remove a device: the action, the device's key (its hash), its name and a one-time
// nonce. Its own prefix, so it can stand in for no grant or deploy challenge.
export function deviceChallenge(action: "pair" | "remove", keyHash: string, name: string, nonce: string): Promise<string> {
  return sha256b64(`shipkey-issuer:device:v1\n${action}\n${keyHash}\n${name}\n${nonce}`);
}

export async function deviceId(publicKey: string): Promise<string> {
  const hash = await sha256(b64urlDecode(publicKey));
  return `dv-${[...hash.subarray(0, 10)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function cleanName(value: unknown): string {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 60);
}

async function importDeviceKey(publicKey: string): Promise<CryptoKey> {
  try {
    const spki = b64urlDecode(publicKey);
    if (spki.length !== 91) throw new Error("not a P-256 key");
    return await crypto.subtle.importKey("spki", spki, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  } catch {
    throw new HttpError(400, "device_key_invalid", "The device key must be a P-256 public key (SPKI, base64url)");
  }
}

const providerTokens = new Map<string, { token: string; at: number }>();

// Apple's provider token: an ES256 JWT, good for an hour; made again after 40 minutes.
async function providerToken(push: PushKey, team: string, now: number): Promise<string> {
  const cacheKey = `${push.keyId}:${team}`;
  const cached = providerTokens.get(cacheKey);
  if (cached && now - cached.at < 40 * 60_000) return cached.token;
  const der = Uint8Array.from(atob(push.key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "")), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const part = (value: unknown) => b64urlEncode(new TextEncoder().encode(JSON.stringify(value)));
  const head = `${part({ alg: "ES256", kid: push.keyId })}.${part({ iss: team, iat: Math.floor(now / 1000) })}`;
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(head));
  const token = `${head}.${b64urlEncode(signature)}`;
  providerTokens.set(cacheKey, { token, at: now });
  return token;
}

const accessTokens = new Map<string, { token: string; until: number }>();

// Google's access token for the service account: an RS256 JWT exchanged for it, kept until shortly before it ends.
async function fcmToken(account: FcmAccount, now: number, fetchImpl: typeof fetch): Promise<string> {
  const cached = accessTokens.get(account.email);
  if (cached && now < cached.until) return cached.token;
  const der = Uint8Array.from(atob(account.key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "")), (c) => c.charCodeAt(0));
  const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  const key = await crypto.subtle.importKey("pkcs8", der, algorithm, false, ["sign"]);
  const part = (value: unknown) => b64urlEncode(new TextEncoder().encode(JSON.stringify(value)));
  const iat = Math.floor(now / 1000);
  const head = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iss: account.email, scope: "https://www.googleapis.com/auth/firebase.messaging", aud: GOOGLE_TOKEN_URL, iat, exp: iat + 3600 })}`;
  const signature = await crypto.subtle.sign(algorithm, key, new TextEncoder().encode(head));
  const res = await fetchImpl(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${head}.${b64urlEncode(signature)}` }).toString(),
    signal: AbortSignal.timeout(10_000)
  });
  if (!res.ok) throw new Error(`Google's token endpoint answered ${res.status}`);
  const { access_token: token, expires_in: seconds } = (await res.json()) as { access_token: string; expires_in: number };
  accessTokens.set(account.email, { token, until: now + (Number(seconds) - 300) * 1000 });
  return token;
}

export function pushPayload(note: PushNote) {
  return {
    aps: {
      alert: {
        "title-loc-key": note.kind === "deploy" ? "push.deploy.title" : "push.grant.title",
        "title-loc-args": [note.subject],
        "loc-key": note.detail ? "push.body.detail" : note.kind === "deploy" ? "push.deploy.body" : "push.grant.body",
        "loc-args": note.detail ? [note.detail] : []
      },
      sound: "default",
      "thread-id": note.kind,
      ...(note.urgent ? { "interruption-level": "time-sensitive" } : {})
    },
    shipkey: { kind: note.kind, id: note.id }
  };
}

export class Devices {
  private readonly db: D1Database;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly config: DevicesConfig) {
    this.db = config.db;
    this.now = config.now ?? Date.now;
    this.fetchImpl = config.fetchImpl ?? (((...args: Parameters<typeof fetch>) => fetch(...args)) as typeof fetch);
  }

  private view(row: DeviceRow, self?: string) {
    return {
      id: row.id,
      name: row.name,
      pairedBy: row.paired_by,
      createdAt: iso(row.created_at),
      lastSeenAt: iso(row.last_seen_at),
      push: Boolean(row.push_token),
      ...(row.person ? { person: row.person } : {}),
      ...(self ? { current: row.id === self } : {})
    };
  }

  private async options(action: "pair" | "remove", publicKey: string, name: string, target: string) {
    if (!this.config.approvers.length) throw new HttpError(503, "no_approvers", "No approvers are configured");
    const now = this.now();
    const nonce = randomB64(32);
    const challenge = await deviceChallenge(action, await sha256b64(b64urlDecode(publicKey)), name, nonce);
    await this.db.batch([
      this.db.prepare("DELETE FROM challenges WHERE expires_at <= ?").bind(now),
      this.db.prepare("INSERT INTO challenges (challenge, nonce, action, grant_id, expires_at) VALUES (?, ?, ?, ?, ?)")
        .bind(challenge, nonce, `device-${action}`, target, now + CHALLENGE_TTL_MS)
    ]);
    return {
      publicKey: {
        challenge,
        rpId: this.config.rpId,
        timeout: CHALLENGE_TTL_MS,
        userVerification: "required",
        allowCredentials: this.config.approvers.map((approver) => ({ type: "public-key", id: approver.id }))
      }
    };
  }

  // The signed assertion for a device action. The challenge is used up whether or not the signature verifies.
  private async approved(action: "pair" | "remove", publicKey: string, name: string, target: string, credential: AssertionCredential): Promise<Approver> {
    let signed: string;
    try {
      signed = String(clientDataOf(credential).challenge ?? "");
    } catch (err) {
      throw new HttpError(400, "passkey_invalid", (err as Error).message);
    }
    const pending = await this.db.prepare(
      "DELETE FROM challenges WHERE challenge = ? AND action = ? AND grant_id = ? AND expires_at > ? RETURNING nonce"
    ).bind(signed, `device-${action}`, target, this.now()).first<{ nonce: string }>();
    if (!pending) throw new HttpError(400, "challenge_invalid", "Ask for a new passkey challenge");
    try {
      return await verifyAssertion({
        credential,
        challenge: await deviceChallenge(action, await sha256b64(b64urlDecode(publicKey)), name, pending.nonce),
        rpId: this.config.rpId, origin: [this.config.origin, ...(this.config.appOrigins ?? [])], approvers: this.config.approvers
      });
    } catch (err) {
      if (err instanceof AssertionError) throw new HttpError(401, "passkey_invalid", err.message);
      throw err;
    }
  }

  async pairOptions(body: { publicKey?: unknown; name?: unknown }) {
    const publicKey = String(body?.publicKey ?? "");
    await importDeviceKey(publicKey);
    const id = await deviceId(publicKey);
    return { device: { id, name: cleanName(body?.name) }, ...(await this.options("pair", publicKey, cleanName(body?.name), id)) };
  }

  async pair(body: { publicKey?: unknown; name?: unknown; credential?: AssertionCredential }) {
    const publicKey = String(body?.publicKey ?? "");
    await importDeviceKey(publicKey);
    const name = cleanName(body?.name);
    const id = await deviceId(publicKey);
    const approver = await this.approved("pair", publicKey, name, id, body?.credential ?? {});
    const now = this.now();
    const count = await this.db.prepare("SELECT COUNT(*) AS n FROM devices WHERE id <> ?").bind(id).first<{ n: number }>();
    if (Number(count?.n ?? 0) >= MAX_DEVICES) throw new HttpError(409, "too_many_devices", "Remove a device before pairing another");
    await this.db.prepare(
      `INSERT INTO devices (id, name, public_key, paired_by, created_at, person) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, paired_by = excluded.paired_by, person = excluded.person`
    ).bind(id, name, publicKey, approver.name ?? approver.id, now, approver.person ?? null).run();
    console.log(JSON.stringify({ event: "device_paired", device: id, by: approver.name ?? approver.id }));
    return { device: this.view((await this.row(id))!) };
  }

  private row(id: string): Promise<DeviceRow | null> {
    return this.db.prepare("SELECT * FROM devices WHERE id = ?").bind(id).first<DeviceRow>();
  }

  async removeOptions(id: string) {
    const row = await this.row(id);
    if (!row) throw new HttpError(404, "device_unknown", "No such device");
    return this.options("remove", row.public_key, row.name, id);
  }

  async remove(id: string, body: { credential?: AssertionCredential }) {
    const row = await this.row(id);
    if (!row) throw new HttpError(404, "device_unknown", "No such device");
    const approver = await this.approved("remove", row.public_key, row.name, id, body?.credential ?? {});
    if (approver.role === "member" && row.person !== approver.person) throw new HttpError(403, "not_yours", "This phone is not yours to remove; an owner can");
    await this.db.prepare("DELETE FROM devices WHERE id = ?").bind(id).run();
    console.log(JSON.stringify({ event: "device_removed", device: id, by: approver.name ?? approver.id }));
    return { removed: id };
  }

  // The device a signed /app request comes from. `text` is the body exactly as it was sent.
  async authenticate(request: Request, text: string): Promise<DeviceRow> {
    const refuse = () => new HttpError(401, "device_unauthorized", "This request is not signed by a paired device");
    const id = request.headers.get("x-shipkey-device") ?? "";
    const time = request.headers.get("x-shipkey-time") ?? "";
    const signature = request.headers.get("x-shipkey-signature") ?? "";
    if (!/^dv-[0-9a-f]{20}$/.test(id) || !/^\d{13}$/.test(time) || !signature) throw refuse();
    if (Math.abs(this.now() - Number(time)) > CLOCK_SKEW_MS) throw new HttpError(401, "device_clock", "The request's time is too far from the server's");
    const row = await this.row(id);
    // A phone whose person is no longer configured is nobody's.
    if (!row || !roleOf(this.config.approvers, row.person)) throw refuse();
    const message = `shipkey-app:v1\n${request.method}\n${new URL(request.url).pathname}\n${time}\n${await sha256b64(text)}`;
    let ok = false;
    try {
      const key = await importDeviceKey(row.public_key);
      ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, derToRaw(b64urlDecode(signature)), new TextEncoder().encode(message));
    } catch {
      ok = false;
    }
    if (!ok) throw refuse();
    return row;
  }

  // What waits for the owner, for a paired device: the grant requests that are mailed (never a stranger's), with
  // their check codes, and the deploy approvals. The call also keeps the device's push token current.
  // With members (people.ts): a member's phone lists that member's requests and phones, and no deploy; an owner's
  // leaves out a member's request until the member has confirmed it.
  async inbox(device: DeviceRow, body: { pushToken?: unknown; pushEnvironment?: unknown; bundleId?: unknown; pushTicket?: unknown; fcmToken?: unknown; androidApp?: unknown }) {
    const now = this.now();
    const sets = ["last_seen_at = ?"];
    const values: unknown[] = [now];
    if (body?.fcmToken !== undefined && this.config.fcm) {
      const token = body.fcmToken === null ? null : String(body.fcmToken);
      if (token !== null) {
        if (!/^[A-Za-z0-9:_-]{20,4096}$/.test(token)) throw new HttpError(400, "push_token_invalid", "The push token must be a Firebase registration token");
        const app = String(body?.androidApp ?? "");
        if (!(this.config.androidApps ?? []).some((item) => item.startsWith(`${app}:`))) throw new HttpError(403, "app_not_named", "This deployment does not name that app (ANDROID_APPS)");
        sets.push("push_token = ?", "push_environment = 'fcm'", "bundle_id = ?");
        values.push(token, app);
      } else sets.push("push_token = NULL", "push_environment = NULL", "bundle_id = NULL");
    } else if (body?.pushTicket !== undefined && this.config.relay) {
      const ticket = body.pushTicket === null ? null : String(body.pushTicket);
      if (ticket !== null && !/^[A-Za-z0-9._-]{20,1024}$/.test(ticket)) throw new HttpError(400, "push_ticket_invalid", "The push ticket is not one a relay hands out");
      if (ticket !== null) {
        sets.push("push_token = ?", "push_environment = 'relay'", "bundle_id = NULL");
        values.push(ticket);
      } else sets.push("push_token = NULL", "push_environment = NULL", "bundle_id = NULL");
    } else if (body?.pushToken !== undefined) {
      const token = body.pushToken === null ? null : String(body.pushToken).toLowerCase();
      if (token !== null) {
        if (!/^[0-9a-f]{64,200}$/.test(token)) throw new HttpError(400, "push_token_invalid", "The push token must be the APNs device token in hex");
        const bundle = String(body?.bundleId ?? "");
        if (!this.config.apps.some((app) => app.slice(app.indexOf(".") + 1) === bundle)) {
          throw new HttpError(403, "app_not_named", "This deployment does not name that app (APPLE_APP_IDS)");
        }
        sets.push("push_token = ?", "push_environment = ?", "bundle_id = ?");
        values.push(token, body?.pushEnvironment === "development" ? "development" : "production", bundle);
      } else {
        sets.push("push_token = NULL", "push_environment = NULL", "bundle_id = NULL");
      }
    }
    await this.db.prepare(`UPDATE devices SET ${sets.join(", ")} WHERE id = ?`).bind(...values, device.id).run();
    const member = roleOf(this.config.approvers, device.person) === "member" ? device.person! : null;
    const mine = member !== null ? "person = ?" : "(person IS NULL OR confirmed_at IS NOT NULL OR person NOT IN (SELECT value FROM json_each(?)))";
    const [grants, deploys, devices] = await Promise.all([
      this.db.prepare(
        `SELECT id, env, note, why, account, title, spend, code, profile, requested_from, created_at, enrolled, person, confirmed_by, confirmed_at FROM grants
         WHERE status = 'pending' AND (anonymous = 0 OR enrolled = 1 OR confirmed_at IS NOT NULL) AND created_at > ? AND ${mine} ORDER BY created_at DESC LIMIT 50`
      ).bind(now - (this.config.knownTtlMs ?? DAY), member ?? JSON.stringify(membersOf(this.config.approvers))).all<{ person: string | null; confirmed_by: string | null; confirmed_at: number | null;  id: string; env: string; note: string; why: string | null; account: string | null; title: string | null; spend: string | null; code: string; profile: string | null; requested_from: string; created_at: number; enrolled: number }>(),
      this.db.prepare(
        `SELECT id, rule, repository, ref, sha, workflow, run_id, actor, created_at, expires_at FROM ci_approvals
         WHERE status = 'pending' AND expires_at > ? AND ? IS NULL ORDER BY created_at DESC LIMIT 50`
      ).bind(now, member).all<{ id: string; rule: string; repository: string; ref: string; sha: string; workflow: string; run_id: string; actor: string; created_at: number; expires_at: number }>(),
      this.db.prepare("SELECT * FROM devices WHERE ? IS NULL OR person = ? ORDER BY created_at").bind(member, member).all<DeviceRow>()
    ]);
    return {
      device: this.view((await this.row(device.id)) ?? device, device.id),
      // Whose phone this is, where several people approve (people.ts).
      ...(membersOf(this.config.approvers).length ? { person: device.person ?? null, role: member !== null ? "member" : "owner" } : {}),
      pushConfigured: Boolean(this.config.push || this.config.relay),
      pushRelay: this.config.relay ?? null,
      pushFcm: Boolean(this.config.fcm),
      grants: grants.results.map((row) => ({
        id: row.id, env: row.env, note: row.note, why: row.why ?? null, account: row.account ?? null, title: row.title ?? null, spend: row.spend ? JSON.parse(row.spend) : null, code: row.code, profile: row.profile || null, enrolled: Boolean(row.enrolled),
        requestedFrom: row.requested_from, createdAt: iso(row.created_at),
        ...(row.person ? { person: row.person } : {}),
        ...(row.confirmed_at ? { confirmedBy: row.confirmed_by, confirmedAt: iso(row.confirmed_at) } : {})
      })),
      deploys: deploys.results.map((row) => ({
        id: row.id, rule: row.rule, repository: row.repository, ref: row.ref, sha: row.sha, workflow: row.workflow,
        runId: row.run_id, actor: row.actor, createdAt: iso(row.created_at), expiresAt: iso(row.expires_at)
      })),
      devices: devices.results.map((row) => this.view(row, device.id)),
      ...(member !== null ? { decided: await this.decided(member, now) } : {})
    };
  }

  // How a member's requests ended, whoever decided: an owner's answer to what they confirmed is made on the owner's
  // phone, so theirs would not know it. Renewals decided nothing and are left out. No check code: it is spent.
  private async decided(person: string, now: number) {
    const { results } = await this.db.prepare(
      `SELECT id, env, note, why, account, title, spend, profile, requested_from, created_at, status, approved_by, approved_at, ended_by, ended_at, confirmed_by, confirmed_at FROM grants
       WHERE person = ? AND renewed_from IS NULL AND status != 'pending' AND created_at > ? ORDER BY created_at DESC LIMIT 50`
    ).bind(person, now - DECIDED_DAYS * DAY).all<{ id: string; env: string; note: string; why: string | null; account: string | null; title: string | null; spend: string | null; profile: string | null; requested_from: string; created_at: number; status: string; approved_by: string | null; approved_at: number | null; ended_by: string | null; ended_at: number | null; confirmed_by: string | null; confirmed_at: number | null }>();
    return results.map((row) => {
      const cap = row.profile?.startsWith("cap:") ? row.profile.slice(4) : null;
      // Approved stays approved, however the grant ended later (expired, revoked).
      const approved = row.approved_at !== null;
      return {
        id: row.id, env: row.env, note: row.note, why: row.why, account: row.account, title: row.title, spend: row.spend ? JSON.parse(row.spend) : null,
        profile: row.profile || null, capability: cap !== null ? this.capabilityOf(cap) : null, requestedFrom: row.requested_from, createdAt: iso(row.created_at),
        outcome: approved ? "approved" : row.status === "rejected" ? "rejected" : "lapsed",
        decidedBy: approved ? row.approved_by : row.ended_by, decidedAt: iso(approved ? row.approved_at : row.ended_at),
        confirmedBy: row.confirmed_by, confirmedAt: iso(row.confirmed_at)
      };
    });
  }

  private capabilityOf(name: string) {
    try {
      const info = this.config.capability?.(name);
      if (info) return { name, description: info.description ?? "", effect: info.effect ?? "", worst: info.worst ?? "", tier: info.tier ?? "red" };
    } catch { /* no longer in the manifest: its name is what is left of it */ }
    return { name };
  }

  async unpair(device: DeviceRow) {
    await this.db.prepare("DELETE FROM devices WHERE id = ?").bind(device.id).run();
    console.log(JSON.stringify({ event: "device_unpaired", device: device.id }));
    return { removed: device.id };
  }

  // Tells the paired devices with a push token: the member's it is for, else the owners'. "sent" when at least one push was accepted, "off" without a key or
  // a device, else "failed". Never throws: a push is a courtesy, like the mail. A token Apple no longer knows is dropped.
  async push(note: PushNote): Promise<string> {
    const push = this.config.push;
    const relay = this.config.relay;
    const fcm = this.config.fcm;
    if (!push && !relay && !fcm) return "off";
    try {
      const all = await this.db.prepare("SELECT * FROM devices WHERE push_token IS NOT NULL").all<DeviceRow>();
      const results = all.results.filter((device) => note.to !== undefined ? device.person === note.to : roleOf(this.config.approvers, device.person) === "owner");
      if (!results.length) return "off";
      const now = this.now();
      const payload = JSON.stringify(pushPayload(note));
      const outcomes = await Promise.all(results.map(async (device) => {
        if (device.push_environment === "relay") return relay ? this.relayPush(relay, device, note) : false;
        if (device.push_environment === "fcm") return fcm ? this.fcmPush(fcm, device, note) : false;
        if (!push) return false;
        const app = this.config.apps.find((item) => item.slice(item.indexOf(".") + 1) === device.bundle_id);
        if (!app) return false;
        const host = push.host ?? (device.push_environment === "development" ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com");
        try {
          const res = await this.fetchImpl(`${host}/3/device/${device.push_token}`, {
            method: "POST",
            headers: {
              authorization: `bearer ${await providerToken(push, app.slice(0, app.indexOf(".")), now)}`,
              "apns-topic": device.bundle_id!,
              "apns-push-type": "alert",
              "apns-priority": "10",
              "apns-expiration": String(Math.floor(now / 1000) + (note.urgent ? 3600 : 86_400)),
              "apns-collapse-id": note.id.slice(0, 64),
              "content-type": "application/json"
            },
            body: payload,
            signal: AbortSignal.timeout(10_000)
          });
          if (res.status === 410 || (res.status === 400 && /BadDeviceToken|DeviceTokenNotForTopic/.test(await res.clone().text()))) {
            await this.db.prepare("UPDATE devices SET push_token = NULL WHERE id = ? AND push_token = ?").bind(device.id, device.push_token).run();
          }
          if (!res.ok) console.error(`issuer: push to ${device.id}: HTTP ${res.status}`);
          return res.ok;
        } catch (err) {
          console.error(`issuer: push to ${device.id}: ${(err as Error).message}`);
          return false;
        }
      }));
      return outcomes.some(Boolean) ? "sent" : "failed";
    } catch (err) {
      console.error(`issuer: push: ${(err as Error).message}`);
      return "failed";
    }
  }

  // To an Android phone: the kind and the id, for the app to look up. A token Firebase no longer knows is dropped.
  private async fcmPush(account: FcmAccount, device: DeviceRow, note: PushNote): Promise<boolean> {
    try {
      const res = await this.fetchImpl(`https://fcm.googleapis.com/v1/projects/${account.project}/messages:send`, {
        method: "POST",
        headers: { authorization: `Bearer ${await fcmToken(account, this.now(), this.fetchImpl)}`, "content-type": "application/json" },
        body: JSON.stringify({ message: {
          token: device.push_token,
          data: { kind: note.kind, id: note.id },
          // High priority wakes a sleeping phone: each of these messages becomes a notification.
          android: { priority: "HIGH", ttl: `${note.urgent ? 3600 : 86_400}s`, collapse_key: note.kind }
        } }),
        signal: AbortSignal.timeout(10_000)
      });
      if (res.status === 404 && /UNREGISTERED/.test(await res.clone().text())) {
        await this.db.prepare("UPDATE devices SET push_token = NULL, push_environment = NULL WHERE id = ? AND push_token = ?").bind(device.id, device.push_token).run();
      }
      if (!res.ok) console.error(`issuer: push to ${device.id}: HTTP ${res.status}`);
      return res.ok;
    } catch (err) {
      console.error(`issuer: push to ${device.id}: ${(err as Error).message}`);
      return false;
    }
  }

  // Through the relay: the ticket, the kind, whether it is urgent and a hash of the request's id (to fold repeats into
  // one notification). Nothing that names the environment, the agent or the note. A ticket the relay no longer
  // accepts (410) is dropped, as Apple's 410 drops a token.
  private async relayPush(relay: string, device: DeviceRow, note: PushNote): Promise<boolean> {
    try {
      const collapse = (await sha256b64(`shipkey-push:v1\n${note.id}`)).slice(0, 22);
      const res = await this.fetchImpl(`${relay.replace(/\/$/, "")}/v1/push`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ticket: device.push_token, kind: note.kind, collapse, urgent: Boolean(note.urgent) }),
        signal: AbortSignal.timeout(10_000)
      });
      if (res.status === 410) await this.db.prepare("UPDATE devices SET push_token = NULL, push_environment = NULL WHERE id = ? AND push_token = ?").bind(device.id, device.push_token).run();
      if (!res.ok) console.error(`issuer: relay push to ${device.id}: HTTP ${res.status}`);
      return res.ok;
    } catch (err) {
      console.error(`issuer: relay push to ${device.id}: ${(err as Error).message}`);
      return false;
    }
  }
}
