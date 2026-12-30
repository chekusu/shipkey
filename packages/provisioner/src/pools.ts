// Key pools (the gateway's README, "Key pools"), kept here and changed only with the owner's passkey.
//
// A coding agent (through the shipkey plugin, with the gateway token of an environment the issuer approved) proposes a
// change: add a member to a pool, change one, remove one. The owner is mailed a link with a check code, reads the change
// on the approval page and approves it with a passkey; the challenge covers the exact change. Only then is the new set
// of pools signed with this provisioner's key and written into the KV store the gateway reads (POOL_STORE). Nothing
// here is a key: a member names the gateway secret its key is in, and keys reach the gateway through the vault sync
// (vault.ts) or by hand, as before.
//
//   GET  {base}/pools                 the pools now (Bearer: a gateway token)
//   POST {base}/pools/changes         propose a change (Bearer: a gateway token) -> id, check code, approval link
//   GET  {base}/pools/changes/<id>    its state
//   approval: the same page, /approvals/find and /actions/options|act as product token requests, by check code.

import { type MailParts, mailHtml, mailText } from "../../issuer/src/brand";
import { b64urlEncode, randomB64, randomHex, sameString, sha256b64, type SigningKey } from "../../issuer/src/crypto";
import type { D1Database } from "../../issuer/src/db";
import { type Approver, type AssertionCredential, AssertionError, clientDataOf, verifyAssertion } from "../../issuer/src/webauthn";
import { parsePools, POOL_SIGNING_CONTEXT, type Pools } from "../../gateway/src/pools";
import { verifyGrantToken } from "../../gateway/src/token";
import { approvalLink, HttpError, type Mailer, requestCode } from "./provisioner";

const CHANGE_ID = /^pc-[a-f0-9]{20}$/;
const PENDING_MS = 24 * 3600_000;
const CHALLENGE_MS = 5 * 60_000;
const MEMBER_FIELDS = ["id", "secret", "kind", "account", "weight", "creditExpires", "paused", "credit", "window", "limit", "terms", "note"] as const;
const SETTABLE = ["kind", "account", "weight", "creditExpires", "paused", "credit", "window", "limit", "terms", "note"] as const;

export interface PoolStoreWriter {
  put(key: string, value: string): Promise<void>;
}

export interface PoolKeeperConfig {
  db: D1Database;
  signingKey: SigningKey | null;
  requesterKeys: string[];
  requesterAudience?: string;
  approvers: Approver[];
  rpId: string;
  origin: string;
  appOrigins?: string[];               // the origins of the Android apps the deployment names (app.ts)
  approveUrl: string;
  mailer: Mailer | null;
  store: PoolStoreWriter | null;      // the KV namespace the gateway reads (its POOL_STORE)
  storeKey: string;                   // default "pools"
  providers: string[];                // the gateway routes a pool may be for
  secrets: string[];                  // the gateway secrets a member may name (GATEWAY_KEYS and POOL_SECRETS)
  fetchImpl?: typeof fetch;
  now?: () => number;
}

// What an agent may propose. One member at a time, so the owner reads one thing and signs one thing.
export type PoolChange =
  | { op: "add"; pool: string; provider: string; origin: "prod" | "test"; member: Record<string, unknown> }
  | { op: "set"; pool: string; member: string; fields: Record<string, unknown> }
  | { op: "remove"; pool: string; member: string };

interface ChangeRow {
  id: string; code: string; change: string; change_hash: string; note: string; requested_by: string; status: string;
  created_at: number; expires_at: number; decided_at: number | null; decided_by: string | null; version: number | null; error: string | null;
}

interface StateRow { id: number; version: number; pools: string; envelope: string | null; updated_at: number; updated_by: string | null; written_at: number | null }

const iso = (ms: number | null | undefined) => (typeof ms === "number" ? new Date(ms).toISOString() : null);
const clean = (value: unknown, max: number) => String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);

