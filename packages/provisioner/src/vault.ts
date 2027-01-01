// Password manager to gateway: the owner's password manager is where provider keys live, and the gateway Worker's
// secrets are a copy of it.
//
//   POST {base}/app/vault                         signed by a paired device: the state below
//   POST {base}/vault/connect[/options]           an approver's passkey connects a vault, or changes its mapping
//   POST {base}/vault/disconnect[/options]        an approver's passkey forgets the token and stops the sync
//   POST {base}/keys/plans[/options]              an approver's passkey signs a key plan
//   POST {base}/keys/plans/<id>/remove[/options]  an approver's passkey ends a plan (the key stays where it is)
//   GET  {base}/keys/agent/plans                  the key agent: plans that wait for a key (Bearer: its token)
//   POST {base}/keys/agent/plans/<id>/result      the key agent: it needs the owner, it failed, or the sealed key
//
// A connection is a service account's token for one vault and a mapping: this field of that item is that secret of
// the gateway. The token arrives sealed to this deployment's configuration key (the issuer's sealed format, under
// the name VAULT_TOKEN), is kept sealed and is opened in memory for a sync. A sync (on connecting, and on the
// schedule) reads the mapped fields and writes the ones whose value changed into the gateway Worker's secrets; it
// writes no other Worker and no secret the gateway's key list does not name. What the gateway was last given is
// kept as a keyed digest, never as a value, and the state names secrets, never values.
//
// A key plan is the owner's signature under "this provider's key is kept in that item and rotated that often".
// manual: the owner made the key and pasted it; it arrives sealed (KEY_VALUE), is stored in the vault and dropped.
// agent: a key agent (a browser session outside this Worker) makes the key; it reads the plans that wait, reports
// when it needs the owner to sign in, and hands the key over sealed, which is stored in the vault the same way.
// Either way the key reaches the gateway through the vault and the sync, not past it.
//
// Every change is bound into the passkey challenge in the provisioner's form (shipkey-provisioner:v1, action,
// target, hash, nonce): vault-connect signs the kind, the vault, the whole mapping and the hash of the sealed token;
// key-plan signs every field of the plan and the hash of the sealed value.

import { randomB64, randomHex, sameString, sha256b64, utf8, b64urlEncode } from "../../issuer/src/crypto";
import type { D1Database } from "../../issuer/src/db";
import { Devices } from "../../issuer/src/devices";
import { HttpError as IssuerHttpError } from "../../issuer/src/grants";
import { configPublicKey, openValue } from "../../issuer/src/sealed";
import { type Approver, type AssertionCredential, AssertionError, clientDataOf, verifyAssertion } from "../../issuer/src/webauthn";
import { HttpError, putWorkerSecret } from "./provisioner";

export const VAULT_TOKEN = "VAULT_TOKEN";
export const KEY_VALUE = "KEY_VALUE";
const CHALLENGE_MS = 5 * 60_000;
const DAY = 86_400_000;
const MAX_ITEMS = 50;
const MAX_VALUE = 5000;             // a Worker secret holds 5 KB
const PLAN_FIELD = "credential";    // where a plan's key is kept in its item

export interface VaultRef { item: string; field: string }
export type VaultRead = { value: string } | { error: string };

/** How one kind of password manager is read (and written, when plans store keys there). */
export interface VaultReader {
  /** The fields' values, in the order asked. Throws when the vault cannot be read at all (a bad token, say). */
  read(token: string, vault: string, refs: VaultRef[]): Promise<VaultRead[]>;
  /** Why this kind cannot read a field so named, or null when it can. Asked before a mapping or a plan is taken. */
  check?(vault: string, ref: VaultRef): string | null;
  /** Puts a value into a field of an item, creating either. Absent when this kind cannot be written. */
  store?(token: string, vault: string, ref: VaultRef, value: string): Promise<void>;
}

const readers = new Map<string, VaultReader>();
/** A deployment's entry point names the readers it was built with (src/with-1password.ts). */
export function registerVaultReader(kind: string, reader: VaultReader | null) {
  if (reader) readers.set(kind, reader); else readers.delete(kind);
}

export interface GatewayKey {
  id: string;                 // "openai"
  name: string;               // "OpenAI"
  secret: string;             // the gateway Worker's secret
  console: string | null;     // where its owner creates a key by hand
  permissions: string[];      // what a key made for the gateway is asked to allow
  automated: boolean;         // whether the key agent can create it
}

