// The provisioner: gives a product (a Worker of its own) a gateway token, after its owner approved the exact plan with a
// passkey. It signs the token with its own key (not the issuer's), writes it straight into the product Worker's secrets
// and keeps only its id. Revoking lists the id at /revoked, which the gateway reads (directly, or through the issuer's
// REVOCATION_UPSTREAMS); replacing a product's token revokes the one it replaces.
//
// Who may ask: an environment the issuer approved (its gateway token, verified with the issuer's public keys), so a
// request can be mailed to the owner. Asking does nothing by itself: only a passkey approval of the plan, shown in full
// on the approval page and bound into the passkey challenge, signs and writes anything.

import { type MailParts, mailHtml, mailText } from "../../issuer/src/brand";
import { randomB64, randomHex, sameString, sha256b64, signGatewayToken, type SigningKey } from "../../issuer/src/crypto";
import type { D1Database } from "../../issuer/src/db";
import { type Approver, type AssertionCredential, AssertionError, clientDataOf, verifyAssertion } from "../../issuer/src/webauthn";
import { verifyGrantToken } from "../../gateway/src/token";

export class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export interface Mailer {
  api: string;
  accountId: string;
  token: string;
  from: string;
  fromName?: string;
  to: string[];
  locale?: "en" | "zh";
}