function canonicalMember(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of MEMBER_FIELDS) if (input[field] !== undefined && input[field] !== null && input[field] !== "") out[field] = input[field];
  return out;
}

// The change in one canonical form: what the hash covers and the page shows. Throws HttpError on anything else.
export function parseChange(body: unknown): PoolChange {
  const b = (body ?? {}) as Record<string, unknown>;
  const pool = String(b.pool ?? "");
  if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(pool)) throw new HttpError(400, "bad_pool", "pool: lowercase letters, digits and dashes");
  const extra = (fields: Record<string, unknown>, allowed: readonly string[], what: string) => {
    for (const key of Object.keys(fields)) if (!allowed.includes(key)) throw new HttpError(400, "bad_change", `${what}.${key} is not allowed`);
  };
  const text = (value: unknown, max: number) => (typeof value === "string" ? clean(value, max) : value);
  const member = (raw: unknown, allowed: readonly string[], what: string) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new HttpError(400, "bad_change", `${what} must be an object`);
    const m = raw as Record<string, unknown>;
    extra(m, allowed, what);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(m)) out[k] = ["terms", "note", "account", "window", "limit"].includes(k) ? text(v, k === "terms" || k === "note" ? 300 : 80) : v;
    return out;
  };
  if (b.op === "add") {
    extra(b, ["op", "pool", "provider", "origin", "member", "note"], "change");
    if (b.origin !== "prod" && b.origin !== "test") throw new HttpError(400, "bad_origin", 'origin: "prod" or "test"');
    return { op: "add", pool, provider: String(b.provider ?? ""), origin: b.origin, member: canonicalMember(member(b.member, MEMBER_FIELDS, "member")) };
  }
  if (b.op === "set") {
    extra(b, ["op", "pool", "member", "fields", "note"], "change");
    const fields = member(b.fields, SETTABLE, "fields");
    if (!Object.keys(fields).length) throw new HttpError(400, "bad_change", "fields: what to change");
    return { op: "set", pool, member: String(b.member ?? ""), fields };
  }
  if (b.op === "remove") {
    extra(b, ["op", "pool", "member", "note"], "change");
    return { op: "remove", pool, member: String(b.member ?? "") };
  }
  throw new HttpError(400, "bad_op", "op: add, set or remove");
}

// The pools after a change, as stored (members keep the fields the gateway does not use, such as credit and terms).
export function applyChange(current: Record<string, any>, change: PoolChange): Record<string, any> {
  const pools: Record<string, any> = JSON.parse(JSON.stringify(current));
  const pool = pools[change.pool];
  if (change.op === "add") {
    if (pool && (pool.provider !== change.provider || pool.origin !== change.origin)) {
      throw new HttpError(409, "pool_mismatch", `${change.pool} is a ${pool.origin} pool for ${pool.provider}`);
    }
    const target = pool ?? (pools[change.pool] = { provider: change.provider, origin: change.origin, members: [] });
    if (target.members.some((m: any) => m.id === change.member.id)) throw new HttpError(409, "member_exists", `${change.pool} already has ${String(change.member.id)}`);
    target.members.push(change.member);
    return pools;
  }
  if (!pool) throw new HttpError(404, "no_pool", `No pool ${change.pool}`);
  const index = pool.members.findIndex((m: any) => m.id === change.member);
  if (index < 0) throw new HttpError(404, "no_member", `${change.pool} has no member ${change.member}`);
  if (change.op === "set") {
    const next = { ...pool.members[index] };
    for (const [k, v] of Object.entries(change.fields)) {
      if (v === null || v === "" || v === false) delete next[k];
      else next[k] = v;
    }
    pool.members[index] = canonicalMember(next);
  } else {
    pool.members.splice(index, 1);
    if (!pool.members.length) delete pools[change.pool];
  }
  return pools;
}

