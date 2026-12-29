// Waking the session that waits: when a request is decided, one comment on a pull request that waiting sessions are
// subscribed to.
//
// A cloud agent's container is stopped a few minutes after its turn ends, so nothing it left running can notice an
// approval. What does reach a stopped session is its platform's GitHub subscription: a comment on a pull request it
// subscribed to starts it again within seconds. So the deployment keeps one pull request open in a private repository
// (WAKE_PR, "owner/repo#number") as a mailbox, and comments there with the id of what was decided.
//
// The comment is a hint to look, never an approval: it carries an id, no outcome and no secret, and the session asks
// the issuer what became of its request. Whoever could forge one gets a session to ask the issuer once more.
//
//   GET  {base}/wake                  the setup page
//   POST {base}/wake/status           {"configured", "app", "installed"}
//   POST {base}/wake/setup/options    an owner's passkey challenge
//   POST {base}/wake/setup            {"credential"} -> the GitHub App manifest to send, and where
//   GET  {base}/wake/created          GitHub comes back here with a one-time code for the app's key
//
// The app is registered from a manifest, so its private key goes from GitHub straight to this Worker and is stored
// sealed (sealed.ts); nobody handles it. It may write issues, which covers comments on a pull request and neither
// reviews nor code, and each token it asks for is narrowed to the mailbox repository.

import { b64urlEncode, concat, randomB64, randomHex, sha256b64, utf8 } from "./crypto";
import type { D1Database } from "./db";
import { HttpError } from "./grants";
import { configPublicKey, openValue, sealValue } from "./sealed";
import { type Approver, AssertionError, type AssertionCredential, clientDataOf, verifyAssertion } from "./webauthn";

const KEY_NAME = "WAKE_GITHUB_KEY";
const CHALLENGE_TTL_MS = 5 * 60_000;
const STATE_TTL_MS = 60 * 60_000;          // GitHub's own limit for the manifest flow
const TIMEOUT_MS = 10_000;

export interface WakeTarget { owner: string; repo: string; number: number }

export interface WakeConfig {
  db: D1Database;
  target: WakeTarget | null;
  root: string | null;                     // SEAL_ROOT_KEY
  approvers: Approver[];                   // owners only: the app speaks for the whole deployment
  rpId: string;
  origin: string;
  url: string;                             // {origin}{base}
  api?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

interface AppRow { app_id: number; slug: string; key_sealed: string }

export function parseWakeTarget(value: unknown): WakeTarget | null {
  const m = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})#([1-9][0-9]{0,8})$/.exec(String(value ?? "").trim());
  return m && m[2] !== "." && m[2] !== ".." ? { owner: m[1], repo: m[2], number: Number(m[3]) } : null;
}

const setupChallenge = (target: WakeTarget, nonce: string) =>
  sha256b64(`shipkey-issuer:wake-setup:v1\n${target.owner}/${target.repo}#${target.number}\n${nonce}`);

// GitHub hands out PKCS#1 ("BEGIN RSA PRIVATE KEY"); WebCrypto reads PKCS#8, which is the same key in an envelope.
export function rsaPkcs8(pem: string): Uint8Array {
  const der = Uint8Array.from(atob(pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "")), (c) => c.charCodeAt(0));
  if (!/BEGIN RSA PRIVATE KEY/.test(pem)) return der;
  const tlv = (tag: number, body: Uint8Array) => {
    const n = body.length;
    const length = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff];
    return concat(new Uint8Array([tag, ...length]), body);
  };
  const algorithm = new Uint8Array([0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00]);
  return tlv(0x30, concat(new Uint8Array([0x02, 0x01, 0x00]), algorithm, tlv(0x04, der)));
}