// Providers this package knows by name. A deployment lists the ones its gateway holds (GATEWAY_KEYS) and may add its own.
const KNOWN: Record<string, { name: string; secret: string; console: string }> = {
  openai: { name: "OpenAI", secret: "OPENAI_API_KEY", console: "https://platform.openai.com/api-keys" },
  anthropic: { name: "Anthropic", secret: "ANTHROPIC_API_KEY", console: "https://console.anthropic.com/settings/keys" },
  xai: { name: "xAI", secret: "XAI_API_KEY", console: "https://console.x.ai/" },
  deepseek: { name: "DeepSeek", secret: "DEEPSEEK_API_KEY", console: "https://platform.deepseek.com/api_keys" },
  openrouter: { name: "OpenRouter", secret: "OPENROUTER_API_KEY", console: "https://openrouter.ai/settings/keys" },
  trustedrouter: { name: "TrustedRouter", secret: "TRUSTEDROUTER_API_KEY", console: "https://trustedrouter.com/console/api-keys?utm_source=shipkey" },
  ark: { name: "Volcengine Ark", secret: "ARK_API_KEY", console: "https://console.volcengine.com/ark" },
  gemini: { name: "Google Gemini", secret: "GEMINI_API_KEY", console: "https://aistudio.google.com/apikey" },
  elevenlabs: { name: "ElevenLabs", secret: "ELEVENLABS_API_KEY", console: "https://elevenlabs.io/app/settings/api-keys" },
  fish: { name: "Fish Audio", secret: "FISH_AUDIO_KEY", console: "https://fish.audio/app/api-keys" },
  fal: { name: "fal", secret: "FAL_KEY", console: "https://fal.ai/dashboard/keys" },
  runpod: { name: "RunPod", secret: "RUNPOD_KEY", console: "https://www.runpod.io/console/user/settings" },
  browseruse: { name: "Browser Use", secret: "BROWSERUSE_API_KEY", console: "https://cloud.browser-use.com/" }
};

const ID = /^[a-z0-9][a-z0-9-]{0,40}$/;
const SECRET = /^[A-Z][A-Z0-9_]{1,60}$/;