// What the passkey signs for a pool change: its id and the hash of its canonical form.
const changeChallenge = (action: "pool-approve" | "pool-reject", id: string, hash: string, nonce: string) =>
  sha256b64(`shipkey-provisioner:v1\n${action}\n${id}\n${hash}\n${nonce}`);

export class PoolKeeper {
  private readonly now: () => number;
  private readonly f: typeof fetch;
  constructor(private readonly config: PoolKeeperConfig) {
    this.now = config.now ?? Date.now;
    this.f = config.fetchImpl ?? (((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init)) as typeof fetch);
  }

  private get db() { return this.config.db; }

  private async asker(request: Request) {
    const auth = (request.headers.get("x-shipkey-token") || request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
    const asker = auth ? await verifyGrantToken(auth, this.config.requesterKeys, this.now(), this.config.requesterAudience || undefined) : null;
    if (!asker) throw new HttpError(401, "grant_token_required", "Send a gateway token from an approved environment (Authorization: Bearer, or x-shipkey-token)");
    return asker;
  }

  private async state(): Promise<StateRow> {
    return (await this.db.prepare("SELECT * FROM pool_state WHERE id = 1").first<StateRow>())
      ?? { id: 1, version: 0, pools: "{}", envelope: null, updated_at: 0, updated_by: null, written_at: null };
  }

  // Checks pools as the gateway will: its own rules, plus what this deployment allows members to name.
  private validate(pools: Record<string, any>): void {
    try { parsePools(pools, this.config.providers.length ? this.config.providers : undefined); } catch (err) {
      throw new HttpError(409, "pool_invalid", (err as Error).message);
    }
    for (const [name, pool] of Object.entries(pools)) {
      for (const m of pool.members as any[]) {
        if (!this.config.secrets.includes(m.secret)) throw new HttpError(409, "secret_not_offered", `${name}/${m.id}: ${m.secret} is not one of the gateway's keys here (GATEWAY_KEYS, POOL_SECRETS)`);
      }
    }
  }

  private view(row: ChangeRow) {
    const change = JSON.parse(row.change) as PoolChange;
    return {
      id: row.id, kind: "pool", status: row.status, change, note: row.note, requestedBy: row.requested_by,
      createdAt: iso(row.created_at), expiresAt: iso(row.expires_at), decidedAt: iso(row.decided_at), decidedBy: row.decided_by,
      version: row.version, error: row.error,
      // What the approval page shows in the fields every request has.
      product: `${change.pool}`, providers: [] as string[]
    };
  }

  async list(request: Request) {
    await this.asker(request);
    const s = await this.state();
    return { version: s.version, updatedAt: iso(s.updated_at), writtenAt: iso(s.written_at), pools: JSON.parse(s.pools) };
  }

  async propose(request: Request, body: Record<string, unknown>) {
    const asker = await this.asker(request);
    if (!this.config.signingKey) throw new HttpError(503, "not_configured", "This provisioner has no signing key");
    if (!this.config.store) throw new HttpError(503, "pools_not_configured", "This provisioner has no pool store (POOL_STORE)");
    const change = parseChange(body);
    // Checked now, so an agent hears at once what cannot work; checked again against the pools of the moment of approval.
    this.validate(applyChange(JSON.parse((await this.state()).pools), change));
    const now = this.now();
    const canonical = JSON.stringify(change);
    const row: ChangeRow = {
      id: `pc-${randomHex(10)}`, code: requestCode(), change: canonical, change_hash: await sha256b64(canonical),
      note: clean(body?.note, 200), requested_by: asker.env, status: "pending", created_at: now, expires_at: now + PENDING_MS,
      decided_at: null, decided_by: null, version: null, error: null
    };
    await this.db.prepare(
      "INSERT INTO pool_changes (id, code, change, change_hash, note, requested_by, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)"
    ).bind(row.id, row.code, row.change, row.change_hash, row.note, row.requested_by, now, row.expires_at).run();
    await this.audit("pool-request", row.id, `env:${asker.env}`, describe(change, false));
    const notified = await this.notify(row, change);
    console.log(JSON.stringify({ event: "pool_change_requested", change: row.id, op: change.op, pool: change.pool, by: asker.env, notified }));
    return { change: this.view(row), code: row.code, approveUrl: approvalLink(this.config.approveUrl, row.code), notified };
  }

  async status(id: string) {
    if (!CHANGE_ID.test(id)) throw new HttpError(404, "not_found", "No such change");
    const row = await this.db.prepare("SELECT * FROM pool_changes WHERE id = ?").bind(id).first<ChangeRow>();
    if (!row) throw new HttpError(404, "not_found", "No such change");
    return { id: row.id, status: row.status, version: row.version, error: row.error };
  }

  // Whether a check code is a pool change's (the approval page sends every code to the same endpoints).
  async byCode(code: string): Promise<ChangeRow | null> {
    if (!code) return null;
    return this.db.prepare("SELECT * FROM pool_changes WHERE code = ?").bind(code).first<ChangeRow>();
  }

  async find(row: ChangeRow) {
    const s = await this.state();
    return { request: { ...this.view(row), poolsNow: JSON.parse(s.pools) } };
  }

  async options(row: ChangeRow, action: string) {
    if (action !== "approve" && action !== "reject") throw new HttpError(400, "bad_action", "action: approve or reject");
    if (row.status !== "pending" || row.expires_at <= this.now()) throw new HttpError(409, "not_pending", "This change is no longer waiting");
    if (action === "approve") this.validate(applyChange(JSON.parse((await this.state()).pools), JSON.parse(row.change)));
    const kind = action === "approve" ? "pool-approve" : "pool-reject";
    const nonce = randomB64(16);
    const challenge = await changeChallenge(kind, row.id, row.change_hash, nonce);
    const now = this.now();
    await this.db.batch([
      this.db.prepare("DELETE FROM challenges WHERE expires_at <= ?").bind(now),
      this.db.prepare("INSERT INTO challenges (challenge, nonce, action, target, expires_at) VALUES (?, ?, ?, ?, ?)").bind(challenge, nonce, kind, row.id, now + CHALLENGE_MS)
    ]);
    return {
      publicKey: {
        challenge, rpId: this.config.rpId, timeout: 120_000, userVerification: "required",
        allowCredentials: this.config.approvers.map((a) => ({ type: "public-key", id: a.id, transports: ["internal", "hybrid"] }))
      }
    };
  }

  async act(row: ChangeRow, action: string, credential: AssertionCredential) {
    if (action !== "approve" && action !== "reject") throw new HttpError(400, "bad_action", "action: approve or reject");
    const kind = action === "approve" ? "pool-approve" : "pool-reject";
    if (!sameString(await sha256b64(row.change), row.change_hash)) throw new HttpError(409, "plan_changed", "The stored change does not match its approval");
    const approver = await this.passkey(credential, kind, row.id, row.change_hash);
    const now = this.now();
    if (action === "reject") {
      const { meta } = await this.db.prepare("UPDATE pool_changes SET status = 'rejected', decided_at = ?, decided_by = ? WHERE id = ? AND status = 'pending'")
        .bind(now, approver, row.id).run();
      if (meta.changes !== 1) throw new HttpError(409, "not_pending", "This change is no longer waiting");
      await this.audit("pool-reject", row.id, approver);
      return { request: this.view({ ...row, status: "rejected", decided_at: now, decided_by: approver }) };
    }
    if (row.status !== "pending" || row.expires_at <= now) throw new HttpError(409, "not_pending", "This change is no longer waiting");
    const s = await this.state();
    const pools = applyChange(JSON.parse(s.pools), JSON.parse(row.change));
    this.validate(pools);
    const version = s.version + 1;
    const envelope = await signPools(this.config.signingKey!, pools, now);
    // The version guards against two approvals at once: only one of them moves the state on.
    const statements = [
      this.db.prepare("UPDATE pool_state SET version = ?, pools = ?, envelope = ?, updated_at = ?, updated_by = ? WHERE id = 1 AND version = ?").bind(version, JSON.stringify(pools), envelope, now, approver, s.version),
      // Approved only if this batch's state update is the one that landed.
      this.db.prepare("UPDATE pool_changes SET status = 'approved', decided_at = ?, decided_by = ?, version = ? WHERE id = ? AND status = 'pending' AND (SELECT envelope FROM pool_state WHERE id = 1) = ?")
        .bind(now, approver, version, row.id, envelope)
    ];
    const results = await this.db.batch(statements);
    if (results.some((r) => r.meta.changes !== 1)) throw new HttpError(409, "busy", "The pools changed meanwhile; try again");
    await this.audit("pool-approve", row.id, approver, `v${version} ${describe(JSON.parse(row.change), false)}`);
    const written = await this.publish();
    console.log(JSON.stringify({ event: "pool_change_approved", change: row.id, version, by: approver, written }));
    const done = { ...row, status: "approved", decided_at: now, decided_by: approver, version, error: written ? null : "store_pending" };
    if (!written) await this.db.prepare("UPDATE pool_changes SET error = 'store_pending' WHERE id = ?").bind(row.id).run();
    return { request: this.view(done) };
  }

  // Writes the signed pools into the store: after an approval and on every scheduled run (a lost write is made good).
  async publish(): Promise<boolean> {
    const s = await this.state();
    if (!this.config.store || !s.envelope) return false;
    try {
      await this.config.store.put(this.config.storeKey, s.envelope);
      await this.db.prepare("UPDATE pool_state SET written_at = ? WHERE id = 1").bind(this.now()).run();
      return true;
    } catch (err) {
      console.error(`pools: the store could not be written: ${(err as Error).message}`);
      return false;
    }
  }

  async sweep() {
    await this.db.prepare("UPDATE pool_changes SET status = 'lapsed' WHERE status = 'pending' AND expires_at <= ?").bind(this.now()).run();
    await this.publish();
  }

  private async passkey(credential: AssertionCredential, action: string, target: string, hash: string): Promise<string> {
    let signed: string;
    try { signed = String(clientDataOf(credential).challenge ?? ""); } catch (err) { throw new HttpError(400, "passkey_invalid", (err as Error).message); }
    const pending = await this.db.prepare(
      "DELETE FROM challenges WHERE challenge = ? AND action = ? AND target = ? AND expires_at > ? RETURNING nonce"
    ).bind(signed, action, target, this.now()).first<{ nonce: string }>();
    if (!pending) throw new HttpError(400, "challenge_invalid", "Ask for a new passkey challenge");
    if (!sameString(signed, await changeChallenge(action as "pool-approve", target, hash, pending.nonce))) throw new HttpError(400, "challenge_invalid", "The change changed; ask again");
    try {
      const approver = await verifyAssertion({ credential, challenge: signed, rpId: this.config.rpId, origin: [this.config.origin, ...(this.config.appOrigins ?? [])], approvers: this.config.approvers });
      return `passkey:${approver.name ?? approver.id.slice(0, 8)}`;
    } catch (err) {
      if (err instanceof AssertionError) throw new HttpError(401, "passkey_invalid", err.message);
      throw err;
    }
  }

  private async audit(action: string, target: string, actor: string | null, detail = "") {
    await this.db.prepare("INSERT INTO audit (at, action, target, product, actor, detail) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(this.now(), action, target, null, actor, detail.slice(0, 500)).run();
  }

  private async notify(row: ChangeRow, change: PoolChange): Promise<string> {
    const m = this.config.mailer;
    if (!m || !m.to.length) return "off";
    const zh = m.locale === "zh";
    const link = approvalLink(this.config.approveUrl, row.code);
    const parts: MailParts = {
      preheader: zh ? `${row.requested_by} 申请修改 key 池 ${change.pool}。` : `${row.requested_by} asks to change the key pool ${change.pool}.`,
      eyebrow: zh ? "key 池变更" : "key pool change",
      title: describe(change, zh),
      intro: zh
        ? `${row.requested_by} 申请修改网关的 key 池。批准后新的池配置会签名写入网关，约一分钟内生效。邮件和申请里都没有 key 本身。`
        : `${row.requested_by} asks to change the gateway's key pools. Approving signs the new pools into the gateway; they apply within about a minute. Neither this mail nor the request holds a key.`,
      rows: [...changeRows(change, zh), [zh ? "备注" : "Note", row.note], [zh ? "申请编号" : "Request", row.id]],
      button: { href: link, label: zh ? "查看并批准" : "Review and approve" },
      code: row.code,
      ...(zh ? { codeLabel: "核对码" } : {}),
      outro: zh ? "没在等这个申请？不用理它：你不批准就什么都不会改，申请 24 小时后自动失效。" : "Not expecting this? Ignore it: nothing changes until you approve, and the request lapses in 24 hours.",
      footer: zh ? "shipkey provisioner · 邮件里没有任何密钥" : "shipkey provisioner · this mail holds no key"
    };
    try {
      const res = await this.f(`${m.api}/accounts/${m.accountId}/email/sending/send`, {
        method: "POST",
        headers: { authorization: `Bearer ${m.token}`, "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          from: { address: m.from, name: m.fromName ?? "shipkey provisioner" }, to: m.to,
          subject: zh ? `key 池变更：${describe(change, true)}` : `Key pool change: ${describe(change, false)}`,
          text: mailText(parts), html: mailHtml(parts, m.locale, m.assets)
        }),
        redirect: "manual",
        signal: AbortSignal.timeout(15_000)
      });
      return res.ok ? "sent" : `failed_${res.status}`;
    } catch {
      return "failed";
    }
  }
}

// The gateway's envelope: {"doc": base64url(JSON {v, at, pools}), "sig": Ed25519 over "shipkey-pools:v1." + doc}.
export async function signPools(key: SigningKey, pools: unknown, at: number): Promise<string> {
  const enc = new TextEncoder();
  const doc = b64urlEncode(enc.encode(JSON.stringify({ v: 1, at, pools })));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key.privateKey, enc.encode(`${POOL_SIGNING_CONTEXT}${doc}`)));
  return JSON.stringify({ doc, sig: b64urlEncode(sig) });
}

