// The node: the issuer and the gateway in one process, behind `tailscale serve`.
//
//   https://<node>/gateway/<provider>/…   the gateway (packages/gateway): a grant token in, the real key out
//   https://<node>/node/setup#<code>      add an approver with a one-time code from `shipkey-node invite`
//   POST https://<node>/node/approvers    {"code", "approver"}: what that page (or the app) sends
//   https://<node>/…                      everything else is the issuer (packages/issuer): grants, approvals, pairing, MCP
//
// What changes against the Workers:
//   - D1, KV, the rate limiter and Analytics Engine are the node's SQLite file and memory (sqlite.ts, kv.ts, …).
//   - The gateway reads revoked ids from the same store the issuer writes, in the same process, and is told the
//     moment it changes: a revocation takes effect on the next request, not within minutes.
//   - Provider keys are not copied into anyone's secrets: the node reads them from 1Password into memory (secrets.ts).
//   - Who is asking is what Tailscale says (tailscale.ts), shown where the Worker shows a client's IP address.
import gatewayWorker from "../../gateway/src/index";
import { resetRevocations } from "../../gateway/src/revocations";
import issuerWorker from "../../issuer/src/index";
import { importSigningKey, sha256b64 } from "../../issuer/src/crypto";
import { registerPage } from "../../issuer/src/register";
import { PAGE_CSP } from "../../issuer/src/brand";
import { parseApprovers } from "../../issuer/src/webauthn";
import { type ConfigFile, DEFAULT_PUSH_RELAY, type NodeKeys } from "./config";
import { sqliteKv } from "./kv";
import { memoryLimiter, type RateLimiter } from "./limiter";
import type { NodeDatabase } from "./sqlite";
import type { SecretCache } from "./secrets";
import { identityOf, type WhoIsLookup } from "./tailscale";
import { sqliteUsage } from "./usage";

export const GATEWAY_PREFIX = "/gateway";
export const REVOKED_KEY = "revoked";
const INVITE_TTL_MS = 30 * 60_000;
const MAX_BODY = 16 * 1024;