/** GATEWAY_KEYS: a list of known ids ("openai") and of {id, name?, secret?, console?, permissions?, automated?}. */
export function parseGatewayKeys(value: unknown): GatewayKey[] {
  let entries: unknown[];
  if (Array.isArray(value)) entries = value;
  else {
    const text = String(value ?? "").trim();
    if (!text) return [];
    if (text.startsWith("[")) {
      try { entries = JSON.parse(text) as unknown[]; } catch { throw new Error("GATEWAY_KEYS is not a JSON list"); }
    } else entries = text.split(",").map((s) => s.trim()).filter(Boolean);
  }
  const keys: GatewayKey[] = [];
  for (const entry of entries) {
    const o = (typeof entry === "string" ? { id: entry } : entry) as Record<string, unknown>;
    const id = String(o?.id ?? "");
    if (!ID.test(id)) throw new Error(`GATEWAY_KEYS: "${id.slice(0, 40)}" is not a provider id`);
    const known = KNOWN[id];
    const secret = String(o.secret ?? known?.secret ?? "");
    if (!SECRET.test(secret)) throw new Error(`GATEWAY_KEYS: ${id} needs "secret", the gateway secret its key is written to`);
    const console_ = o.console === undefined ? known?.console ?? null : o.console === null ? null : String(o.console);
    if (console_ !== null && !/^https:\/\/[^\s"<>]{1,300}$/.test(console_)) throw new Error(`GATEWAY_KEYS: ${id}: console must be an https URL`);
    if (keys.some((k) => k.id === id || k.secret === secret)) throw new Error(`GATEWAY_KEYS: ${id} or ${secret} is listed twice`);
    keys.push({
      id, name: clean(o.name ?? known?.name ?? id, 60), secret, console: console_,
      permissions: Array.isArray(o.permissions) ? o.permissions.map((p) => clean(p, 120)).filter(Boolean).slice(0, 12) : [],
      automated: o.automated === true
    });
  }
  return keys;
}

export interface VaultConfig {
  db: D1Database;
  devices: D1Database | null;     // the issuer's database: where paired devices are (read, never written)
  approvers: Approver[];
  rpId: string;
  origin: string;
  appOrigins?: string[];               // the origins of the Android apps the deployment names (app.ts)
  sealRoot: string | null;        // the secret the configuration key is derived from
  keys: GatewayKey[];
  gatewayWorker: string | null;   // the one Worker a sync writes to
  cloudflare: { api: string; accountId: string; token: string } | null;
  agentTokenHash: string | null;  // sha256 (base64url) of the key agent's token; without it no agent plan is taken
  fetchImpl?: typeof fetch;
  now?: () => number;
}

interface Item { item: string; field: string; secret: string }
interface Sync { at: string; changed: string[]; failed: { secret: string; reason: string }[] }
interface VaultRow {
  kind: string; name: string; items: string; token: string; can_write: number | null; connected_at: number; connected_by: string; last_sync: string | null;
}
interface PlanRow {
  id: string; provider: string; key_name: string; secret: string; item: string; rotate_days: number | null; mode: string; status: string;
  detail: string | null; handoff: string | null; created_at: number; created_by: string; updated_at: number; last_rotated_at: number | null; next_rotation_at: number | null;
}

type Action = "vault-connect" | "vault-disconnect" | "key-plan" | "key-plan-remove";
const challengeOf = (action: Action, target: string, hash: string, nonce: string) =>
  sha256b64(`shipkey-provisioner:v1\n${action}\n${target}\n${hash}\n${nonce}`);

const iso = (ms: number | null | undefined) => (typeof ms === "number" ? new Date(ms).toISOString() : null);
function clean(value: unknown, max: number): string {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
}
const short = (err: unknown) => clean((err as Error)?.message ?? err, 200) || "failed";
const bad = (code: string, message: string): never => { throw new HttpError(400, code, message); };

// A name in the vault: an item or a vault. No slash: it separates the parts of a reference.
function vaultName(value: unknown, what: string): string {
  const text = String(value ?? "");
  if (text !== clean(text, 100) || !text || text.includes("/")) bad("bad_request", `${what}: 1-100 characters, no slash`);
  return text;
}

// A field, or "<section>/<field>".
function fieldName(value: unknown): string {
  const text = value === undefined || value === null || value === "" ? PLAN_FIELD : String(value);
  const parts = text.split("/");
  if (text !== clean(text, 100) || parts.length > 2 || parts.some((p) => !p.trim())) bad("bad_request", "field: a field name, or section/field");
  return text;
}

function sealed(value: unknown, what: string): string {
  const text = String(value ?? "");
  if (!/^sealed1\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,12000}$/.test(text)) bad("sealed_invalid", `${what} must be sealed to this deployment's configuration key`);
  return text;
}

// The field a plan's key is kept in: the one its secret is already read from, when the plan keeps it in that same
// item; else the item's "credential".
function planField(mapping: Item[], secret: string, item: string): string {
  return mapping.find((i) => i.secret === secret && i.item === item)?.field ?? PLAN_FIELD;
}

export class Vault {
  private readonly now: () => number;
  private readonly f: typeof fetch;
  constructor(private readonly config: VaultConfig) {
    this.now = config.now ?? Date.now;
    this.f = config.fetchImpl ?? (((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init)) as typeof fetch);
  }

  private get db() { return this.config.db; }

  private root(): string {
    if (!this.config.sealRoot) throw new HttpError(503, "vault_not_configured", "This deployment has no configuration key for a vault token");
    return this.config.sealRoot;
  }

  private row(): Promise<VaultRow | null> {
    return this.db.prepare("SELECT * FROM vault WHERE id = 1").first<VaultRow>();
  }

  private key(secret: string): GatewayKey | undefined {
    return this.config.keys.find((k) => k.secret === secret);
  }

  private async audit(action: string, target: string, actor: string | null, detail = "") {
    await this.db.prepare("INSERT INTO audit (at, action, target, product, actor, detail) VALUES (?, ?, ?, NULL, ?, ?)").bind(this.now(), action, target, actor, detail.slice(0, 300)).run();
  }

  // ---- what the app reads ----

  private planView(row: PlanRow) {
    return {
      id: row.id, provider: row.provider, keyName: row.key_name, secret: row.secret, item: row.item, rotateDays: row.rotate_days, mode: row.mode,
      status: row.status, detail: row.detail, handoff: row.handoff, lastRotatedAt: iso(row.last_rotated_at), nextRotationAt: iso(row.next_rotation_at)
    };
  }

  async state() {
    const [row, plans] = await Promise.all([
      this.row(),
      this.db.prepare("SELECT * FROM key_plans ORDER BY created_at").all<PlanRow>()
    ]);
    const agent = Boolean(this.config.agentTokenHash);
    return {
      configKey: await configPublicKey(this.root()),
      providers: this.config.keys.map((k) => ({ id: k.id, name: k.name, secret: k.secret, console: k.console, permissions: k.permissions, automated: agent && k.automated })),
      vault: row && {
        kind: row.kind, name: row.name, items: JSON.parse(row.items) as Item[],
        canWrite: row.can_write === null ? (readers.get(row.kind)?.store ? null : false) : row.can_write === 1,
        connectedAt: iso(row.connected_at), lastSync: row.last_sync ? JSON.parse(row.last_sync) as Sync : null
      },
      plans: plans.results.map((plan) => this.planView(plan))
    };
  }

  /** POST /app/vault: the state, for a paired device. `text` is the body exactly as it was sent. */
  async forDevice(request: Request, text: string) {
    await this.authenticateDevice(request, text);
    return this.state();
  }

  /** Refuses a request not signed by one of the issuer's paired devices, or by a member's (issuer people.ts): this
   *  configuration holds only the owners, so a member's phone is nobody's here. `text` is the body exactly as it was sent. */
  async authenticateDevice(request: Request, text: string) {
    if (!this.config.devices) throw new HttpError(503, "devices_not_configured", "This provisioner cannot see the issuer's paired devices");
    const devices = new Devices({ db: this.config.devices, approvers: this.config.approvers, rpId: this.config.rpId, origin: this.config.origin, apps: [], now: this.now });
    try {
      await devices.authenticate(request, text);
    } catch (err) {
      if (err instanceof IssuerHttpError) throw new HttpError(err.status, err.code, err.message);
      throw err;
    }
  }

  // ---- passkey ----

  private async options(action: Action, target: string, hash: string) {
    if (!this.config.approvers.length) throw new HttpError(503, "no_approvers", "No approvers are configured");
    const nonce = randomB64(16);
    const challenge = await challengeOf(action, target, hash, nonce);
    const now = this.now();
    await this.db.batch([
      this.db.prepare("DELETE FROM challenges WHERE expires_at <= ?").bind(now),
      this.db.prepare("INSERT INTO challenges (challenge, nonce, action, target, expires_at) VALUES (?, ?, ?, ?, ?)").bind(challenge, nonce, action, target, now + CHALLENGE_MS)
    ]);
    return {
      publicKey: {
        challenge, rpId: this.config.rpId, timeout: 120_000, userVerification: "required",
        allowCredentials: this.config.approvers.map((a) => ({ type: "public-key", id: a.id, transports: ["internal", "hybrid"] }))
      }
    };
  }

  // The signed assertion for an action. The challenge is used up whether or not the signature verifies.
  private async approved(credential: AssertionCredential | undefined, action: Action, target: string, hash: string): Promise<string> {
    let signed: string;
    try { signed = String(clientDataOf(credential ?? ({} as AssertionCredential)).challenge ?? ""); } catch (err) { throw new HttpError(400, "passkey_invalid", (err as Error).message); }
    const pending = await this.db.prepare(
      "DELETE FROM challenges WHERE challenge = ? AND action = ? AND target = ? AND expires_at > ? RETURNING nonce"
    ).bind(signed, action, target, this.now()).first<{ nonce: string }>();
    if (!pending) throw new HttpError(400, "challenge_invalid", "Ask for a new passkey challenge");
    // The challenge must be the one for exactly this request, not merely one that was handed out.
    if (!sameString(signed, await challengeOf(action, target, hash, pending.nonce))) throw new HttpError(400, "challenge_invalid", "The request changed; ask again");
    try {
      const approver = await verifyAssertion({ credential: credential!, challenge: signed, rpId: this.config.rpId, origin: [this.config.origin, ...(this.config.appOrigins ?? [])], approvers: this.config.approvers });
      return `passkey:${approver.name ?? approver.id.slice(0, 8)}`;
    } catch (err) {
      if (err instanceof AssertionError) throw new HttpError(401, "passkey_invalid", err.message);
      throw err;
    }
  }

  // ---- connecting ----

  private async connection(body: any, current: VaultRow | null) {
    const kind = String(body?.kind ?? "");
    const reader = readers.get(kind);
    if (!reader) throw new HttpError(400, "vault_kind_unsupported", `This deployment reads: ${[...readers.keys()].join(", ") || "no password manager"}`);
    const name = vaultName(body?.name, "name");
    if (!Array.isArray(body?.items) || body.items.length > MAX_ITEMS) bad("bad_request", `items: a list of at most ${MAX_ITEMS}`);
    const items: Item[] = (body.items as any[]).map((raw) => {
      const secret = String(raw?.secret ?? "");
      if (!this.key(secret)) bad("secret_unknown", `${clean(secret, 60) || "?"} is not a key this gateway holds`);
      return { item: vaultName(raw?.item, "item"), field: fieldName(raw?.field), secret };
    }).sort((a, b) => (a.secret < b.secret ? -1 : 1));
    if (new Set(items.map((i) => i.secret)).size !== items.length) bad("bad_request", "items: each secret once");
    if (new Set(items.map((i) => `${i.item}/${i.field}`)).size !== items.length) bad("bad_request", "items: each field is one secret");
    for (const i of items) {
      const why = reader.check?.(name, i);
      if (why) bad("name_unreadable", `${i.secret}: ${why}`);
    }
    const token = body?.token === undefined || body?.token === null ? null : sealed(body.token, "token");
    if (!token && (!current || current.kind !== kind)) bad("token_required", "A service account token is needed to connect");
    const hash = await sha256b64(JSON.stringify([kind, name, items.map((i) => [i.item, i.field, i.secret]), token ? await sha256b64(token) : null]));
    return { kind, name, items, token, hash, reader };
  }

  private ready() {
    this.root();
    if (!this.config.cloudflare || !this.config.gatewayWorker) throw new HttpError(503, "gateway_not_configured", "This provisioner is not told which gateway Worker to write (GATEWAY_WORKER)");
  }

  async connectOptions(body: unknown) {
    this.ready();
    const c = await this.connection(body, await this.row());
    return this.options("vault-connect", c.name, c.hash);
  }

  async connect(body: any) {
    this.ready();
    const current = await this.row();
    const c = await this.connection(body, current);
    const approver = await this.approved(body?.credential, "vault-connect", c.name, c.hash);
    const sealedToken = c.token ?? current!.token;
    let token: string;
    try { token = await openValue(this.root(), VAULT_TOKEN, sealedToken); } catch { throw new HttpError(400, "sealed_invalid", "The token was not sealed to this deployment's configuration key"); }
    // Read once before anything is kept: a token that cannot read this vault is refused here, not at the next sync.
    let reads: VaultRead[];
    try { reads = await c.reader.read(token, c.name, c.items); } catch (err) { throw new HttpError(400, "vault_unreachable", `The vault could not be read: ${short(err)}`); }
    const now = this.now();
    const sameVault = current && current.kind === c.kind && current.name === c.name && !c.token;
    await this.db.prepare(
      `INSERT INTO vault (id, kind, name, items, token, can_write, connected_at, connected_by, last_sync) VALUES (1, ?, ?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, name = excluded.name, items = excluded.items, token = excluded.token,
         can_write = excluded.can_write, connected_at = excluded.connected_at, connected_by = excluded.connected_by`
    ).bind(c.kind, c.name, JSON.stringify(c.items), sealedToken, sameVault ? current!.can_write : null, sameVault ? current!.connected_at : now, approver).run();
    await this.audit("vault-connect", c.name, approver, `${c.kind}; ${c.items.map((i) => i.secret).join(", ")}`);
    console.log(JSON.stringify({ event: "vault_connected", kind: c.kind, secrets: c.items.map((i) => i.secret), by: approver }));
    await this.write(c.items, reads);
    return this.state();
  }

  async disconnectOptions() {
    const row = await this.row();
    if (!row) throw new HttpError(409, "vault_not_connected", "No vault is connected");
    return this.options("vault-disconnect", row.name, "-");
  }

  async disconnect(body: any) {
    const row = await this.row();
    if (!row) throw new HttpError(409, "vault_not_connected", "No vault is connected");
    const approver = await this.approved(body?.credential, "vault-disconnect", row.name, "-");
    // The digests go too, so a later connection writes every secret again. The gateway keeps the keys it has.
    await this.db.batch([this.db.prepare("DELETE FROM vault WHERE id = 1"), this.db.prepare("DELETE FROM vault_values")]);
    await this.audit("vault-disconnect", row.name, approver);
    console.log(JSON.stringify({ event: "vault_disconnected", by: approver }));
    return this.state();
  }

  // ---- the sync ----

  private async digest(secret: string, value: string): Promise<string> {
    const key = await crypto.subtle.importKey("raw", utf8(this.root()), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return b64urlEncode(await crypto.subtle.sign("HMAC", key, utf8(`shipkey/vault-digest/v1\n${secret}\n${value}`)));
  }

  // Writes what was read into the gateway: only secrets whose value changed, only the gateway Worker.
  private async write(items: Item[], reads: VaultRead[]): Promise<Sync> {
    const { cloudflare, gatewayWorker } = this.config;
    const sync: Sync = { at: iso(this.now())!, changed: [], failed: [] };
    const { results } = await this.db.prepare("SELECT secret, digest FROM vault_values").all<{ secret: string; digest: string }>();
    const known = new Map(results.map((r) => [r.secret, r.digest]));
    for (const [index, item] of items.entries()) {
      const read = reads[index];
      try {
        if (!this.key(item.secret)) throw new Error("no longer a key this gateway holds");
        if (!read || "error" in read) throw new Error(read?.error || "no answer");
        if (!read.value.trim()) throw new Error("the field is empty");
        if (read.value.length > MAX_VALUE) throw new Error("the value is too long for a Worker secret");
        const digest = await this.digest(item.secret, read.value);
        if (known.get(item.secret) === digest) continue;
        if (!cloudflare || !gatewayWorker) throw new Error("the gateway Worker is not configured");
        await putWorkerSecret(this.f, cloudflare, gatewayWorker, item.secret, read.value);
        await this.db.prepare(
          "INSERT INTO vault_values (secret, digest, written_at) VALUES (?, ?, ?) ON CONFLICT (secret) DO UPDATE SET digest = excluded.digest, written_at = excluded.written_at"
        ).bind(item.secret, digest, this.now()).run();
        sync.changed.push(item.secret);
      } catch (err) {
        sync.failed.push({ secret: item.secret, reason: short(err) });
      }
    }
    await this.db.prepare("UPDATE vault SET last_sync = ? WHERE id = 1").bind(JSON.stringify(sync)).run();
    if (sync.changed.length || sync.failed.length) {
      await this.audit("vault-sync", gatewayWorker ?? "-", null, `written: ${sync.changed.join(", ") || "none"}; failed: ${sync.failed.map((f) => f.secret).join(", ") || "none"}`);
      console.log(JSON.stringify({ event: "vault_synced", changed: sync.changed, failed: sync.failed.map((f) => f.secret) }));
    }
    return sync;
  }

  /** Reads the vault and writes what changed. null when no vault is connected. Never throws for the vault's sake. */
  async sync(): Promise<Sync | null> {
    const row = await this.row();
    if (!row) return null;
    const items = JSON.parse(row.items) as Item[];
    let reads: VaultRead[];
    try {
      const reader = readers.get(row.kind);
      if (!reader) throw new Error(`this deployment no longer reads ${row.kind}`);
      reads = await reader.read(await openValue(this.root(), VAULT_TOKEN, row.token), row.name, items);
    } catch (err) {
      reads = items.map(() => ({ error: short(err) }));
    }
    return this.write(items, reads);
  }

  // ---- key plans ----

  private async planOf(body: any) {
    const provider = this.config.keys.find((k) => k.id === String(body?.provider ?? ""));
    if (!provider) throw new HttpError(400, "provider_unknown", "Not a key this gateway holds");
    const keyName = clean(body?.keyName, 80);
    if (!keyName || keyName !== String(body?.keyName)) bad("bad_request", "keyName: 1-80 characters");
    const item = vaultName(body?.item, "item");
    const rotateDays = body?.rotateDays === undefined || body?.rotateDays === null ? null : Number(body.rotateDays);
    if (rotateDays !== null && (!Number.isInteger(rotateDays) || rotateDays < 1 || rotateDays > 730)) bad("bad_request", "rotateDays: 1-730, or none");
    const mode = String(body?.mode ?? "");
    if (mode !== "agent" && mode !== "manual") bad("bad_request", "mode: agent or manual");
    const value = body?.value === undefined || body?.value === null ? null : sealed(body.value, "value");
    if (mode === "manual" && !value) bad("value_required", "A manual plan carries the key, sealed");
    if (mode === "agent" && value) bad("bad_request", "An agent plan carries no key");
    if (mode === "agent" && !(this.config.agentTokenHash && provider.automated)) {
      throw new HttpError(409, "agent_unavailable", `No key agent creates ${provider.name} keys here; make the key yourself and paste it`);
    }
    const row = await this.row();
    if (!row) throw new HttpError(409, "vault_not_connected", "Connect a vault first: a plan's key is kept there");
    if (!readers.get(row.kind)?.store || row.can_write === 0) throw new HttpError(409, "vault_read_only", "The service account cannot write to the vault, so there is nowhere to keep a new key");
    // Where the key will be kept must be a place the sync can read, and no other secret's place: a second key
    // stored there would replace the first and reach both secrets.
    const mapping = JSON.parse(row.items) as Item[];
    const field = planField(mapping, provider.secret, item);
    const why = readers.get(row.kind)?.check?.(row.name, { item, field });
    if (why) bad("name_unreadable", why);
    const taken = mapping.find((i) => i.secret !== provider.secret && i.item === item && i.field === field);
    if (taken) throw new HttpError(409, "item_taken", `That item's ${field} field already holds ${taken.secret}; keep this key in an item of its own`);
    const hash = await sha256b64(JSON.stringify([provider.id, keyName, item, rotateDays, mode, value ? await sha256b64(value) : null]));
    return { provider, keyName, item, rotateDays, mode, value, hash, vault: row };
  }

  async planOptions(body: unknown) {
    this.ready();
    const p = await this.planOf(body);
    return this.options("key-plan", p.provider.id, p.hash);
  }

  async plan(body: any) {
    this.ready();
    const p = await this.planOf(body);
    const approver = await this.approved(body?.credential, "key-plan", p.provider.id, p.hash);
    const now = this.now();
    const id = `kp-${randomHex(10)}`;
    await this.db.prepare(
      `INSERT INTO key_plans (id, provider, key_name, secret, item, rotate_days, mode, status, detail, handoff, created_at, created_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'creating', NULL, NULL, ?, ?, ?)
       ON CONFLICT (provider) DO UPDATE SET id = excluded.id, key_name = excluded.key_name, secret = excluded.secret, item = excluded.item,
         rotate_days = excluded.rotate_days, mode = excluded.mode, status = 'creating', detail = NULL, handoff = NULL,
         created_at = excluded.created_at, created_by = excluded.created_by, updated_at = excluded.updated_at`
    ).bind(id, p.provider.id, p.keyName, p.provider.secret, p.item, p.rotateDays, p.mode, now, approver, now).run();
    await this.audit("key-plan", p.provider.id, approver, `${p.mode}; item ${p.item}; rotate ${p.rotateDays ?? "never"}`);
    console.log(JSON.stringify({ event: "key_plan", provider: p.provider.id, mode: p.mode, by: approver }));
    if (p.value) await this.keep(id, p.value);
    return this.state();
  }

  // A sealed key for a plan: opened, stored in the plan's item, mapped to its secret, synced into the gateway, dropped.
  private async keep(id: string, sealedValue: string) {
    const plan = await this.db.prepare("SELECT * FROM key_plans WHERE id = ?").bind(id).first<PlanRow>();
    const row = await this.row();
    if (!plan) throw new HttpError(404, "not_found", "No such plan");
    const fail = async (status: number, code: string, message: string): Promise<never> => {
      await this.db.prepare("UPDATE key_plans SET status = 'failed', detail = ?, handoff = NULL, updated_at = ? WHERE id = ?").bind(message.slice(0, 300), this.now(), id).run();
      throw new HttpError(status, code, message);
    };
    if (!row) return fail(409, "vault_not_connected", "No vault is connected");
    const reader = readers.get(row.kind);
    if (!reader?.store) return fail(409, "vault_read_only", "This vault cannot be written");
    let value: string;
    try { value = await openValue(this.root(), KEY_VALUE, sealedValue); } catch { return fail(400, "sealed_invalid", "The key was not sealed to this deployment's configuration key"); }
    if (!value.trim() || value.length > MAX_VALUE) return fail(400, "bad_request", "The key is empty or too long");
    const mapping = JSON.parse(row.items) as Item[];
    const field = planField(mapping, plan.secret, plan.item);
    // Checked when the plan was signed; the mapping may have changed since (an agent's plan waits for its key).
    const taken = mapping.find((i) => i.secret !== plan.secret && i.item === plan.item && i.field === field);
    if (taken) return fail(409, "item_taken", `That item's ${field} field now holds ${taken.secret}`);
    try {
      await reader.store(await openValue(this.root(), VAULT_TOKEN, row.token), row.name, { item: plan.item, field }, value);
    } catch (err) {
      const reason = short(err);
      if (/permission|forbidden|read.?only|not allowed|unauthori[sz]ed/i.test(reason)) await this.db.prepare("UPDATE vault SET can_write = 0 WHERE id = 1").run();
      return fail(502, "vault_write_failed", `The key could not be stored in the vault: ${reason}`);
    }
    const now = this.now();
    const items = mapping.filter((i) => i.secret !== plan.secret)
      .concat({ item: plan.item, field, secret: plan.secret }).sort((a, b) => (a.secret < b.secret ? -1 : 1));
    await this.db.batch([
      this.db.prepare("UPDATE vault SET items = ?, can_write = 1 WHERE id = 1").bind(JSON.stringify(items)),
      this.db.prepare("UPDATE key_plans SET status = 'active', detail = NULL, handoff = NULL, updated_at = ?, last_rotated_at = ?, next_rotation_at = ? WHERE id = ?")
        .bind(now, now, plan.rotate_days ? now + plan.rotate_days * DAY : null, id)
    ]);
    // Through the vault, as every key: what the gateway gets is what the vault now holds.
    const sync = await this.sync();
    const failed = sync?.failed.find((f) => f.secret === plan.secret);
    if (failed) await this.db.prepare("UPDATE key_plans SET detail = ? WHERE id = ?").bind(`Stored in the vault; not in the gateway yet: ${failed.reason}`.slice(0, 300), id).run();
  }

  private async planRow(id: string): Promise<PlanRow> {
    const plan = /^kp-[a-f0-9]{20}$/.test(id) ? await this.db.prepare("SELECT * FROM key_plans WHERE id = ?").bind(id).first<PlanRow>() : null;
    if (!plan) throw new HttpError(404, "not_found", "No such plan");
    return plan;
  }

  async removePlanOptions(id: string) {
    const plan = await this.planRow(id);
    return this.options("key-plan-remove", plan.id, await sha256b64(`${plan.id}\n${plan.provider}\n${plan.secret}`));
  }

  async removePlan(id: string, body: any) {
    const plan = await this.planRow(id);
    const approver = await this.approved(body?.credential, "key-plan-remove", plan.id, await sha256b64(`${plan.id}\n${plan.provider}\n${plan.secret}`));
    await this.db.prepare("DELETE FROM key_plans WHERE id = ?").bind(plan.id).run();
    await this.audit("key-plan-remove", plan.provider, approver);
    return this.state();
  }

  // ---- the key agent ----

  private async agent(request: Request) {
    const auth = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    const expected = this.config.agentTokenHash;
    if (!expected || !auth || !sameString(await sha256b64(auth), expected)) throw new HttpError(401, "agent_token_required", "Only the key agent reads key plans");
  }

  /** The plans that wait for a key, and the key they are sealed to. */
  async agentPlans(request: Request) {
    await this.agent(request);
    const { results } = await this.db.prepare("SELECT * FROM key_plans WHERE mode = 'agent' AND status IN ('creating', 'waiting') ORDER BY updated_at LIMIT 20").all<PlanRow>();
    return {
      configKey: await configPublicKey(this.root()),
      sealAs: KEY_VALUE,
      plans: results.map((plan) => {
        const key = this.config.keys.find((k) => k.id === plan.provider);
        return {
          id: plan.id, provider: plan.provider, name: key?.name ?? plan.provider, keyName: plan.key_name, console: key?.console ?? null,
          permissions: key?.permissions ?? [], status: plan.status, rotation: plan.last_rotated_at !== null
        };
      })
    };
  }

  /** What became of a plan: {state: "waiting", handoff, detail?}, {state: "failed", detail} or {state: "created", value}. */
  async agentResult(request: Request, id: string, body: any) {
    await this.agent(request);
    const plan = await this.planRow(id);
    if (plan.mode !== "agent" || (plan.status !== "creating" && plan.status !== "waiting")) throw new HttpError(409, "not_waiting", "This plan does not wait for a key");
    const state = String(body?.state ?? "");
    const now = this.now();
    if (state === "waiting") {
      const handoff = String(body?.handoff ?? "");
      if (!/^https:\/\/[^\s"<>]{1,500}$/.test(handoff)) bad("bad_request", "handoff: the https page where the owner signs in");
      await this.db.prepare("UPDATE key_plans SET status = 'waiting', handoff = ?, detail = ?, updated_at = ? WHERE id = ?").bind(handoff, clean(body?.detail, 300) || null, now, plan.id).run();
    } else if (state === "failed") {
      await this.db.prepare("UPDATE key_plans SET status = 'failed', handoff = NULL, detail = ?, updated_at = ? WHERE id = ?").bind(clean(body?.detail, 300) || "The key agent gave up", now, plan.id).run();
    } else if (state === "created") {
      await this.keep(plan.id, sealed(body?.value, "value"));
    } else bad("bad_request", "state: waiting, failed or created");
    return { plan: this.planView((await this.db.prepare("SELECT * FROM key_plans WHERE id = ?").bind(plan.id).first<PlanRow>())!) };
  }

  // ---- the schedule ----

  /** Every run of the schedule: plans whose rotation is due start again, then the sync. */
  async sweep() {
    const now = this.now();
    // An agent's plan goes back to the agent; a manual one waits for the owner's next key.
    await this.db.batch([
      this.db.prepare("UPDATE key_plans SET status = 'creating', detail = 'Rotation is due', updated_at = ? WHERE status = 'active' AND mode = 'agent' AND next_rotation_at <= ?").bind(now, now),
      this.db.prepare("UPDATE key_plans SET status = 'waiting', detail = 'Rotation is due: make a new key and paste it', updated_at = ? WHERE status = 'active' AND mode = 'manual' AND next_rotation_at <= ?").bind(now, now)
    ]);
    if (this.config.sealRoot) await this.sync();
  }
}