export function wakeComment(ids: string[]): string {
  return `Shipkey: decided: ${ids.map((id) => `\`${id}\``).join(", ")}\n\n` +
    "The session that waits for it: ask the issuer what was decided, then go on. Anyone else: nothing to do. This comment is not an approval.";
}

export class Wake {
  private readonly db: D1Database;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly api: string;
  constructor(private readonly config: WakeConfig) {
    this.db = config.db;
    this.now = config.now ?? Date.now;
    this.fetchImpl = config.fetchImpl ?? (((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init)) as typeof fetch);
    this.api = (config.api ?? "https://api.github.com").replace(/\/$/, "");
  }

  private ready(): { target: WakeTarget; root: string } {
    const { target, root } = this.config;
    if (!target) throw new HttpError(503, "wake_not_configured", "WAKE_PR names no pull request");
    if (!root) throw new HttpError(503, "seal_root_missing", "SEAL_ROOT_KEY is not set");
    return { target, root };
  }

  private app(): Promise<AppRow | null> {
    return this.db.prepare("SELECT app_id, slug, key_sealed FROM wake_app WHERE id = 1").first<AppRow>();
  }

  private async github(method: string, path: string, auth: string | null, body?: unknown): Promise<any> {
    const res = await this.fetchImpl(`${this.api}${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json", "user-agent": "shipkey-issuer", "x-github-api-version": "2022-11-28",
        ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" })
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    // The path names no secret except the manifest code, which is left out.
    if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${method} ${path.replace(/^\/app-manifests\/.*/, "/app-manifests")}`);
    return res.json();
  }

  private async appJwt(app: AppRow, root: string): Promise<string> {
    const pem = await openValue(root, KEY_NAME, app.key_sealed);
    const key = await crypto.subtle.importKey("pkcs8", rsaPkcs8(pem), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
    const seconds = Math.floor(this.now() / 1000);
    const part = (value: unknown) => b64urlEncode(utf8(JSON.stringify(value)));
    // A minute back, for clocks that differ; GitHub takes ten minutes at most.
    const head = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iat: seconds - 60, exp: seconds + 300, iss: String(app.app_id) })}`;
    return `${head}.${b64urlEncode(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, utf8(head)))}`;
  }

  async status(): Promise<{ configured: boolean; app: string | null; installed: boolean }> {
    const { target, root } = this.config;
    const app = target && root ? await this.app() : null;
    let installed = false;
    if (app) {
      try {
        installed = Boolean((await this.github("GET", `/repos/${target!.owner}/${target!.repo}/installation`, await this.appJwt(app, root!))).id);
      } catch { /* not installed there (yet) */ }
    }
    return { configured: Boolean(target && root), app: app?.slug ?? null, installed };
  }

  async setupOptions() {
    const { target } = this.ready();
    if (!this.config.approvers.length) throw new HttpError(503, "no_approvers", "No approvers are configured");
    const now = this.now();
    const nonce = randomB64(32);
    const challenge = await setupChallenge(target, nonce);
    await this.db.batch([
      this.db.prepare("DELETE FROM challenges WHERE expires_at <= ?").bind(now),
      this.db.prepare("INSERT INTO challenges (challenge, nonce, action, grant_id, expires_at) VALUES (?, ?, 'wake-setup', '*', ?)").bind(challenge, nonce, now + CHALLENGE_TTL_MS)
    ]);
    return {
      publicKey: {
        challenge, rpId: this.config.rpId, timeout: 120_000, userVerification: "required",
        allowCredentials: this.config.approvers.map((item) => ({ type: "public-key", id: item.id, transports: ["internal", "hybrid"] }))
      }
    };
  }

  // An owner's passkey starts the setup: only its answer holds the state GitHub's redirect has to bring back.
  async setup(body: { credential?: AssertionCredential }) {
    const { target } = this.ready();
    const credential = body?.credential as AssertionCredential;
    let signed: string;
    try {
      signed = String(clientDataOf(credential).challenge ?? "");
    } catch (err) {
      throw new HttpError(400, "passkey_invalid", (err as Error).message);
    }
    const now = this.now();
    const pending = await this.db.prepare("DELETE FROM challenges WHERE challenge = ? AND action = 'wake-setup' AND expires_at > ? RETURNING nonce")
      .bind(signed, now).first<{ nonce: string }>();
    if (!pending) throw new HttpError(400, "challenge_invalid", "Ask for a new passkey challenge");
    let approver: Approver;
    try {
      approver = await verifyAssertion({ credential, challenge: await setupChallenge(target, pending.nonce), rpId: this.config.rpId, origin: this.config.origin, approvers: this.config.approvers });
    } catch (err) {
      if (err instanceof AssertionError) throw new HttpError(401, "passkey_invalid", err.message);
      throw err;
    }
    const by = `passkey:${approver.name || approver.id.slice(0, 12)}`;
    const state = randomB64(32);
    await this.db.prepare("INSERT INTO challenges (challenge, nonce, action, grant_id, expires_at) VALUES (?, ?, 'wake-state', '*', ?)")
      .bind(await sha256b64(state), by, now + STATE_TTL_MS).run();
    // A person's repository gets its app under their own settings, an organization's under the organization's.
    const type = await this.github("GET", `/users/${target.owner}`, null).then((owner) => owner?.type, () => null);
    return {
      action: `https://github.com/${type === "User" ? "" : `organizations/${target.owner}/`}settings/apps/new?state=${state}`,
      repository: `${target.owner}/${target.repo}`,
      manifest: {
        // App names are unique across GitHub.
        name: `Shipkey wake ${randomHex(3)}`,
        url: this.config.url,
        description: `Comments on ${target.owner}/${target.repo}#${target.number} when a Shipkey request is decided, to wake the session that waits.`,
        redirect_url: `${this.config.url}/wake/created`,
        setup_url: `${this.config.url}/wake`,
        hook_attributes: { url: `${this.config.url}/wake`, active: false },
        public: false,
        default_permissions: { issues: "write" }
      }
    };
  }

  // GitHub's redirect after "Create GitHub App": trades the code for the app's key, and answers where to install it.
  async created(code: string, state: string): Promise<string> {
    const { root } = this.ready();
    if (!/^[A-Za-z0-9_-]{8,200}$/.test(code)) throw new HttpError(400, "code_invalid", "GitHub sent no usable code");
    const started = await this.db.prepare("DELETE FROM challenges WHERE challenge = ? AND action = 'wake-state' AND expires_at > ? RETURNING nonce")
      .bind(await sha256b64(state), this.now()).first<{ nonce: string }>();
    if (!started) throw new HttpError(400, "state_invalid", "This setup was not started here, or it took more than an hour; start again");
    let app: { id?: unknown; slug?: unknown; pem?: unknown };
    try {
      app = await this.github("POST", `/app-manifests/${code}/conversions`, null);
    } catch (err) {
      console.error(`issuer: wake setup: ${(err as Error).message}`);
      throw new HttpError(502, "github_refused", "GitHub did not hand out the app's key; start again");
    }
    if (!Number.isSafeInteger(app.id) || typeof app.slug !== "string" || !/^[a-z0-9-]{1,100}$/.test(app.slug) || typeof app.pem !== "string") throw new HttpError(502, "github_answer_invalid", "GitHub's answer names no app");
    const sealed = await sealValue(await configPublicKey(root), KEY_NAME, app.pem);
    await this.db.prepare("INSERT OR REPLACE INTO wake_app (id, app_id, slug, key_sealed, created_by, created_at) VALUES (1, ?, ?, ?, ?, ?)")
      .bind(app.id, app.slug, sealed, started.nonce, this.now()).run();
    console.log(JSON.stringify({ event: "wake_app_created", app: app.id, slug: app.slug, by: started.nonce }));
    return `https://github.com/apps/${app.slug}/installations/new`;
  }

  // "sent", "off" (not set up) or "failed". Never throws: a session that is not woken still finds out when it looks.
  async wake(id: string): Promise<"sent" | "off" | "failed"> {
    const { target, root } = this.config;
    if (!target || !root) return "off";
    try {
      const app = await this.app();
      if (!app) return "off";
      // Requests approved along with this one (grants.ts approve) have sessions of their own.
      const { results } = await this.db.prepare("SELECT id FROM grants WHERE renewed_from = ? ORDER BY id LIMIT 20").bind(`with:${id}`).all<{ id: string }>();
      const repo = `/repos/${target.owner}/${target.repo}`;
      const jwt = await this.appJwt(app, root);
      const installation = await this.github("GET", `${repo}/installation`, jwt);
      const { token } = await this.github("POST", `/app/installations/${Number(installation.id)}/access_tokens`, jwt, { repositories: [target.repo], permissions: { issues: "write" } });
      await this.github("POST", `${repo}/issues/${target.number}/comments`, token, { body: wakeComment([id, ...results.map((row) => row.id)]) });
      console.log(JSON.stringify({ event: "wake_sent", request: id }));
      return "sent";
    } catch (err) {
      console.error(`issuer: wake ${id}: ${(err as Error).message}`);
      return "failed";
    }
  }
}