export interface NodeDeps {
  config: ConfigFile;
  keys: NodeKeys;
  db: NodeDatabase;
  secrets: SecretCache;
  host: string;
  whois: WhoIsLookup;
  now?: () => number;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

const ctx = { waitUntil(promise: Promise<unknown>) { promise.catch((err) => console.error(`node: background work failed: ${(err as Error)?.message}`)); } };

// A one-time code that lets whoever holds it add one approver, for 30 minutes. Only someone at the node can make one.
export async function createInvite(db: NodeDatabase, now = Date.now()): Promise<{ code: string; expiresAt: number }> {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const code = [...bytes].map((b) => alphabet[b % alphabet.length]).join("");
  const expiresAt = now + INVITE_TTL_MS;
  db.sqlite.query("INSERT INTO node_invites (hash, created_at, expires_at) VALUES (?, ?, ?)").run(await sha256b64(`shipkey-node-invite:v1\n${code}`), now, expiresAt);
  return { code, expiresAt };
}

export async function createNode(deps: NodeDeps) {
  const now = deps.now ?? Date.now;
  const signing = await importSigningKey(deps.keys.grantSigningKey);
  const origin = `https://${deps.host}`;
  // When the issuer writes its revoked ids, the gateway's lists are dropped, so its next request reads them again.
  const kv = sqliteKv(deps.db.sqlite, (key) => { if (key === REVOKED_KEY) resetRevocations(); });
  const issuerLimiter = memoryLimiter(30, 60_000, now);
  const gatewayLimiter = memoryLimiter(600, 60_000, now);
  const setupLimiter = memoryLimiter(10, 60_000, now);
  const usage = sqliteUsage(deps.db.sqlite, now);

  function issuerEnv() {
    const config = deps.config.get();
    return {
      ...deps.secrets.snapshot(),
      ...(config.issuer ?? {}),
      DB: deps.db,
      GRANT_MANIFEST: config.manifest,
      APPROVERS: config.approvers ?? [],
      RP_ID: deps.host,
      RP_NAME: config.name || "shipkey node",
      ISSUER_URL: origin,
      APPROVE_URL: `${origin}/`,
      GATEWAY_AUDIENCE: deps.host,
      GATEWAY_URL: `${origin}${GATEWAY_PREFIX}`,
      DEPLOYMENT_KIND: "node",
      GRANT_SIGNING_KEY: deps.keys.grantSigningKey,
      SEAL_ROOT_KEY: deps.keys.sealRootKey,
      REVOCATIONS: kv,
      REVOCATION_STORE_KEY: REVOKED_KEY,
      RATE_LIMITER: issuerLimiter,
      PUSH_RELAY_URL: config.pushRelay === null ? undefined : config.pushRelay || DEFAULT_PUSH_RELAY
    };
  }

  function gatewayEnv() {
    const config = deps.config.get();
    const extra = (config.gateway ?? {}) as Record<string, unknown>;
    const more = Array.isArray(extra.GRANT_PUBLIC_KEYS) ? extra.GRANT_PUBLIC_KEYS : [];
    return {
      ...deps.secrets.snapshot(),
      ...extra,
      // This node's own grants: only ids it makes, only for this node.
      GRANT_PUBLIC_KEYS: [{ key: signing.x, gidPrefix: "cg-", audience: deps.host }, ...more],
      GRANT_AUDIENCE: undefined,
      REVOCATION_URL: undefined,
      REVOCATIONS: kv,
      REVOCATION_STORE_KEYS: [REVOKED_KEY],
      PROVIDERS: config.providers,
      RATE_LIMITER: gatewayLimiter,
      USAGE: usage,
      RENEW_HINT: "shipkey-agent ensure"
    };
  }

  async function addApprover(request: Request, who: string): Promise<Response> {
    if (!(await setupLimiter.limit({ key: who })).success) return json(429, { error: "rate_limited" });
    const text = await request.text();
    if (text.length > MAX_BODY) return json(413, { error: "body_too_large" });
    let body: any;
    try { body = JSON.parse(text); } catch { return json(400, { error: "invalid_json" }); }
    const code = String(body?.code ?? "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    let approver;
    try {
      [approver] = parseApprovers([body?.approver]);
    } catch {
      return json(400, { error: "approver_invalid", message: "approver needs id, name and publicKey (SPKI, base64url)" });
    }
    const name = String(approver.name ?? "").replace(/[\u0000-\u001f\u007f"\\]/g, " ").trim().slice(0, 60) || "approver";
    const hash = await sha256b64(`shipkey-node-invite:v1\n${code}`);
    const at = now();
    const used = deps.db.sqlite.query("UPDATE node_invites SET used_at = ? WHERE hash = ? AND used_at IS NULL AND expires_at > ?").run(at, hash, at);
    if (!code || used.changes !== 1) return json(403, { error: "invite_invalid", message: "The setup code is wrong, used or expired; make a new one with `shipkey-node invite`" });
    deps.config.update((raw) => {
      const list = Array.isArray(raw.approvers) ? raw.approvers as { id: string }[] : [];
      raw.approvers = [...list.filter((item) => item?.id !== approver.id), { id: approver.id, name, publicKey: approver.publicKey }];
    });
    console.log(JSON.stringify({ event: "approver_added", name, by: who }));
    return json(200, { added: { id: approver.id, name } });
  }

  async function fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const identity = await identityOf(request, deps.whois);
    // What only the node may say about a request: its own reading of who asks. Whatever the client sent under these
    // names is dropped, and nothing Tailscale added travels on to a provider.
    const headers = new Headers();
    for (const [name, value] of request.headers) {
      const lower = name.toLowerCase();
      if (lower.startsWith("tailscale-") || lower.startsWith("cf-") || lower === "x-forwarded-for" || lower === "x-forwarded-proto" || lower === "x-forwarded-host") continue;
      headers.set(name, value);
    }
    headers.set("cf-connecting-ip", identity.label.slice(0, 80));
    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    const forward = (target: URL) => new Request(target, { method: request.method, headers, body: hasBody ? request.body : undefined, redirect: "manual", duplex: "half" } as RequestInit);

    if (url.pathname === "/node/setup" && request.method === "GET") {
      const config = deps.config.get();
      return new Response(registerPage(deps.host, config.name || "shipkey node", "/node/approvers"), {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": PAGE_CSP, "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" }
      });
    }
    if (url.pathname === "/node/approvers" && request.method === "POST") return addApprover(request, identity.label);
    if (url.pathname === GATEWAY_PREFIX || url.pathname.startsWith(`${GATEWAY_PREFIX}/`)) {
      const target = new URL(url);
      target.pathname = url.pathname.slice(GATEWAY_PREFIX.length) || "/";
      return gatewayWorker.fetch(forward(target), gatewayEnv() as any, ctx);
    }
    return issuerWorker.fetch(forward(url), issuerEnv() as any);
  }

  // The issuer's schedule: publish the revoked ids (the gateway relies on them being fresh), lapse what waited too
  // long, delete minted credentials of ended grants, the weekly digest.
  async function scheduled(): Promise<void> {
    await issuerWorker.scheduled(null, issuerEnv() as any);
  }

  return { fetch, scheduled, issuerEnv, gatewayEnv, publicKey: signing.x, origin };
}