export function describe(change: PoolChange, zh: boolean): string {
  if (change.op === "add") {
    const origin = zh ? (change.origin === "prod" ? "生产" : "测试") : change.origin;
    return zh ? `${change.pool}（${origin}，${change.provider}）加入 ${String(change.member.id)}` : `add ${String(change.member.id)} to ${change.pool} (${origin}, ${change.provider})`;
  }
  if (change.op === "set") return zh ? `修改 ${change.pool} 的 ${change.member}` : `change ${change.member} in ${change.pool}`;
  return zh ? `从 ${change.pool} 移除 ${change.member}` : `remove ${change.member} from ${change.pool}`;
}

function changeRows(change: PoolChange, zh: boolean): [string, string][] {
  const L = (en: string, cn: string) => (zh ? cn : en);
  const rows: [string, string][] = [[L("Pool", "池"), change.pool]];
  if (change.op === "add") {
    rows.push([L("Provider", "服务商"), change.provider], [L("Origin", "环境"), change.origin === "prod" ? L("production", "生产") : L("test", "测试")]);
    for (const [k, v] of Object.entries(change.member)) rows.push([k, String(v)]);
  } else if (change.op === "set") {
    rows.push([L("Member", "成员"), change.member]);
    for (const [k, v] of Object.entries(change.fields)) rows.push([k, v === null || v === "" || v === false ? L("(cleared)", "（清除）") : String(v)]);
  } else rows.push([L("Removes", "移除"), change.member]);
  return rows;
}