export interface ProvisionerConfig {
  db: D1Database;
  signingKey: SigningKey | null;
  requesterKeys: string[];          // public keys whose gateway tokens may ask (the issuer's)
  requesterAudience?: string;
  audience?: string;                // "aud" of the product tokens (the gateway's GRANT_AUDIENCE)
  providers: string[];              // providers a product may be given
  protectedWorkers: string[];       // Workers never written to (the issuer, the gateway, this one)
  maxDays: number;
  cloudflare: { api: string; accountId: string; token: string } | null;
  rpId: string;
  origin: string;
  approveUrl: string;
  approvers: Approver[];
  mailer: Mailer | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export type Action = "approve" | "reject" | "revoke" | "list";
const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SECRET = /^(?:[A-Z][A-Z0-9_]{0,40}_)?GATEWAY_TOKEN$/;
const REQUEST_ID = /^pr-[a-f0-9]{20}$/;
const TOKEN_ID = /^pg-[a-f0-9]{20}$/;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const PENDING_MS = 24 * 3600_000;
const CHALLENGE_MS = 5 * 60_000;
const LOCK_MS = 2 * 60_000;

export function requestCode(): string {
  let chars = "";
  while (chars.length < 8) {
    for (const byte of crypto.getRandomValues(new Uint8Array(16))) {
      if (byte < 224 && chars.length < 8) chars += CODE_ALPHABET[byte % CODE_ALPHABET.length];
    }
  }
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}

const normalizeCode = (value: unknown) => {
  const raw = String(value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return raw.length === 8 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : "";
};

export interface Plan {
  product: string;
  worker: string;
  secretName: string;
  providers: string[];
  days: number;
  audience: string | null;
}

export const planHash = (plan: Plan) =>
  sha256b64(JSON.stringify([plan.product, plan.worker, plan.secretName, [...plan.providers].sort(), plan.days, plan.audience]));

// What the passkey signs: the action, its target and (for an approval) the exact plan.
export const actionChallenge = (action: Action, target: string, hash: string, nonce: string) =>
  sha256b64(`shipkey-provisioner:v1\n${action}\n${target}\n${hash}\n${nonce}`);

const iso = (ms: number | null | undefined) => (typeof ms === "number" ? new Date(ms).toISOString() : null);

interface RequestRow {
  id: string; code: string; product: string; worker: string; secret_name: string; providers: string; days: number;
  audience: string | null; plan_hash: string; note: string; requested_by: string; status: string; created_at: number; expires_at: number;
  decided_at: number | null; decided_by: string | null; token_gid: string | null; error: string | null;
}

export class Provisioner {
  private readonly now: () => number;
  private readonly f: typeof fetch;
  constructor(private readonly config: ProvisionerConfig) {
    this.now = config.now ?? Date.now;
    // Never the global fetch as a method of this object: Workers throw "Illegal invocation" when it is called that way.
    this.f = config.fetchImpl ?? (((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init)) as typeof fetch);
  }

  private get db() { return this.config.db; }

  private plan(row: RequestRow): Plan {
    // The plan as asked and approved: never today's configuration.
    return { product: row.product, worker: row.worker, secretName: row.secret_name, providers: JSON.parse(row.providers), days: row.days, audience: row.audience ?? null };
  }

  private view(row: RequestRow) {
    const plan = this.plan(row);
    return {
      id: row.id, status: row.status, product: plan.product, worker: plan.worker, secretName: plan.secretName,
      providers: plan.providers, days: plan.days, audience: plan.audience, note: row.note, requestedBy: row.requested_by,
      createdAt: iso(row.created_at), expiresAt: iso(row.expires_at), decidedAt: iso(row.decided_at), decidedBy: row.decided_by,
      token: row.token_gid, error: row.error
    };
  }

  private async audit(action: string, target: string, product: string | null, actor: string | null, detail = "") {
    await this.db.prepare("INSERT INTO audit (at, action, target, product, actor, detail) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(this.now(), action, target, product, actor, detail.slice(0, 500)).run();
  }

  // An environment the issuer approved asks for a product token.
  async create(request: Request, body: { product?: unknown; worker?: unknown; secretName?: unknown; providers?: unknown; days?: unknown; note?: unknown }) {
    // Also x-shipkey-token: a platform proxy that adds a network secret for this host (Claude's) does not pass
    // Authorization on.
    const auth = (request.headers.get("x-shipkey-token") || request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
    const asker = auth ? await verifyGrantToken(auth, this.config.requesterKeys, this.now(), this.config.requesterAudience || undefined) : null;
    if (!asker) throw new HttpError(401, "grant_token_required", "Send a gateway token from an approved environment (Authorization: Bearer, or x-shipkey-token)");
    const product = String(body?.product ?? "");
    const worker = String(body?.worker ?? product);
    const secretName = String(body?.secretName ?? "GATEWAY_TOKEN");
    if (!NAME.test(product)) throw new HttpError(400, "bad_product", "product: lowercase letters, digits and dashes");
    if (!NAME.test(worker)) throw new HttpError(400, "bad_worker", "worker: a Worker name");
    if (this.config.protectedWorkers.includes(worker)) throw new HttpError(403, "worker_protected", "That Worker is not provisioned here");
    if (!SECRET.test(secretName)) throw new HttpError(400, "bad_secret_name", "secretName: GATEWAY_TOKEN or <PREFIX>_GATEWAY_TOKEN");
    const providers = Array.isArray(body?.providers) ? [...new Set(body.providers.map(String))].sort() : [];
    if (!providers.length) throw new HttpError(400, "no_providers", "providers: the gateway routes the product needs");
    const unknown = providers.filter((p) => !this.config.providers.includes(p));
    if (unknown.length) throw new HttpError(400, "provider_not_offered", `Not offered: ${unknown.join(", ")}`);
    const days = Number(body?.days ?? this.config.maxDays);
    if (!Number.isInteger(days) || days < 1 || days > this.config.maxDays) throw new HttpError(400, "bad_days", `days: 1-${this.config.maxDays}`);
    const note = String(body?.note ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 200);
    const now = this.now();
    const plan: Plan = { product, worker, secretName, providers, days, audience: this.config.audience ?? null };
    const row: RequestRow = {
      id: `pr-${randomHex(10)}`, code: requestCode(), product, worker, secret_name: secretName, providers: JSON.stringify(providers), days,
      audience: plan.audience, plan_hash: await planHash(plan), note, requested_by: asker.env, status: "pending", created_at: now, expires_at: now + PENDING_MS,
      decided_at: null, decided_by: null, token_gid: null, error: null
    };
    await this.db.prepare(
      `INSERT INTO requests (id, code, product, worker, secret_name, providers, days, audience, plan_hash, note, requested_by, status, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
    ).bind(row.id, row.code, product, worker, secretName, row.providers, days, plan.audience, row.plan_hash, note, asker.env, now, row.expires_at).run();
    await this.audit("request", row.id, product, `env:${asker.env}`, `${worker} ${secretName} ${providers.join(",")} ${days}d`);
    const notified = await this.notify(row);
    console.log(JSON.stringify({ event: "provision_requested", request: row.id, product, worker, by: asker.env, notified }));
    return { request: this.view(row), code: row.code, approveUrl: approvalLink(this.config.approveUrl, row.code), notified };
  }

  // Status only, for the asker to poll.
  async status(id: string) {
    if (!REQUEST_ID.test(id)) throw new HttpError(404, "not_found", "No such request");
    const row = await this.db.prepare("SELECT * FROM requests WHERE id = ?").bind(id).first<RequestRow>();
    if (!row) throw new HttpError(404, "not_found", "No such request");
    return { id: row.id, status: row.status, token: row.token_gid, error: row.error };
  }

  private async byCode(code: unknown): Promise<RequestRow> {
    const normalized = normalizeCode(code);
    const row = normalized ? await this.db.prepare("SELECT * FROM requests WHERE code = ?").bind(normalized).first<RequestRow>() : null;
    if (!row) throw new HttpError(404, "not_found", "No request has that code");
    return row;
  }

  async find(body: { code?: unknown }) {
    return { request: this.view(await this.byCode(body?.code)) };
  }

  // Step 1: passkey options with a one-time challenge bound to the action, its target and the plan.
  async options(body: { action?: unknown; code?: unknown; token?: unknown }) {
    const action = String(body?.action ?? "") as Action;
    let target: string;
    let hash: string;
    if (action === "approve" || action === "reject") {
      const row = await this.byCode(body?.code);
      if (row.status !== "pending" || row.expires_at <= this.now()) throw new HttpError(409, "not_pending", "This request is no longer waiting");
      if (action === "approve") await this.checkPlan(row);
      target = row.id;
      hash = row.plan_hash;
    } else if (action === "revoke") {
      target = String(body?.token ?? "");
      const token = TOKEN_ID.test(target) ? await this.db.prepare("SELECT gid, product, worker FROM tokens WHERE gid = ?").bind(target).first<{ gid: string; product: string; worker: string }>() : null;
      if (!token) throw new HttpError(404, "not_found", "No such token");
      hash = await sha256b64(`${token.gid}\n${token.product}\n${token.worker}`);
    } else if (action === "list") {
      target = "*";
      hash = "-";
    } else throw new HttpError(400, "bad_action", "action: approve, reject, revoke or list");
    const nonce = randomB64(16);
    const challenge = await actionChallenge(action, target, hash, nonce);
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

  // Step 2: the signed assertion. The challenge is used up whether or not the signature verifies.
  async act(body: { action?: unknown; code?: unknown; token?: unknown; credential?: AssertionCredential }) {
    const action = String(body?.action ?? "") as Action;
    const credential = body?.credential as AssertionCredential;
    if (action === "approve" || action === "reject") {
      const row = await this.byCode(body?.code);
      const approver = await this.passkey(credential, action, row.id, row.plan_hash);
      if (action === "reject") {
        const { meta } = await this.db.prepare("UPDATE requests SET status = 'rejected', decided_at = ?, decided_by = ? WHERE id = ? AND status = 'pending'")
          .bind(this.now(), approver, row.id).run();
        if (meta.changes !== 1) throw new HttpError(409, "not_pending", "This request is no longer waiting");
        await this.audit("reject", row.id, row.product, approver);
        return { request: this.view({ ...row, status: "rejected" }) };
      }
      return { request: await this.execute(row, approver) };
    }
    if (action === "revoke") {
      const gid = String(body?.token ?? "");
      const token = TOKEN_ID.test(gid) ? await this.db.prepare("SELECT gid, product, worker FROM tokens WHERE gid = ?").bind(gid).first<{ gid: string; product: string; worker: string }>() : null;
      if (!token) throw new HttpError(404, "not_found", "No such token");
      const approver = await this.passkey(credential, "revoke", gid, await sha256b64(`${token.gid}\n${token.product}\n${token.worker}`));
      await this.db.prepare("UPDATE tokens SET revoked_at = ?, revoked_by = ? WHERE gid = ? AND revoked_at IS NULL").bind(this.now(), approver, gid).run();
      await this.audit("revoke", gid, token.product, approver);
      console.log(JSON.stringify({ event: "provision_revoked", token: gid, product: token.product, by: approver }));
      return { revoked: gid };
    }
    if (action === "list") {
      await this.passkey(credential, "list", "*", "-");
      const { results: tokens } = await this.db.prepare(
        "SELECT gid, product, worker, secret_name, providers, created_at, expires_at, written_at, revoked_at, revoked_by FROM tokens ORDER BY created_at DESC LIMIT 200"
      ).all<any>();
      const { results: requests } = await this.db.prepare("SELECT * FROM requests ORDER BY created_at DESC LIMIT 50").all<RequestRow>();
      return {
        tokens: tokens.map((t) => ({
          gid: t.gid, product: t.product, worker: t.worker, secretName: t.secret_name, providers: JSON.parse(t.providers),
          createdAt: iso(t.created_at), expiresAt: iso(t.expires_at), writtenAt: iso(t.written_at), revokedAt: iso(t.revoked_at), revokedBy: t.revoked_by
        })),
        requests: requests.map((r) => this.view(r))
      };
    }
    throw new HttpError(400, "bad_action", "action: approve, reject, revoke or list");
  }

  private async passkey(credential: AssertionCredential, action: Action, target: string, hash: string): Promise<string> {
    let signed: string;
    try { signed = String(clientDataOf(credential).challenge ?? ""); } catch (err) { throw new HttpError(400, "passkey_invalid", (err as Error).message); }
    const pending = await this.db.prepare(
      "DELETE FROM challenges WHERE challenge = ? AND action = ? AND target = ? AND expires_at > ? RETURNING nonce"
    ).bind(signed, action, target, this.now()).first<{ nonce: string }>();
    if (!pending) throw new HttpError(400, "challenge_invalid", "Ask for a new passkey challenge");
    // The challenge must be the one for this action, target and plan, not merely one that was handed out.
    if (!sameString(signed, await actionChallenge(action, target, hash, pending.nonce))) throw new HttpError(400, "challenge_invalid", "The request changed; ask again");
    try {
      const approver = await verifyAssertion({ credential, challenge: signed, rpId: this.config.rpId, origin: this.config.origin, approvers: this.config.approvers });
      return `passkey:${approver.name ?? approver.id.slice(0, 8)}`;
    } catch (err) {
      if (err instanceof AssertionError) throw new HttpError(401, "passkey_invalid", err.message);
      throw err;
    }
  }

  // What may have changed since the request was made: the Worker may have become protected, a provider may no longer
  // be offered, and the stored plan must still be the one its hash (and so the passkey) covers.
  private async checkPlan(row: RequestRow) {
    const plan = this.plan(row);
    if (this.config.protectedWorkers.includes(plan.worker)) throw new HttpError(403, "worker_protected", "That Worker is not provisioned here");
    const gone = plan.providers.filter((p) => !this.config.providers.includes(p));
    if (gone.length) throw new HttpError(409, "provider_not_offered", `No longer offered: ${gone.join(", ")}`);
    if (plan.days > this.config.maxDays) throw new HttpError(409, "bad_days", `days: 1-${this.config.maxDays}`);
    if (!sameString(await planHash(plan), row.plan_hash)) throw new HttpError(409, "plan_changed", "The stored plan does not match its approval");
  }

  // Signs the token, records its id, writes it into the Worker, then revokes the token it replaces. One at a time per
  // Worker and secret.
  private async execute(row: RequestRow, approver: string) {
    await this.checkPlan(row);
    const target = `${row.worker}/${row.secret_name}`;
    const now0 = this.now();
    await this.db.prepare("DELETE FROM locks WHERE target = ? AND expires_at <= ?").bind(target, now0).run();
    const locked = await this.db.prepare("INSERT OR IGNORE INTO locks (target, request_id, expires_at) VALUES (?, ?, ?)").bind(target, row.id, now0 + LOCK_MS).run();
    if (!locked.meta.changes) throw new HttpError(409, "busy", "Another approval for this Worker and secret is running; try again in a minute");
    try {
      return await this.executeLocked(row, approver);
    } finally {
      await this.db.prepare("DELETE FROM locks WHERE target = ? AND request_id = ?").bind(target, row.id).run();
    }
  }

  private async executeLocked(row: RequestRow, approver: string) {
    const key = this.config.signingKey;
    const cf = this.config.cloudflare;
    if (!key) throw new HttpError(503, "signing_not_configured", "The provisioner has no signing key");
    if (!cf) throw new HttpError(503, "cloudflare_not_configured", "The provisioner cannot write Worker secrets");
    const now = this.now();
    const claim = await this.db.prepare("UPDATE requests SET status = 'approved', decided_at = ?, decided_by = ? WHERE id = ? AND status = 'pending' AND expires_at > ?")
      .bind(now, approver, row.id, now).run();
    if (claim.meta.changes !== 1) throw new HttpError(409, "not_pending", "This request is no longer waiting");
    const plan = this.plan(row);
    const gid = `pg-${randomHex(10)}`;
    const expiresAt = now + plan.days * 86_400_000;
    // Recorded before it exists anywhere, so a token whose write fails half way can still be revoked.
    await this.db.prepare(
      "INSERT INTO tokens (gid, request_id, product, worker, secret_name, providers, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    ).bind(gid, row.id, plan.product, plan.worker, plan.secretName, JSON.stringify(plan.providers), now, expiresAt).run();
    const token = await signGatewayToken(key, {
      v: 1, gid, env: `product:${plan.product}`, exp: Math.floor(expiresAt / 1000), p: plan.providers, ...(plan.audience ? { aud: plan.audience } : {})
    });
    try {
      await putWorkerSecret(this.f, cf, plan.worker, plan.secretName, token);
    } catch (err) {
      const message = (err as Error).message.slice(0, 300);
      await this.db.batch([
        this.db.prepare("UPDATE tokens SET revoked_at = ?, revoked_by = 'write failed' WHERE gid = ?").bind(this.now(), gid),
        this.db.prepare("UPDATE requests SET status = 'failed', error = ?, token_gid = ? WHERE id = ?").bind(message, gid, row.id)
      ]);
      await this.audit("write_failed", row.id, plan.product, approver, message);
      console.error(`provision ${row.id}: ${message}`);
      return this.view({ ...row, status: "failed", error: message, token_gid: gid, decided_at: now, decided_by: approver });
    }
    const replaced = await this.db.prepare(
      "UPDATE tokens SET revoked_at = ?, revoked_by = ? WHERE worker = ? AND secret_name = ? AND gid != ? AND revoked_at IS NULL RETURNING gid"
    ).bind(this.now(), `replaced by ${gid}`, plan.worker, plan.secretName, gid).all<{ gid: string }>();
    await this.db.batch([
      this.db.prepare("UPDATE tokens SET written_at = ? WHERE gid = ?").bind(this.now(), gid),
      this.db.prepare("UPDATE requests SET token_gid = ? WHERE id = ?").bind(gid, row.id)
    ]);
    await this.audit("approve", row.id, plan.product, approver, `${gid} -> ${plan.worker}/${plan.secretName}; replaced ${replaced.results.map((r) => r.gid).join(",") || "none"}`);
    console.log(JSON.stringify({ event: "provisioned", request: row.id, token: gid, product: plan.product, worker: plan.worker, by: approver, replaced: replaced.results.map((r) => r.gid) }));
    return this.view({ ...row, status: "approved", token_gid: gid, decided_at: now, decided_by: approver });
  }

  // Revoked tokens that have not expired: the gateway refuses them.
  async revokedIds(): Promise<string[]> {
    const { results } = await this.db.prepare("SELECT gid FROM tokens WHERE revoked_at IS NOT NULL AND expires_at > ?").bind(this.now()).all<{ gid: string }>();
    return results.map((r) => r.gid);
  }

  async sweep() {
    const now = this.now();
    await this.db.batch([
      this.db.prepare("DELETE FROM challenges WHERE expires_at <= ?").bind(now),
      this.db.prepare("UPDATE requests SET status = 'lapsed' WHERE status = 'pending' AND expires_at <= ?").bind(now)
    ]);
  }

  private async notify(row: RequestRow): Promise<string> {
    const m = this.config.mailer;
    if (!m || !m.to.length) return "off";
    const plan = this.plan(row);
    const zh = m.locale === "zh";
    const link = approvalLink(this.config.approveUrl, row.code);
    const parts: MailParts = zh ? {
      preheader: `${row.requested_by} 申请给 ${row.product} 一个网关 token。点一下用 passkey 批准。`,
      eyebrow: "产品 token 申请",
      title: `给 ${row.product} 一个网关 token`,
      intro: `${row.requested_by} 申请给产品 ${row.product} 一个模型网关 token。批准后它会直接写进下面这个 Worker，没有人会看到。`,
      rows: [
        ["产品", plan.product], ["写入", `${plan.worker} → ${plan.secretName}`], ["服务商", plan.providers.join(", ")],
        ["有效期", `${plan.days} 天`], ["备注", row.note], ["申请编号", row.id]
      ],
      button: { href: link, label: "查看并批准" },
      code: row.code,
      codeLabel: "核对码",
      outro: "没在等这个申请？不用理它：你不批准就什么都不会签发或写入，申请 24 小时后自动失效。",
      footer: "shipkey provisioner · 邮件里没有任何密钥"
    } : {
      preheader: `${row.requested_by} asks for a gateway token for ${row.product}. One passkey touch to approve.`,
      eyebrow: "product token request",
      title: `A gateway token for ${row.product}`,
      intro: `${row.requested_by} asks to give the product ${row.product} a token for the model gateway. Approving writes it straight into the Worker below; nobody sees it.`,
      rows: [
        ["Product", plan.product], ["Writes into", `${plan.worker} → ${plan.secretName}`], ["Providers", plan.providers.join(", ")],
        ["Valid for", `${plan.days} days`], ["Note", row.note], ["Request", row.id]
      ],
      button: { href: link, label: "Review and approve" },
      code: row.code,
      outro: "Not expecting this? Ignore it: nothing is signed or written until you approve, and the request lapses in 24 hours.",
      footer: "shipkey provisioner · this mail holds no key"
    };
    try {
      const res = await this.f(`${m.api}/accounts/${m.accountId}/email/sending/send`, {
        method: "POST",
        headers: { authorization: `Bearer ${m.token}`, "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          from: { address: m.from, name: m.fromName ?? "shipkey provisioner" }, to: m.to, subject: zh ? `产品 token 申请：${row.product}` : `Product token request: ${row.product}`,
          text: mailText(parts), html: mailHtml(parts, m.locale)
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

export function approvalLink(approveUrl: string, code: string): string {
  try {
    const url = new URL(approveUrl);
    url.hash = code;
    return url.toString();
  } catch {
    return `${approveUrl.split("#")[0]}#${code}`;
  }
}

// Writes a secret into an existing Worker (it creates nothing else). Redirects are never followed.
export async function putWorkerSecret(f: typeof fetch, cf: { api: string; accountId: string; token: string }, worker: string, name: string, value: string): Promise<void> {
  const res = await f(`${cf.api}/accounts/${cf.accountId}/workers/scripts/${encodeURIComponent(worker)}/secrets`, {
    method: "PUT",
    headers: { authorization: `Bearer ${cf.token}`, "content-type": "application/json" },
    body: JSON.stringify({ name, text: value, type: "secret_text" }),
    redirect: "manual",
    signal: AbortSignal.timeout(20_000)
  });
  if (res.status >= 300 && res.status < 400) throw new Error(`Cloudflare answered a redirect (HTTP ${res.status})`);
  let data: any = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  if (!res.ok || data?.success === false) {
    const message = (data?.errors ?? []).map((e: any) => e?.message).filter(Boolean).join("; ");
    throw new Error(`writing the secret into ${worker} failed: HTTP ${res.status}${message ? ` ${message}` : ""}`);
  }
}
