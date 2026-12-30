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
import { publishRevoked, type RevokedPublisher } from "../../issuer/src/revoked-store";
import { type Approver, type AssertionCredential, AssertionError, clientDataOf, verifyAssertion } from "../../issuer/src/webauthn";
import { verifyGrantToken } from "../../gateway/src/token";
import {
  type AppleSpec, AppleSpecError, appleCanonical, AppStoreConnect, ASC_NEW_APP_URL, type AscKey, clerkNative, type Hayabuild, parseAppleSpec, runAppleSetup, type Steps
} from "./appstore";
import { backendCanonical, type BackendSpec, BackendSpecError, parseBackendSpec } from "./backend";
import {
  checkDomain, domainCanonical, type DomainOutcome, type DomainSpec, DomainSpecError, domainSpec, parseDomainAsk, priceDrift, type Registrar,
  registerDomain, registrationStatus
} from "./domain";
import {
  brandEntry, type BrandStoreWriter, emailCanonical, type EmailCloudflare, type EmailSpec, EmailSpecError, type EmailSteps, ensureSending, parseEmailSpec,
  signBrands
} from "./brands";
import {
  type DeployCloudflare, deployCanonical, deployEntries, type DeployResolved, deployRows, type DeploySpec, DeploySpecError, type DeploySteps,
  type DeployStoreWriter, deployWorkers, parseDeploySpec, runDeploySetup, signDeployRules
} from "./deploy";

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
  assets?: string;          // where the mails' icons are served (NOTIFY_ASSETS_URL)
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
  appOrigins?: string[];               // the origins of the Android apps the deployment names (app.ts)
  approveUrl: string;
  approvers: Approver[];
  mailer: Mailer | null;
  revoked?: RevokedPublisher | null;   // the store the gateway also reads revoked ids from (issuer/src/revoked-store.ts)
  // The App Store part (src/appstore.ts): the provisioner's own App Store Connect key, the release service, defaults.
  asc?: AscKey | null;
  ascApi?: string;
  hayabuild?: Hayabuild | null;
  appleTeamId?: string;
  appleTesters?: string[];
  // The backend part (src/backend.ts): the sha256 (base64url) of the token the TYO runner pulls approved plans with.
  backendRunnerTokenHash?: string | null;
  // The domain part (src/domain.ts): a token that may check and register domains, and the most one plan may cost (USD).
  registrar?: Registrar | null;
  domainMaxTotal?: number | null;
  // The brand-email part (src/brands.ts): a token that may onboard sending domains and add their DNS records, the KV
  // namespace the mail sender reads approved brands from, and domains a brand may never send from.
  emailCloudflare?: EmailCloudflare | null;
  brandStore?: BrandStoreWriter | null;
  brandStoreKey?: string;
  emailBlockedDomains?: string[];
  // The deploy part (src/deploy.ts): a token that may create Workers, write their secrets and read zones (default: the
  // cloudflare token above), the KV namespace the issuer reads the signed deploy rules from, and the git servers
  // Hayabuild deploys are offered for (server URL -> the source id Hayabuild's job tokens use).
  deployCloudflare?: DeployCloudflare | null;
  deployStore?: DeployStoreWriter | null;
  deployStoreKey?: string;
  deploySources?: Record<string, string>;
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
const APPLE_RETRY_MS = 30 * 60_000;
const APPLE_GIVE_UP_MS = 14 * 86_400_000;
const BACKEND_HANDOVER_MS = 7 * 86_400_000;
const BACKEND_STATES = ["provisioned", "failed", "refused"];
const DOMAIN_POLL_MS = 3 * 86_400_000;
const DOMAIN_REFRESH_MS = 20_000;
const EMAIL_RETRY_MS = 30 * 60_000;
const EMAIL_GIVE_UP_MS = 14 * 86_400_000;
const DEPLOY_RETRY_MS = 30 * 60_000;
const DEPLOY_GIVE_UP_MS = 14 * 86_400_000;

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
  apple: AppleSpec | null;
  backend?: BackendSpec | null;
  domain?: DomainSpec | null;
  email?: EmailSpec | null;
  deploy?: DeploySpec | null;
}

// What the hash covers, in order. A plan without an apple or a backend block hashes exactly as before they existed, so
// requests made then stay approvable. With a backend block the apple slot is always there (null without one), so the
// two can never stand in for each other. The TYO runner rebuilds this list from what GET /backend/approved hands it.
// With a domain block both slots are always there (null when absent) and the domain's canonical form comes last, so
// the backend stays at the same index and plans without a domain hash as before. An email block works the same way:
// the apple, backend and domain slots are always there with it (null when absent) and its canonical form comes last.
// A deploy block likewise comes after an email slot (null when absent).
export const planParts = (plan: Plan): unknown[] => [
  plan.product, plan.worker, plan.secretName, [...plan.providers].sort(), plan.days, plan.audience,
  ...(plan.apple || plan.backend || plan.domain || plan.email || plan.deploy ? [plan.apple ? appleCanonical(plan.apple) : null] : []),
  ...(plan.backend || plan.domain || plan.email || plan.deploy ? [plan.backend ? backendCanonical(plan.backend) : null] : []),
  ...(plan.domain || plan.email || plan.deploy ? [plan.domain ? domainCanonical(plan.domain) : null] : []),
  ...(plan.email || plan.deploy ? [plan.email ? emailCanonical(plan.email) : null] : []),
  ...(plan.deploy ? [deployCanonical(plan.deploy)] : [])
];
export const planHash = (plan: Plan) => sha256b64(JSON.stringify(planParts(plan)));

// What the passkey signs: the action, its target and (for an approval) the exact plan.
export const actionChallenge = (action: Action, target: string, hash: string, nonce: string) =>
  sha256b64(`shipkey-provisioner:v1\n${action}\n${target}\n${hash}\n${nonce}`);

const iso = (ms: number | null | undefined) => (typeof ms === "number" ? new Date(ms).toISOString() : null);

interface RequestRow {
  id: string; code: string; product: string; worker: string; secret_name: string; providers: string; days: number;
  audience: string | null; plan_hash: string; note: string; requested_by: string; status: string; created_at: number; expires_at: number;
  decided_at: number | null; decided_by: string | null; token_gid: string | null; error: string | null; apple?: string | null; backend?: string | null;
  domain?: string | null; email?: string | null; deploy?: string | null;
}

interface DeployRow {
  request_id: string; product: string; state: string; steps: string; resolved: string; attempts: number; created_at: number; updated_at: number;
  next_at: number; until_at: number; mailed: string | null;
}

interface EmailRow {
  request_id: string; product: string; domain: string; state: string; steps: string; attempts: number; created_at: number; updated_at: number;
  next_at: number; until_at: number; mailed: string | null;
}

interface DomainRow {
  request_id: string; product: string; name: string; state: string; message: string | null; created_at: number; updated_at: number;
  until_at: number; mailed: string | null;
}

interface BackendRow {
  request_id: string; product: string; approval: string; state: string; message: string | null; created_at: number; updated_at: number; until_at: number;
}

interface SetupRow {
  request_id: string; product: string; bundle_id: string; state: string; steps: string; app_id: string | null; attempts: number;
  created_at: number; updated_at: number; next_at: number; until_at: number; mailed: string | null;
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
    return {
      product: row.product, worker: row.worker, secretName: row.secret_name, providers: JSON.parse(row.providers), days: row.days,
      audience: row.audience ?? null, apple: row.apple ? JSON.parse(row.apple) : null, backend: row.backend ? JSON.parse(row.backend) : null,
      domain: row.domain ? JSON.parse(row.domain) : null, email: row.email ? JSON.parse(row.email) : null,
      deploy: row.deploy ? JSON.parse(row.deploy) : null
    };
  }

  private view(row: RequestRow) {
    const plan = this.plan(row);
    return {
      id: row.id, status: row.status, product: plan.product, worker: plan.worker, secretName: plan.secretName,
      providers: plan.providers, days: plan.days, audience: plan.audience, note: row.note, requestedBy: row.requested_by,
      createdAt: iso(row.created_at), expiresAt: iso(row.expires_at), decidedAt: iso(row.decided_at), decidedBy: row.decided_by,
      token: row.token_gid, error: row.error, apple: plan.apple, backend: plan.backend ?? null, domain: plan.domain ?? null,
      email: plan.email ?? null, deploy: plan.deploy ?? null
    };
  }

  private async deployOf(id: string) {
    return this.db.prepare("SELECT * FROM deploy_setups WHERE request_id = ?").bind(id).first<DeployRow>();
  }

  private deployView(run: DeployRow | null) {
    if (!run) return null;
    const resolved = JSON.parse(run.resolved) as DeployResolved;
    return {
      state: run.state, steps: JSON.parse(run.steps) as DeploySteps, workers: resolved.workers,
      ...(resolved.databases && Object.keys(resolved.databases).length ? { databases: resolved.databases } : {}), attempts: run.attempts, updatedAt: iso(run.updated_at),
      nextAt: run.state === "waiting" ? iso(run.next_at) : null, until: iso(run.until_at)
    };
  }

  private get deployCloudflare(): DeployCloudflare | null {
    return this.config.deployCloudflare ?? this.config.cloudflare ?? null;
  }

  private async emailOf(id: string) {
    return this.db.prepare("SELECT * FROM email_setups WHERE request_id = ?").bind(id).first<EmailRow>();
  }

  private emailView(run: EmailRow | null) {
    if (!run) return null;
    return {
      domain: run.domain, state: run.state, steps: JSON.parse(run.steps) as EmailSteps, attempts: run.attempts, updatedAt: iso(run.updated_at),
      nextAt: run.state === "waiting" ? iso(run.next_at) : null, until: iso(run.until_at)
    };
  }

  private async domainOf(id: string) {
    return this.db.prepare("SELECT * FROM domain_registrations WHERE request_id = ?").bind(id).first<DomainRow>();
  }

  private domainView(run: DomainRow | null) {
    if (!run) return null;
    return { name: run.name, state: run.state, message: run.message, updatedAt: iso(run.updated_at) };
  }

  private async backendOf(id: string) {
    return this.db.prepare("SELECT * FROM backend_runs WHERE request_id = ?").bind(id).first<BackendRow>();
  }

  private backendView(run: BackendRow | null) {
    if (!run) return null;
    return { state: run.state, message: run.message, updatedAt: iso(run.updated_at), handedOverUntil: run.state === "approved" ? iso(run.until_at) : null };
  }

  private setupView(setup: SetupRow | null, apple: AppleSpec | null) {
    if (!setup) return null;
    return {
      state: setup.state, steps: JSON.parse(setup.steps) as Steps, appId: setup.app_id, attempts: setup.attempts,
      updatedAt: iso(setup.updated_at), nextAt: setup.state === "waiting" ? iso(setup.next_at) : null, until: iso(setup.until_at),
      // What the asker can do while the app record is missing: create it (Apple has no API; see the README), then retry.
      appRecord: setup.state === "waiting" && JSON.parse(setup.steps).app === "waiting"
        ? { url: ASC_NEW_APP_URL, bundleId: setup.bundle_id, name: apple?.name, sku: apple?.sku, locale: apple?.locale } : undefined,
      // What the asker does once approved, with the Clerk connector (see clerkNative): skipping it leaves the app unable
      // to sign in.
      clerk: apple ? { ...clerkNative(apple, this.config.appleTeamId), how: CLERK_HOW } : undefined
    };
  }

  private async setupOf(id: string) {
    return this.db.prepare("SELECT * FROM apple_setups WHERE request_id = ?").bind(id).first<SetupRow>();
  }

  private async audit(action: string, target: string, product: string | null, actor: string | null, detail = "") {
    await this.db.prepare("INSERT INTO audit (at, action, target, product, actor, detail) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(this.now(), action, target, product, actor, detail.slice(0, 500)).run();
  }

  // An environment the issuer approved asks for a product token.
  // Also x-shipkey-token: a platform proxy that adds a network secret for this host (Claude's) does not pass
  // Authorization on.
  private async asker(request: Request) {
    const auth = (request.headers.get("x-shipkey-token") || request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
    const asker = auth ? await verifyGrantToken(auth, this.config.requesterKeys, this.now(), this.config.requesterAudience || undefined) : null;
    if (!asker) throw new HttpError(401, "grant_token_required", "Send a gateway token from an approved environment (Authorization: Bearer, or x-shipkey-token)");
    return asker;
  }

  async create(request: Request, body: { product?: unknown; worker?: unknown; secretName?: unknown; providers?: unknown; days?: unknown; note?: unknown; apple?: unknown; backend?: unknown; domain?: unknown; email?: unknown; deploy?: unknown }) {
    const asker = await this.asker(request);
    const product = String(body?.product ?? "");
    const worker = String(body?.worker ?? product);
    const secretName = String(body?.secretName ?? "GATEWAY_TOKEN");
    if (!NAME.test(product)) throw new HttpError(400, "bad_product", "product: lowercase letters, digits and dashes");
    if (!NAME.test(worker)) throw new HttpError(400, "bad_worker", "worker: a Worker name");
    if (this.config.protectedWorkers.includes(worker)) throw new HttpError(403, "worker_protected", "That Worker is not provisioned here");
    if (!SECRET.test(secretName)) throw new HttpError(400, "bad_secret_name", "secretName: GATEWAY_TOKEN or <PREFIX>_GATEWAY_TOKEN");
    const providers = Array.isArray(body?.providers) ? [...new Set(body.providers.map(String))].sort() : [];
    let apple: AppleSpec | null;
    try { apple = parseAppleSpec(body?.apple, product, { teamId: this.config.appleTeamId }); } catch (err) {
      if (err instanceof AppleSpecError) throw new HttpError(400, "bad_apple", err.message);
      throw err;
    }
    const note = String(body?.note ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 200);
    let backend: BackendSpec | null;
    try { backend = parseBackendSpec(body?.backend, { product, reason: note }); } catch (err) {
      if (err instanceof BackendSpecError) throw new HttpError(400, "bad_backend", err.message);
      throw err;
    }
    if (backend && !this.config.backendRunnerTokenHash) throw new HttpError(503, "backend_not_configured", "This provisioner has no TYO runner for backend plans");
    let ask: ReturnType<typeof parseDomainAsk>;
    try { ask = parseDomainAsk(body?.domain); } catch (err) {
      if (err instanceof DomainSpecError) throw new HttpError(400, "bad_domain", err.message);
      throw err;
    }
    let email: EmailSpec | null;
    try { email = parseEmailSpec(body?.email, product, { blockedDomains: this.config.emailBlockedDomains }); } catch (err) {
      if (err instanceof EmailSpecError) throw new HttpError(400, "bad_email", err.message);
      throw err;
    }
    if (email && !this.config.brandStore) throw new HttpError(503, "email_not_configured", "This provisioner has no brand store (BRAND_STORE)");
    let deploy: DeploySpec | null;
    try { deploy = parseDeploySpec(body?.deploy, worker, { sources: this.config.deploySources, protectedWorkers: this.config.protectedWorkers }); } catch (err) {
      if (err instanceof DeploySpecError) throw new HttpError(400, "bad_deploy", err.message);
      throw err;
    }
    if (deploy && (!this.config.deployStore || !this.deployCloudflare || !this.config.signingKey)) {
      throw new HttpError(503, "deploy_not_configured", "This provisioner cannot set up Hayabuild deploys (DEPLOY_RULES_STORE, a Cloudflare token and the signing key)");
    }
    if (!providers.length && !apple && !backend && !ask && !email && !deploy) throw new HttpError(400, "no_providers", "providers: the gateway routes the product needs (or an apple, backend, domain, email or deploy block)");
    const unknown = providers.filter((p) => !this.config.providers.includes(p));
    if (unknown.length) throw new HttpError(400, "provider_not_offered", `Not offered: ${unknown.join(", ")}`);
    const days = Number(body?.days ?? this.config.maxDays);
    if (!Number.isInteger(days) || days < 1 || days > this.config.maxDays) throw new HttpError(400, "bad_days", `days: 1-${this.config.maxDays}`);
    let domain: DomainSpec | null = null;
    if (ask) {
      const registrar = this.config.registrar;
      if (!registrar) throw new HttpError(503, "domain_not_configured", "This provisioner cannot register domains");
      // The price the owner approves is the one Cloudflare answers now; the approval checks it again.
      let check;
      try { check = await checkDomain(this.f, registrar, ask.name); } catch (err) { throw new HttpError(502, "domain_check_failed", (err as Error).message.slice(0, 200)); }
      try { domain = domainSpec(ask, check, this.config.domainMaxTotal ?? null); } catch (err) {
        if (err instanceof DomainSpecError) throw new HttpError(409, "domain_not_offered", err.message);
        throw err;
      }
    }
    // The gateway token is written into the Worker right after the approval, and a token whose write fails is revoked.
    // So a Worker that does not exist yet must come from this plan's deploy block (created before the write), or the
    // asker deploys it first and asks for the token then.
    const cf = this.config.cloudflare;
    if (providers.length && cf && !(deploy && deployWorkers(deploy).some((w) => w.worker === worker))) {
      if (await workerExists(this.f, cf, worker) === false) {
        throw new HttpError(409, "worker_missing", `The Worker ${worker} does not exist yet, so its gateway token could not be written. Add a deploy block whose production (or stage) is ${worker}: it creates the Worker before the token. Or deploy the Worker first and ask for the token then.`);
      }
    }
    const now = this.now();
    const plan: Plan = { product, worker, secretName, providers, days, audience: this.config.audience ?? null, apple, backend, domain, email, deploy };
    const row: RequestRow = {
      id: `pr-${randomHex(10)}`, code: requestCode(), product, worker, secret_name: secretName, providers: JSON.stringify(providers), days,
      audience: plan.audience, plan_hash: await planHash(plan), note, requested_by: asker.env, status: "pending", created_at: now, expires_at: now + PENDING_MS,
      decided_at: null, decided_by: null, token_gid: null, error: null, apple: apple ? JSON.stringify(apple) : null,
      backend: backend ? backendCanonical(backend) : null, domain: domain ? domainCanonical(domain) : null, email: email ? emailCanonical(email) : null,
      deploy: deploy ? deployCanonical(deploy) : null
    };
    await this.db.prepare(
      `INSERT INTO requests (id, code, product, worker, secret_name, providers, days, audience, plan_hash, note, requested_by, status, created_at, expires_at, apple, backend, domain, email, deploy)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)`
    ).bind(row.id, row.code, product, worker, secretName, row.providers, days, plan.audience, row.plan_hash, note, asker.env, now, row.expires_at, row.apple, row.backend, row.domain, row.email, row.deploy).run();
    await this.audit("request", row.id, product, `env:${asker.env}`, `${worker} ${secretName} ${providers.join(",")} ${days}d${apple ? ` apple ${apple.bundleId}` : ""}${backend ? ` backend ${backend.product}` : ""}${domain ? ` domain ${domain.name} ${domain.total} ${domain.currency}` : ""}${email ? ` email ${email.domain}` : ""}${deploy ? ` deploy ${deployWorkers(deploy).map((w) => w.worker).join(",")}` : ""}`);
    const notified = await this.notify(row);
    console.log(JSON.stringify({ event: "provision_requested", request: row.id, product, worker, by: asker.env, notified }));
    return { request: this.view(row), code: row.code, approveUrl: approvalLink(this.config.approveUrl, row.code), notified };
  }

  // Status only, for the asker to poll.
  async status(id: string) {
    if (!REQUEST_ID.test(id)) throw new HttpError(404, "not_found", "No such request");
    const row = await this.db.prepare("SELECT * FROM requests WHERE id = ?").bind(id).first<RequestRow>();
    if (!row) throw new HttpError(404, "not_found", "No such request");
    return {
      id: row.id, status: row.status, token: row.token_gid, error: row.error, apple: this.setupView(await this.setupOf(row.id), this.plan(row).apple),
      backend: this.backendView(await this.backendOf(row.id)),
      domain: this.domainView(await this.refreshDomain(await this.domainOf(row.id), DOMAIN_REFRESH_MS)),
      email: this.emailView(await this.emailOf(row.id)),
      deploy: this.deployView(await this.deployOf(row.id))
    };
  }

  // The asker runs the App Store steps again now, e.g. right after it created the app record. Same auth as asking.
  // Also runs a brand-email setup that waits (e.g. right after the domain's registration finished).
  async retry(request: Request, id: string) {
    await this.asker(request);
    if (!REQUEST_ID.test(id)) throw new HttpError(404, "not_found", "No such request");
    const setup = await this.setupOf(id);
    const emailRun = await this.emailOf(id);
    const deployRun = await this.deployOf(id);
    const row = await this.db.prepare("SELECT * FROM requests WHERE id = ?").bind(id).first<RequestRow>();
    if ((!setup && !emailRun && !deployRun) || !row) throw new HttpError(404, "not_found", "This request has no App Store, email or deploy setup");
    const apple = this.plan(row).apple;
    const email = emailRun ? this.emailView(emailRun.state === "waiting" ? await this.runEmail(emailRun) : emailRun) : null;
    const deploy = deployRun ? this.deployView(deployRun.state === "waiting" ? await this.runDeploy(deployRun) : deployRun) : null;
    if (!setup) return { id, apple: null, email, deploy };
    if (setup.state !== "waiting") return { id, apple: this.setupView(setup, apple), email, deploy };
    return { id, apple: this.setupView(await this.runSetup(setup), apple), email, deploy };
  }

  private async byCode(code: unknown): Promise<RequestRow> {
    const normalized = normalizeCode(code);
    const row = normalized ? await this.db.prepare("SELECT * FROM requests WHERE code = ?").bind(normalized).first<RequestRow>() : null;
    if (!row) throw new HttpError(404, "not_found", "No request has that code");
    return row;
  }

  // POST /app/requests, for a paired device: the requests waiting for the owner, newest first, each with its check
  // code and approval link. The device then reads one with find() and decides it with a passkey like the page does.
  async waiting() {
    const { results } = await this.db.prepare("SELECT * FROM requests WHERE status = 'pending' AND expires_at > ? ORDER BY created_at DESC LIMIT 50")
      .bind(this.now()).all<RequestRow>();
    return { requests: results.map((row) => ({ code: row.code, approveUrl: approvalLink(this.config.approveUrl, row.code), request: this.view(row) })) };
  }

  async find(body: { code?: unknown }) {
    const row = await this.byCode(body?.code);
    return {
      request: { ...this.view(row), appleSetup: this.setupView(await this.setupOf(row.id), this.plan(row).apple), backendRun: this.backendView(await this.backendOf(row.id)),
        domainRun: this.domainView(await this.domainOf(row.id)), emailRun: this.emailView(await this.emailOf(row.id)),
        deployRun: this.deployView(await this.deployOf(row.id)) }
    };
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
      const { approver, nonce } = await this.passkeyWithNonce(credential, action, row.id, row.plan_hash);
      if (action === "reject") {
        const { meta } = await this.db.prepare("UPDATE requests SET status = 'rejected', decided_at = ?, decided_by = ? WHERE id = ? AND status = 'pending'")
          .bind(this.now(), approver, row.id).run();
        if (meta.changes !== 1) throw new HttpError(409, "not_pending", "This request is no longer waiting");
        await this.audit("reject", row.id, row.product, approver);
        return { request: this.view({ ...row, status: "rejected" }) };
      }
      return { request: await this.execute(row, approver, { credential, nonce }) };
    }
    if (action === "revoke") {
      const gid = String(body?.token ?? "");
      const token = TOKEN_ID.test(gid) ? await this.db.prepare("SELECT gid, product, worker FROM tokens WHERE gid = ?").bind(gid).first<{ gid: string; product: string; worker: string }>() : null;
      if (!token) throw new HttpError(404, "not_found", "No such token");
      const approver = await this.passkey(credential, "revoke", gid, await sha256b64(`${token.gid}\n${token.product}\n${token.worker}`));
      await this.db.prepare("UPDATE tokens SET revoked_at = ?, revoked_by = ? WHERE gid = ? AND revoked_at IS NULL").bind(this.now(), approver, gid).run();
      const stored = await this.publishRevoked();
      await this.audit("revoke", gid, token.product, approver);
      console.log(JSON.stringify({ event: "provision_revoked", token: gid, product: token.product, by: approver }));
      return { revoked: gid, ...(stored ? {} : { storePending: true }) };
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
    return (await this.passkeyWithNonce(credential, action, target, hash)).approver;
  }

  private async passkeyWithNonce(credential: AssertionCredential, action: Action, target: string, hash: string): Promise<{ approver: string; nonce: string }> {
    let signed: string;
    try { signed = String(clientDataOf(credential).challenge ?? ""); } catch (err) { throw new HttpError(400, "passkey_invalid", (err as Error).message); }
    const pending = await this.db.prepare(
      "DELETE FROM challenges WHERE challenge = ? AND action = ? AND target = ? AND expires_at > ? RETURNING nonce"
    ).bind(signed, action, target, this.now()).first<{ nonce: string }>();
    if (!pending) throw new HttpError(400, "challenge_invalid", "Ask for a new passkey challenge");
    // The challenge must be the one for this action, target and plan, not merely one that was handed out.
    if (!sameString(signed, await actionChallenge(action, target, hash, pending.nonce))) throw new HttpError(400, "challenge_invalid", "The request changed; ask again");
    try {
      const approver = await verifyAssertion({ credential, challenge: signed, rpId: this.config.rpId, origin: [this.config.origin, ...(this.config.appOrigins ?? [])], approvers: this.config.approvers });
      return { approver: `passkey:${approver.name ?? approver.id.slice(0, 8)}`, nonce: pending.nonce };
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
    if (plan.deploy && deployWorkers(plan.deploy).some((w) => this.config.protectedWorkers.includes(w.worker))) throw new HttpError(403, "worker_protected", "That Worker is not provisioned here");
    const gone = plan.providers.filter((p) => !this.config.providers.includes(p));
    if (gone.length) throw new HttpError(409, "provider_not_offered", `No longer offered: ${gone.join(", ")}`);
    if (plan.days > this.config.maxDays) throw new HttpError(409, "bad_days", `days: 1-${this.config.maxDays}`);
    if (!sameString(await planHash(plan), row.plan_hash)) throw new HttpError(409, "plan_changed", "The stored plan does not match its approval");
  }

  // Signs the token, records its id, writes it into the Worker, then revokes the token it replaces. One at a time per
  // Worker and secret.
  private async execute(row: RequestRow, approver: string, approval: { credential: AssertionCredential; nonce: string }) {
    await this.checkPlan(row);
    const target = `${row.worker}/${row.secret_name}`;
    const now0 = this.now();
    await this.db.prepare("DELETE FROM locks WHERE target = ? AND expires_at <= ?").bind(target, now0).run();
    const locked = await this.db.prepare("INSERT OR IGNORE INTO locks (target, request_id, expires_at) VALUES (?, ?, ?)").bind(target, row.id, now0 + LOCK_MS).run();
    if (!locked.meta.changes) throw new HttpError(409, "busy", "Another approval for this Worker and secret is running; try again in a minute");
    try {
      return await this.executeLocked(row, approver, approval);
    } finally {
      await this.db.prepare("DELETE FROM locks WHERE target = ? AND request_id = ?").bind(target, row.id).run();
    }
  }

  private async executeLocked(row: RequestRow, approver: string, approval: { credential: AssertionCredential; nonce: string }) {
    const key = this.config.signingKey;
    const cf = this.config.cloudflare;
    const plan = this.plan(row);
    if (plan.providers.length && !key) throw new HttpError(503, "signing_not_configured", "The provisioner has no signing key");
    if (plan.providers.length && !cf) throw new HttpError(503, "cloudflare_not_configured", "The provisioner cannot write Worker secrets");
    if (plan.apple && !this.config.asc) throw new HttpError(503, "asc_not_configured", "The provisioner has no App Store Connect key");
    if (plan.backend && !this.config.backendRunnerTokenHash) throw new HttpError(503, "backend_not_configured", "This provisioner has no TYO runner for backend plans");
    if (plan.domain && !this.config.registrar) throw new HttpError(503, "domain_not_configured", "This provisioner cannot register domains");
    if (plan.email && !this.config.brandStore) throw new HttpError(503, "email_not_configured", "This provisioner has no brand store (BRAND_STORE)");
    if (plan.deploy && (!this.config.deployStore || !this.deployCloudflare || !key)) throw new HttpError(503, "deploy_not_configured", "This provisioner cannot set up Hayabuild deploys");
    const now = this.now();
    const claim = await this.db.prepare("UPDATE requests SET status = 'approved', decided_at = ?, decided_by = ? WHERE id = ? AND status = 'pending' AND expires_at > ?")
      .bind(now, approver, row.id, now).run();
    if (claim.meta.changes !== 1) throw new HttpError(409, "not_pending", "This request is no longer waiting");
    // The Workers, databases and buckets first (the setup never throws): a Worker the plan creates must exist before
    // the TYO run puts the product's keys on it (backend workers) and before the gateway token is written into it.
    const deployRun = plan.deploy ? await this.startDeploy(row) : null;
    // Then the backend part goes to the TYO runner: a failed token write must not keep an approved backend plan from running.
    const backendRun = plan.backend ? await this.handOver(row, plan.backend, approval) : null;
    // The domain next, for the same reason; it charges the card, so it is sent once and only polled after that.
    const domainRun = plan.domain ? await this.startDomain(row, plan.domain) : null;
    // The brand email after the domain: when the same plan registers the domain, its zone may not exist yet, and the
    // setup waits for it.
    const emailRun = plan.email ? await this.startEmail(row, plan.email) : null;
    if (!plan.providers.length) {
      await this.audit("approve", row.id, plan.product, approver, [plan.apple ? `apple ${plan.apple.bundleId}` : "", plan.backend ? `backend ${plan.backend.product}` : "", plan.domain ? `domain ${plan.domain.name}` : "", plan.email ? `email ${plan.email.domain}` : "", plan.deploy ? `deploy ${plan.deploy.repository}` : ""].filter(Boolean).join("; "));
      const setup = plan.apple ? await this.startSetup(row, plan.apple) : null;
      return {
        ...this.view({ ...row, status: "approved", decided_at: now, decided_by: approver }), appleSetup: this.setupView(setup, plan.apple),
        backendRun: this.backendView(backendRun), domainRun: this.domainView(domainRun), emailRun: this.emailView(emailRun), deployRun: this.deployView(deployRun)
      };
    }
    const gid = `pg-${randomHex(10)}`;
    const expiresAt = now + plan.days * 86_400_000;
    // Recorded before it exists anywhere, so a token whose write fails half way can still be revoked.
    await this.db.prepare(
      "INSERT INTO tokens (gid, request_id, product, worker, secret_name, providers, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    ).bind(gid, row.id, plan.product, plan.worker, plan.secretName, JSON.stringify(plan.providers), now, expiresAt).run();
    const token = await signGatewayToken(key!, {
      v: 1, gid, env: `product:${plan.product}`, exp: Math.floor(expiresAt / 1000), p: plan.providers, ...(plan.audience ? { aud: plan.audience } : {}),
      iat: Math.floor(now / 1000), kid: key!.kid
    });
    try {
      await putWorkerSecret(this.f, cf!, plan.worker, plan.secretName, token);
    } catch (err) {
      const message = (err as Error).message.slice(0, 300);
      await this.db.batch([
        this.db.prepare("UPDATE tokens SET revoked_at = ?, revoked_by = 'write failed' WHERE gid = ?").bind(this.now(), gid),
        this.db.prepare("UPDATE requests SET status = 'failed', error = ?, token_gid = ? WHERE id = ?").bind(message, gid, row.id)
      ]);
      await this.publishRevoked();
      await this.audit("write_failed", row.id, plan.product, approver, message);
      console.error(`provision ${row.id}: ${message}`);
      return { ...this.view({ ...row, status: "failed", error: message, token_gid: gid, decided_at: now, decided_by: approver }), backendRun: this.backendView(backendRun), domainRun: this.domainView(domainRun), emailRun: this.emailView(emailRun), deployRun: this.deployView(deployRun) };
    }
    const replaced = await this.db.prepare(
      "UPDATE tokens SET revoked_at = ?, revoked_by = ? WHERE worker = ? AND secret_name = ? AND gid != ? AND revoked_at IS NULL RETURNING gid"
    ).bind(this.now(), `replaced by ${gid}`, plan.worker, plan.secretName, gid).all<{ gid: string }>();
    if (replaced.results.length) await this.publishRevoked();
    await this.db.batch([
      this.db.prepare("UPDATE tokens SET written_at = ? WHERE gid = ?").bind(this.now(), gid),
      this.db.prepare("UPDATE requests SET token_gid = ? WHERE id = ?").bind(gid, row.id)
    ]);
    await this.audit("approve", row.id, plan.product, approver, `${gid} -> ${plan.worker}/${plan.secretName}; replaced ${replaced.results.map((r) => r.gid).join(",") || "none"}`);
    console.log(JSON.stringify({ event: "provisioned", request: row.id, token: gid, product: plan.product, worker: plan.worker, by: approver, replaced: replaced.results.map((r) => r.gid) }));
    const setup = plan.apple ? await this.startSetup(row, plan.apple) : null;
    return {
      ...this.view({ ...row, status: "approved", token_gid: gid, decided_at: now, decided_by: approver }), appleSetup: this.setupView(setup, plan.apple),
      backendRun: this.backendView(backendRun), domainRun: this.domainView(domainRun), emailRun: this.emailView(emailRun), deployRun: this.deployView(deployRun)
    };
  }

  // Keeps the approval (the passkey assertion and the challenge's nonce: public data, no secret) for the TYO runner.
  private async handOver(row: RequestRow, backend: BackendSpec, approval: { credential: AssertionCredential; nonce: string }): Promise<BackendRow> {
    const now = this.now();
    const credential = approval.credential;
    const kept = {
      nonce: approval.nonce,
      credential: {
        id: String(credential?.id ?? credential?.rawId ?? ""),
        response: {
          clientDataJSON: String(credential?.response?.clientDataJSON ?? ""), authenticatorData: String(credential?.response?.authenticatorData ?? ""),
          signature: String(credential?.response?.signature ?? "")
        }
      }
    };
    await this.db.prepare(
      "INSERT OR IGNORE INTO backend_runs (request_id, product, approval, state, message, created_at, updated_at, until_at) VALUES (?, ?, ?, 'approved', NULL, ?, ?, ?)"
    ).bind(row.id, backend.product, JSON.stringify(kept), now, now, now + BACKEND_HANDOVER_MS).run();
    console.log(JSON.stringify({ event: "backend_approved", request: row.id, product: backend.product }));
    return (await this.backendOf(row.id))!;
  }

  // The TYO runner's token (Authorization: Bearer), checked against its hash: nothing else may read approved plans or
  // report on them.
  private async runner(request: Request) {
    const expected = this.config.backendRunnerTokenHash;
    const auth = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
    if (!expected || !auth || !sameString(await sha256b64(auth), expected)) throw new HttpError(401, "runner_token_required", "Only the TYO runner reads backend plans");
  }

  // Approved backend plans not yet run, with everything the runner needs to check the owner's passkey itself: the
  // parts the plan hash covers (planParts), the nonce and the assertion. It trusts none of it until that check passes.
  async approvedBackends(request: Request) {
    await this.runner(request);
    const { results } = await this.db.prepare(
      "SELECT b.*, r.* FROM backend_runs b JOIN requests r ON r.id = b.request_id WHERE b.state = 'approved' AND b.until_at > ? ORDER BY b.created_at LIMIT 20"
    ).bind(this.now()).all<BackendRow & RequestRow>();
    // A plan whose backend puts keys on Workers this plan's deploy block creates waits until the deploy setup has them:
    // the runner runs a plan once, so it must not get it while those Workers are still missing.
    const ready: (BackendRow & RequestRow)[] = [];
    for (const r of results) {
      const plan = this.plan(r);
      const created = plan.deploy ? deployWorkers(plan.deploy).map((w) => w.worker) : [];
      const needed = (plan.backend?.workers ?? []).filter((w) => created.includes(w));
      if (needed.length) {
        const run = await this.deployOf(r.id);
        const have = run ? (JSON.parse(run.resolved) as DeployResolved).workers : {};
        if (!needed.every((w) => have[w])) continue;
      }
      ready.push(r);
    }
    return {
      challenge: { prefix: "shipkey-provisioner:v1", action: "approve", rpId: this.config.rpId, origin: this.config.origin },
      plans: ready.map((r) => {
        const plan = this.plan(r);
        return {
          id: r.id, product: plan.product, backend: r.backend, parts: planParts(plan), planHash: r.plan_hash, approval: JSON.parse(r.approval),
          approvedAt: iso(r.decided_at), approvedBy: r.decided_by
        };
      })
    };
  }

  // The runner's outcome. A plan is run once: after a result it is no longer handed out.
  async backendResult(request: Request, id: string, body: { state?: unknown; message?: unknown }) {
    await this.runner(request);
    if (!REQUEST_ID.test(id)) throw new HttpError(404, "not_found", "No such request");
    const state = String(body?.state ?? "");
    if (!BACKEND_STATES.includes(state)) throw new HttpError(400, "bad_state", `state: ${BACKEND_STATES.join(", ")}`);
    const message = String(body?.message ?? "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ").slice(0, 2000);
    const { meta } = await this.db.prepare("UPDATE backend_runs SET state = ?, message = ?, updated_at = ? WHERE request_id = ? AND state = 'approved'")
      .bind(state, message, this.now(), id).run();
    const run = await this.backendOf(id);
    if (!run) throw new HttpError(404, "not_found", "No backend plan for this request");
    if (meta.changes === 1) {
      await this.audit(`backend_${state}`, id, run.product, "tyo-runner", message);
      console.log(JSON.stringify({ event: "backend_result", request: id, product: run.product, state }));
    }
    return { id, backend: this.backendView(run) };
  }

  // The App Store steps of an approved plan: recorded, then run once now; the cron runs what is still waiting.
  // Registers the approved domain: checks again that it is still available at no more than the approved price, records
  // the attempt (so it can never be sent twice), then sends it once. What is still running is polled by status() and
  // the cron.
  private async startDomain(row: RequestRow, spec: DomainSpec): Promise<DomainRow> {
    const registrar = this.config.registrar!;
    const now = this.now();
    const claimed = await this.db.prepare(
      `INSERT OR IGNORE INTO domain_registrations (request_id, product, name, state, message, created_at, updated_at, until_at)
       VALUES (?, ?, ?, 'registering', NULL, ?, ?, ?)`
    ).bind(row.id, row.product, spec.name, now, now, now + DOMAIN_POLL_MS).run();
    if (!claimed.meta.changes) return (await this.domainOf(row.id))!;
    let outcome: DomainOutcome;
    try {
      const drift = priceDrift(spec, await checkDomain(this.f, registrar, spec.name));
      outcome = drift ? { state: "failed", message: `not registered: ${drift}` } : await registerDomain(this.f, registrar, spec);
    } catch (err) {
      // Only the check can throw here: nothing was sent.
      outcome = { state: "failed", message: `not registered: ${(err as Error).message.slice(0, 200)}` };
    }
    return this.settleDomain((await this.domainOf(row.id))!, outcome);
  }

  private async settleDomain(run: DomainRow, outcome: DomainOutcome): Promise<DomainRow> {
    const now = this.now();
    await this.db.prepare("UPDATE domain_registrations SET state = ?, message = ?, updated_at = ? WHERE request_id = ? AND state IN ('registering', 'action_required')")
      .bind(outcome.state, outcome.message, now, run.request_id).run();
    const next = (await this.domainOf(run.request_id))!;
    if (next.state !== run.state) {
      await this.audit(`domain_${next.state}`, run.request_id, run.product, null, `${run.name} ${next.message ?? ""}`);
      console.log(JSON.stringify({ event: "domain", request: run.request_id, product: run.product, domain: run.name, state: next.state }));
    }
    if (next.state !== "registering" && next.mailed !== next.state) {
      if (await this.notifyDomain(next)) await this.db.prepare("UPDATE domain_registrations SET mailed = ? WHERE request_id = ?").bind(next.state, run.request_id).run();
    }
    return next;
  }

  // Polls a registration that is still running, at most every `minAge` ms. Never sends the registration again.
  private async refreshDomain(run: DomainRow | null, minAge: number): Promise<DomainRow | null> {
    if (!run || !["registering", "action_required"].includes(run.state) || !this.config.registrar) return run;
    const now = this.now();
    if (now - run.updated_at < minAge) return run;
    let outcome: DomainOutcome | "missing";
    try { outcome = await registrationStatus(this.f, this.config.registrar, run.name); } catch (err) {
      console.error(`domain ${run.request_id}: ${(err as Error).message}`);
      return run;
    }
    if (outcome === "missing") {
      outcome = now >= run.until_at
        ? { state: "failed", message: "Cloudflare has no registration of this name; check the dashboard" }
        : { state: run.state as DomainOutcome["state"], message: run.message };
    } else if (outcome.state === "registering" && now >= run.until_at) {
      outcome = { state: "failed", message: `still ${outcome.message ?? "running"} after 3 days; check the Cloudflare dashboard` };
    }
    if (outcome.state === run.state && outcome.message === run.message) {
      await this.db.prepare("UPDATE domain_registrations SET updated_at = ? WHERE request_id = ?").bind(now, run.request_id).run();
      return { ...run, updated_at: now };
    }
    return this.settleDomain(run, outcome);
  }

  // The brand-email steps of an approved plan: recorded, then run once now; the cron runs what is still waiting.
  private async startEmail(row: RequestRow, email: EmailSpec): Promise<EmailRow> {
    const now = this.now();
    await this.db.prepare(
      `INSERT OR IGNORE INTO email_setups (request_id, product, domain, state, steps, created_at, updated_at, next_at, until_at)
       VALUES (?, ?, ?, 'waiting', '{}', ?, ?, ?, ?)`
    ).bind(row.id, row.product, email.domain, now, now, now, now + EMAIL_GIVE_UP_MS).run();
    return this.runEmail((await this.emailOf(row.id))!);
  }

  private async runEmail(run: EmailRow): Promise<EmailRow> {
    const row = await this.db.prepare("SELECT * FROM requests WHERE id = ?").bind(run.request_id).first<RequestRow>();
    const email = row ? this.plan(row).email : null;
    if (!row || !email) return run;
    const before = JSON.parse(run.steps) as EmailSteps;
    const steps: EmailSteps = {};
    // The brand first: the mail sender falls back to its own address while the domain cannot send yet, but already shows
    // the product's name and icon.
    const published = await this.publishBrands();
    steps.brand = published === true ? (before.brand === "added" || before.brand === "present" ? "present" : "added") : `error: ${published}`;
    if (email.sending) {
      try {
        Object.assign(steps, await ensureSending(this.f, this.config.emailCloudflare ?? null, email.domain));
      } catch (err) {
        steps.sending = `error: ${(err as Error).message.slice(0, 200)}`;
      }
    }
    const done = ["added", "present"];
    const now = this.now();
    const ok = done.includes(steps.brand!) && (!email.sending || (done.includes(steps.sending ?? "") && done.includes(steps.dns ?? "")));
    const state = ok ? "done" : now >= run.until_at ? "failed" : "waiting";
    const next: EmailRow = { ...run, state, steps: JSON.stringify(steps), attempts: run.attempts + 1, updated_at: now, next_at: now + EMAIL_RETRY_MS };
    await this.db.prepare("UPDATE email_setups SET state = ?, steps = ?, attempts = ?, updated_at = ?, next_at = ? WHERE request_id = ?")
      .bind(next.state, next.steps, next.attempts, next.updated_at, next.next_at, run.request_id).run();
    if (next.state !== run.state || next.steps !== run.steps) {
      await this.audit(`email_${next.state}`, run.request_id, run.product, null, next.steps);
      console.log(JSON.stringify({ event: "email_setup", request: run.request_id, product: run.product, domain: run.domain, state: next.state, steps }));
    }
    // One mail per outcome; a first run that waits only reports (the domain may be registering in the same plan).
    const outcome = `${next.state}:${Object.entries(steps).filter(([, v]) => !done.includes(String(v))).map(([k]) => k).join(",")}`;
    if (outcome !== run.mailed && (next.state !== "waiting" || run.attempts >= 1)) {
      const sent = await this.notifyEmail(row, email, next, steps);
      if (sent) await this.db.prepare("UPDATE email_setups SET mailed = ? WHERE request_id = ?").bind(outcome, run.request_id).run();
      next.mailed = sent ? outcome : run.mailed;
    }
    return next;
  }

  // The deploy steps of an approved plan: recorded, then run once now; the cron runs what is still waiting.
  private async startDeploy(row: RequestRow): Promise<DeployRow> {
    const now = this.now();
    await this.db.prepare(
      `INSERT OR IGNORE INTO deploy_setups (request_id, product, state, steps, resolved, created_at, updated_at, next_at, until_at)
       VALUES (?, ?, 'waiting', '{}', '{"workers":{},"zones":{}}', ?, ?, ?, ?)`
    ).bind(row.id, row.product, now, now, now, now + DEPLOY_GIVE_UP_MS).run();
    return this.runDeploy((await this.deployOf(row.id))!);
  }

  private async runDeploy(run: DeployRow): Promise<DeployRow> {
    const row = await this.db.prepare("SELECT * FROM requests WHERE id = ?").bind(run.request_id).first<RequestRow>();
    const deploy = row ? this.plan(row).deploy : null;
    const cf = this.deployCloudflare;
    if (!row || !deploy || !cf) return run;
    const { steps, resolved, done } = await runDeploySetup(this.f, cf, deploy, JSON.parse(run.resolved) as DeployResolved);
    const now = this.now();
    // The rules are written whatever is still waiting: a Worker that is ready can deploy while a zone is not found yet.
    const published = await this.publishDeployRules(run.request_id, resolved);
    if (published !== true) steps.rules = `error: ${published}`;
    else steps.rules = deployEntries(run.request_id, row.product, deploy, resolved).length ? "published" : "waiting";
    const ok = done && published === true;
    const state = ok ? "done" : now >= run.until_at ? "failed" : "waiting";
    const next: DeployRow = {
      ...run, state, steps: JSON.stringify(steps), resolved: JSON.stringify(resolved), attempts: run.attempts + 1, updated_at: now, next_at: now + DEPLOY_RETRY_MS
    };
    await this.db.prepare("UPDATE deploy_setups SET state = ?, steps = ?, resolved = ?, attempts = ?, updated_at = ?, next_at = ? WHERE request_id = ?")
      .bind(next.state, next.steps, next.resolved, next.attempts, next.updated_at, next.next_at, run.request_id).run();
    if (next.state !== run.state || next.steps !== run.steps) {
      await this.audit(`deploy_${next.state}`, run.request_id, run.product, null, next.steps);
      console.log(JSON.stringify({ event: "deploy_setup", request: run.request_id, product: run.product, state: next.state, steps }));
    }
    return next;
  }

  // Signs the deploy rules of every approved plan into the store the issuer reads (also of a plan whose gateway token
  // could not be written afterwards: its deploy part was approved and set up all the same). `pending` is the outcome of a setup
  // that has not been saved yet. true, or why it could not.
  async publishDeployRules(pendingId?: string, pending?: DeployResolved): Promise<true | string> {
    const store = this.config.deployStore;
    const key = this.config.signingKey;
    if (!store) return "no deploy rule store (DEPLOY_RULES_STORE)";
    if (!key) return "no signing key";
    const { results } = await this.db.prepare(
      "SELECT r.id, r.product, r.deploy, d.resolved FROM deploy_setups d JOIN requests r ON r.id = d.request_id WHERE r.status IN ('approved', 'failed') AND r.decided_at IS NOT NULL AND r.deploy IS NOT NULL ORDER BY d.created_at"
    ).all<{ id: string; product: string; deploy: string; resolved: string }>();
    // A Worker asked for again (another repository, say): the latest approval wins.
    const byName = new Map<string, ReturnType<typeof deployEntries>[number]>();
    for (const r of results) {
      const resolved = r.id === pendingId && pending ? pending : JSON.parse(r.resolved) as DeployResolved;
      for (const entry of deployEntries(r.id, r.product, JSON.parse(r.deploy) as DeploySpec, resolved)) {
        byName.delete(entry.name);
        byName.set(entry.name, entry);
      }
    }
    try {
      await store.put(this.config.deployStoreKey || "deploy-rules", await signDeployRules(key, [...byName.values()], this.now()));
      return true;
    } catch (err) {
      console.error(`deploy rules: the store could not be written: ${(err as Error).message}`);
      return `the deploy rule store could not be written: ${(err as Error).message.slice(0, 120)}`;
    }
  }

  // Signs every approved brand into the store the mail sender reads. true, or why it could not.
  async publishBrands(): Promise<true | string> {
    const store = this.config.brandStore;
    const key = this.config.signingKey;
    if (!store) return "no brand store (BRAND_STORE)";
    if (!key) return "no signing key";
    const { results } = await this.db.prepare(
      "SELECT r.email FROM email_setups e JOIN requests r ON r.id = e.request_id WHERE r.status = 'approved' AND r.email IS NOT NULL ORDER BY e.created_at"
    ).all<{ email: string }>();
    // A product asked again (say, a new icon): the latest approval wins.
    const byId = new Map<string, ReturnType<typeof brandEntry>>();
    for (const r of results) {
      const spec = JSON.parse(r.email) as EmailSpec;
      byId.delete(spec.id);
      byId.set(spec.id, brandEntry(spec));
    }
    try {
      await store.put(this.config.brandStoreKey || "brands", await signBrands(key, [...byId.values()], this.now()));
      return true;
    } catch (err) {
      console.error(`brands: the store could not be written: ${(err as Error).message}`);
      return `the brand store could not be written: ${(err as Error).message.slice(0, 120)}`;
    }
  }

  private async startSetup(row: RequestRow, apple: AppleSpec): Promise<SetupRow> {
    const now = this.now();
    await this.db.prepare(
      `INSERT OR IGNORE INTO apple_setups (request_id, product, bundle_id, state, steps, created_at, updated_at, next_at, until_at)
       VALUES (?, ?, ?, 'waiting', '{}', ?, ?, ?, ?)`
    ).bind(row.id, row.product, apple.bundleId, now, now, now, now + APPLE_GIVE_UP_MS).run();
    return this.runSetup((await this.setupOf(row.id))!);
  }

  private async runSetup(setup: SetupRow): Promise<SetupRow> {
    const row = await this.db.prepare("SELECT * FROM requests WHERE id = ?").bind(setup.request_id).first<RequestRow>();
    const apple = row ? this.plan(row).apple : null;
    if (!row || !apple) return setup;
    const asc = this.config.asc ? new AppStoreConnect(this.f, this.config.asc, this.config.ascApi, this.now) : null;
    let result;
    try {
      result = await runAppleSetup({ spec: apple, product: row.product, requestId: row.id, asc, hayabuild: this.config.hayabuild ?? null, testers: this.config.appleTesters ?? [], f: this.f });
    } catch (err) {
      result = { state: "waiting" as const, steps: { ...JSON.parse(setup.steps), error: (err as Error).message.slice(0, 200) }, appId: setup.app_id };
    }
    const now = this.now();
    const state = result.state === "done" ? "done" : now >= setup.until_at ? "failed" : "waiting";
    const next: SetupRow = {
      ...setup, state, steps: JSON.stringify(result.steps), app_id: result.appId ?? setup.app_id, attempts: setup.attempts + 1, updated_at: now,
      next_at: now + APPLE_RETRY_MS
    };
    await this.db.prepare("UPDATE apple_setups SET state = ?, steps = ?, app_id = ?, attempts = ?, updated_at = ?, next_at = ? WHERE request_id = ?")
      .bind(next.state, next.steps, next.app_id, next.attempts, next.updated_at, next.next_at, setup.request_id).run();
    if (next.state !== setup.state || next.steps !== setup.steps) {
      await this.audit(`apple_${next.state}`, setup.request_id, setup.product, null, next.steps);
      console.log(JSON.stringify({ event: "apple_setup", request: setup.request_id, product: setup.product, state: next.state, steps: result.steps }));
    }
    // One mail per outcome: done, failed, or waiting on the steps it waits on now.
    const outcome = `${next.state}:${Object.entries(result.steps).filter(([, v]) => v !== "added" && v !== "present" && v !== "skipped").map(([k]) => k).join(",")}`;
    // The first run only reports: while the app record is missing the asker usually creates it within minutes.
    if (outcome !== setup.mailed && (next.state !== "waiting" || setup.attempts >= 1)) {
      const sent = await this.notifySetup(row, apple, next, result.steps);
      if (sent) await this.db.prepare("UPDATE apple_setups SET mailed = ? WHERE request_id = ?").bind(outcome, setup.request_id).run();
      next.mailed = sent ? outcome : setup.mailed;
    }
    return next;
  }

  // Revoked tokens that have not expired: the gateway refuses them.
  async revokedIds(): Promise<string[]> {
    const { results } = await this.db.prepare("SELECT gid FROM tokens WHERE revoked_at IS NOT NULL AND expires_at > ?").bind(this.now()).all<{ gid: string }>();
    return results.map((r) => r.gid);
  }

  // Writes the revoked ids to the store, when the deployment has one: after every revocation and on every scheduled
  // run. false when the write failed (the next run writes again).
  publishRevoked(): Promise<boolean> {
    return publishRevoked(this.config.revoked, () => this.revokedIds(), this.now(), "provisioner");
  }

  async sweep() {
    // Before the upkeep, so nothing that fails there keeps the gateway's copy of the list from being renewed.
    await this.publishRevoked();
    const now = this.now();
    await this.db.batch([
      this.db.prepare("DELETE FROM challenges WHERE expires_at <= ?").bind(now),
      this.db.prepare("UPDATE requests SET status = 'lapsed' WHERE status = 'pending' AND expires_at <= ?").bind(now)
    ]);
    const { results } = await this.db.prepare("SELECT * FROM apple_setups WHERE state = 'waiting' AND next_at <= ? ORDER BY next_at LIMIT 10").bind(now).all<SetupRow>();
    for (const setup of results) {
      try { await this.runSetup(setup); } catch (err) { console.error(`apple setup ${setup.request_id}: ${(err as Error).message}`); }
    }
    const { results: domains } = await this.db.prepare(
      "SELECT * FROM domain_registrations WHERE state IN ('registering', 'action_required') ORDER BY updated_at LIMIT 10"
    ).all<DomainRow>();
    for (const run of domains) {
      try { await this.refreshDomain(run, 0); } catch (err) { console.error(`domain ${run.request_id}: ${(err as Error).message}`); }
    }
    const { results: emails } = await this.db.prepare("SELECT * FROM email_setups WHERE state = 'waiting' AND next_at <= ? ORDER BY next_at LIMIT 10").bind(now).all<EmailRow>();
    for (const run of emails) {
      try { await this.runEmail(run); } catch (err) { console.error(`email setup ${run.request_id}: ${(err as Error).message}`); }
    }
    const { results: deploys } = await this.db.prepare("SELECT * FROM deploy_setups WHERE state = 'waiting' AND next_at <= ? ORDER BY next_at LIMIT 10").bind(now).all<DeployRow>();
    for (const run of deploys) {
      try { await this.runDeploy(run); } catch (err) { console.error(`deploy setup ${run.request_id}: ${(err as Error).message}`); }
    }
    // Rewritten on every run: the issuer does not rely on a list that has not been renewed for a day.
    if (this.config.deployStore) {
      const any = await this.db.prepare("SELECT 1 AS x FROM deploy_setups LIMIT 1").first<{ x: number }>();
      if (any) await this.publishDeployRules();
    }
    // A lost write is made good: the store always holds every approved brand.
    if (this.config.brandStore && !emails.length) {
      const any = await this.db.prepare("SELECT 1 AS x FROM email_setups LIMIT 1").first<{ x: number }>();
      if (any) await this.publishBrands();
    }
  }

  // The outcome of the brand-email steps: done, given up, or still waiting after a retry.
  private async notifyEmail(row: RequestRow, email: EmailSpec, run: EmailRow, steps: EmailSteps): Promise<boolean> {
    const m = this.config.mailer;
    if (!m || !m.to.length) return false;
    const zh = m.locale === "zh";
    const title = run.state === "done"
      ? (zh ? `${email.name} 的邮件准备好了` : `${email.name} sends its own mail now`)
      : run.state === "failed"
        ? (zh ? `${email.name} 的邮件没有准备完` : `The mail of ${email.name} is not fully set up`)
        : (zh ? `${email.name} 的邮件还在等` : `The mail of ${email.name} is still waiting`);
    const intro = run.state === "done"
      ? (email.sending
        ? (zh ? `账户邮件从 no-reply@${email.domain} 发出，用 ${email.name} 的名字、颜色和图标。` : `Account mail goes out from no-reply@${email.domain}, with the name, colour and logo of ${email.name}.`)
        : (zh ? `账户邮件从统一地址发出，用 ${email.name} 的名字、颜色和图标。` : `Account mail goes out from the shared address, with the name, colour and logo of ${email.name}.`))
      : run.state === "failed"
        ? (zh ? "14 天里一直没完成，已停止重试。在那之前邮件仍从统一地址发，但已经用产品的名字。" : "It did not finish in 14 days and stopped retrying. Mail still goes out from the shared address, with the product's name.")
        : (zh ? "有的步骤还在等，每 30 分钟重试一次。在那之前邮件从统一地址发，但已经用产品的名字。" : "Some steps are waiting; they are tried again every 30 minutes. Meanwhile mail goes out from the shared address, with the product's name.");
    const parts: MailParts = {
      preheader: title, eyebrow: zh ? "品牌邮件" : "brand email", title, intro,
      rows: [[zh ? "产品" : "Product", row.product], ...emailRows(email, zh),
        ...(Object.keys(EMAIL_STEP_LABEL) as (keyof typeof EMAIL_STEP_LABEL)[]).filter((k) => email.sending || k === "brand").map((k) => [EMAIL_STEP_LABEL[k][zh ? 1 : 0], stepText(steps[k] ?? "waiting", zh)] as [string, string]),
        [zh ? "申请编号" : "Request", row.id]],
      outro: email.sending
        ? (zh ? "每一步都先检查再添加，不会改动或删除已有的 DNS 记录。" : "Every step checks first and only adds what is missing; no DNS record is changed or removed.")
        : (zh ? "没有改动任何 DNS 记录。" : "No DNS record was touched."),
      footer: zh ? "shipkey provisioner · 邮件里没有任何密钥" : "shipkey provisioner · this mail holds no key"
    } as MailParts;
    try {
      const res = await this.f(`${m.api}/accounts/${m.accountId}/email/sending/send`, {
        method: "POST",
        headers: { authorization: `Bearer ${m.token}`, "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ from: { address: m.from, name: m.fromName ?? "shipkey provisioner" }, to: m.to, subject: title, text: mailText(parts), html: mailHtml(parts, m.locale, m.assets) }),
        redirect: "manual",
        signal: AbortSignal.timeout(15_000)
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  // The outcome of the App Store steps: done, given up, or still waiting after a retry (with the link to add the app
  // record by hand when that is what it waits for).
  private async notifySetup(row: RequestRow, apple: AppleSpec, setup: SetupRow, steps: Steps): Promise<boolean> {
    const m = this.config.mailer;
    if (!m || !m.to.length) return false;
    const zh = m.locale === "zh";
    const needsApp = steps.app === "waiting";
    const title = setup.state === "done"
      ? (zh ? `${apple.name} 的 iOS App 准备好了` : `The iOS app of ${apple.name} is ready`)
      : setup.state === "failed"
        ? (zh ? `${apple.name} 的 iOS App 没有准备完` : `The iOS app of ${apple.name} is not fully set up`)
        : needsApp ? (zh ? `${apple.name} 还缺 App Store Connect 的 App 记录` : `${apple.name} still needs its App Store Connect app record`)
        : (zh ? `${apple.name} 的 iOS App 还在等` : `The iOS app of ${apple.name} is still waiting`);
    const intro = setup.state === "done"
      ? (zh ? "全部完成。下一次合并会自动发 TestFlight 内测。" : "Everything is in place. The next merge goes to TestFlight.")
      : needsApp
        ? (zh ? `自动创建 App 记录还没成功。你可以在 App Store Connect 里点「新 App」，按下面的信息填写；建好后 30 分钟内其余步骤自动补完。`
              : "Creating the app record automatically has not worked yet. Add it in App Store Connect (New App) with the details below; the other steps finish within 30 minutes.")
        : setup.state === "failed"
          ? (zh ? "14 天里一直没完成，已停止重试。下面是每一步的结果。" : "It did not finish in 14 days and stopped retrying. Each step is below.")
          : (zh ? "有的步骤还在等，每 30 分钟重试一次。" : "Some steps are waiting; they are tried again every 30 minutes.");
    const rows: [string, string][] = [
      [zh ? "产品" : "Product", row.product], ...appleRows(apple, zh, this.config.appleTeamId),
      ...(needsApp ? [["SKU", apple.sku], [zh ? "主要语言" : "Primary language", apple.locale]] as [string, string][] : []),
      ...(Object.keys(STEP_LABEL) as (keyof Steps)[]).map((k) => [STEP_LABEL[k][zh ? 1 : 0], stepText(steps[k], zh)] as [string, string]),
      [zh ? "申请编号" : "Request", row.id]
    ];
    const parts: MailParts = {
      preheader: title, eyebrow: zh ? "iOS App 准备" : "iOS app setup", title, intro, rows,
      ...(needsApp ? { button: { href: ASC_NEW_APP_URL, label: zh ? "打开 App Store Connect" : "Open App Store Connect" } } : {}),
      outro: zh ? "每一步都先检查再添加，重复执行不会重复创建。" : "Every step checks first and only adds what is missing.",
      footer: zh ? "shipkey provisioner · 邮件里没有任何密钥" : "shipkey provisioner · this mail holds no key"
    } as MailParts;
    try {
      const res = await this.f(`${m.api}/accounts/${m.accountId}/email/sending/send`, {
        method: "POST",
        headers: { authorization: `Bearer ${m.token}`, "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ from: { address: m.from, name: m.fromName ?? "shipkey provisioner" }, to: m.to, subject: title, text: mailText(parts), html: mailHtml(parts, m.locale, m.assets) }),
        redirect: "manual",
        signal: AbortSignal.timeout(15_000)
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  // The outcome of a domain registration: registered, failed, or waiting on the owner in the dashboard.
  private async notifyDomain(run: DomainRow): Promise<boolean> {
    const m = this.config.mailer;
    if (!m || !m.to.length) return false;
    const zh = m.locale === "zh";
    const title = run.state === "registered"
      ? (zh ? `${run.name} 注册好了` : `${run.name} is registered`)
      : run.state === "action_required"
        ? (zh ? `${run.name} 的注册需要你处理` : `${run.name} needs you in the Cloudflare dashboard`)
        : (zh ? `${run.name} 没有注册成功` : `${run.name} was not registered`);
    const intro = run.state === "registered"
      ? (zh ? "域名已经在 Cloudflare 账户里，DNS 也在 Cloudflare。" : "The domain is in the Cloudflare account, with its DNS on Cloudflare.")
      : run.state === "action_required"
        ? (zh ? "Cloudflare 需要你在控制台里做一步，见下面的说明。" : "Cloudflare needs a step from you in the dashboard; see below.")
        : (zh ? "下面是原因。没注册成功就不会扣款；要重试就让 agent 重新申请。" : "The reason is below. To try again, have the agent ask again.");
    const parts: MailParts = {
      preheader: title, eyebrow: zh ? "域名注册" : "domain registration", title, intro,
      rows: [[zh ? "域名" : "Domain", run.name], [zh ? "产品" : "Product", run.product], [zh ? "结果" : "Outcome", run.message ?? run.state], [zh ? "申请编号" : "Request", run.request_id]],
      ...(run.state === "action_required" ? { button: { href: "https://dash.cloudflare.com/?to=/:account/domains/registrations", label: zh ? "打开 Cloudflare" : "Open Cloudflare" } } : {}),
      footer: zh ? "shipkey provisioner · 邮件里没有任何密钥" : "shipkey provisioner · this mail holds no key"
    } as MailParts;
    try {
      const res = await this.f(`${m.api}/accounts/${m.accountId}/email/sending/send`, {
        method: "POST",
        headers: { authorization: `Bearer ${m.token}`, "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ from: { address: m.from, name: m.fromName ?? "shipkey provisioner" }, to: m.to, subject: title, text: mailText(parts), html: mailHtml(parts, m.locale, m.assets) }),
        redirect: "manual",
        signal: AbortSignal.timeout(15_000)
      });
      return res.ok;
    } catch {
      return false;
    }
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
      intro: plan.providers.length
        ? `${row.requested_by} 申请给产品 ${row.product} 一个模型网关 token。批准后它会直接写进下面这个 Worker，没有人会看到。${plan.apple ? "同时在 App Store Connect 准备好这个 iOS App。" : ""}${plan.domain ? `同时注册域名 ${plan.domain.name}（扣款）。` : ""}`
        : plan.apple
          ? `${row.requested_by} 申请在 App Store Connect 准备好产品 ${row.product} 的 iOS App，并登记自动发布 TestFlight。${plan.domain ? `同时注册域名 ${plan.domain.name}（扣款）。` : ""}`
          : plan.domain
            ? `${row.requested_by} 申请为产品 ${row.product} 在 Cloudflare 注册域名 ${plan.domain.name}。批准后立即从账户默认的付款方式扣款，不能退款。`
            : plan.backend
              ? `${row.requested_by} 申请为产品 ${row.product} 准备 TYO 后端。`
              : plan.deploy && !plan.email
              ? `${row.requested_by} 申请让产品 ${row.product} 从 Hayabuild 部署：建好下面的 Worker，每次部署要你用 passkey 批准。`
              : `${row.requested_by} 申请让产品 ${row.product} 用自己的品牌和域名发账户邮件。`,
      rows: [
        ["产品", plan.product], ...(plan.providers.length ? [["写入", `${plan.worker} → ${plan.secretName}`], ["服务商", plan.providers.join(", ")], ["有效期", `${plan.days} 天`]] as [string, string][] : []),
        ...appleRows(plan.apple, true, this.config.appleTeamId), ...backendRows(plan.backend ?? null, true), ...domainRows(plan.domain ?? null, true), ...emailRows(plan.email ?? null, true), ...deployRows(plan.deploy ?? null, true), ["备注", row.note], ["申请编号", row.id]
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
      intro: plan.providers.length
        ? `${row.requested_by} asks to give the product ${row.product} a token for the model gateway. Approving writes it straight into the Worker below; nobody sees it.${plan.apple ? " It also sets up the iOS app in App Store Connect." : ""}${plan.domain ? ` It also registers ${plan.domain.name} (paid).` : ""}`
        : plan.apple
          ? `${row.requested_by} asks to set up the iOS app of ${row.product} in App Store Connect and register its TestFlight releases.${plan.domain ? ` It also registers ${plan.domain.name} (paid).` : ""}`
          : plan.domain
            ? `${row.requested_by} asks to register ${plan.domain.name} with Cloudflare for the product ${row.product}. Approving charges the account's default payment method at once; it cannot be refunded.`
            : plan.backend
              ? `${row.requested_by} asks to set up the TYO backend of ${row.product}.`
              : plan.deploy && !plan.email
              ? `${row.requested_by} asks to let ${row.product} deploy from Hayabuild: the Workers below are set up, and each deploy waits for your passkey.`
              : `${row.requested_by} asks to let ${row.product} send its account mail as its own brand from its own domain.`,
      rows: [
        ["Product", plan.product], ...(plan.providers.length ? [["Writes into", `${plan.worker} → ${plan.secretName}`], ["Providers", plan.providers.join(", ")], ["Valid for", `${plan.days} days`]] as [string, string][] : []),
        ...appleRows(plan.apple, false, this.config.appleTeamId), ...backendRows(plan.backend ?? null, false), ...domainRows(plan.domain ?? null, false), ...emailRows(plan.email ?? null, false), ...deployRows(plan.deploy ?? null, false), ["Note", row.note], ["Request", row.id]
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
          from: { address: m.from, name: m.fromName ?? "shipkey provisioner" }, to: m.to,
          subject: plan.domain && !plan.providers.length
            ? (zh ? `买域名申请：${plan.domain.name}（${plan.domain.total} ${plan.domain.currency}）` : `Domain purchase request: ${plan.domain.name} (${plan.domain.total} ${plan.domain.currency})`)
            : zh ? `产品 token 申请：${row.product}` : `Product token request: ${row.product}`,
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

// Rows of the request mail and the setup mail that describe the App Store part.
const CLERK_HOW = "Clerk connector on the unified instance (production): create_ios_application(bundle_id, app_id_prefix), then create_redirect_url(redirectUrl); list_native_applications and list_redirect_urls first, and skip what is there";

function appleRows(apple: AppleSpec | null, zh: boolean, teamId?: string): [string, string][] {
  if (!apple) return [];
  const clerk = clerkNative(apple, teamId);
  const rows: [string, string][] = [
    [zh ? "iOS App" : "iOS app", `${apple.name} · ${apple.bundleId}`],
    [zh ? "TestFlight 组" : "TestFlight group", `${apple.group}${zh ? "（内部，全部构建）" : " (internal, all builds)"}`]
  ];
  if (apple.hayabuild) rows.push([zh ? "Hayabuild" : "Hayabuild", `${apple.hayabuild.id} ← ${apple.hayabuild.repo} (${apple.hayabuild.scheme})${zh ? "，每次合并发 TestFlight" : ", TestFlight on every merge"}`]);
  rows.push([zh ? "Clerk 原生登录" : "Clerk native sign-in", `${clerk.bundleId}${clerk.appIdPrefix ? ` (${clerk.appIdPrefix})` : ""} + ${clerk.redirectUrl}${zh ? "，登记到统一账号实例" : " on the unified accounts instance"}`]);
  return rows;
}

// Rows of the request mail and the setup mail that describe the brand-email part.
function emailRows(e: EmailSpec | null, zh: boolean): [string, string][] {
  if (!e) return [];
  const rows: [string, string][] = [
    [zh ? "品牌邮件" : "Brand email", e.sending ? `${e.name} <no-reply@${e.domain}>` : (zh ? `${e.name}（从统一地址发）` : `${e.name} (from the shared address)`)],
    [zh ? "品牌色" : "Brand colour", e.accent],
    [zh ? "邮件图标" : "Mail logo", e.iconUrl]
  ];
  if (e.sending) rows.push([zh ? "开通发信" : "Sending domain", zh ? `${e.domain}（Cloudflare Email Sending，补上缺的 DNS 记录）` : `${e.domain} (Cloudflare Email Sending, missing DNS records added)`]);
  if (e.clientIds.length || e.domains.some((d) => d !== e.domain)) rows.push([zh ? "识别" : "Recognised by", [...e.domains, ...e.clientIds].join(", ")]);
  return rows;
}

const EMAIL_STEP_LABEL = { brand: ["Brand registered", "品牌登记"], sending: ["Sending domain", "开通发信"], dns: ["DNS records", "DNS 记录"] } as const;

// Rows of the request mail that describe the domain part: the name, the years and the price the passkey approves.
function domainRows(d: DomainSpec | null, zh: boolean): [string, string][] {
  if (!d) return [];
  const years = d.years === 1 ? (zh ? "1 年" : "1 year") : (zh ? `${d.years} 年` : `${d.years} years`);
  return [
    [zh ? "注册域名" : "Registers", `${d.name} · ${years}`],
    [zh ? "价格" : "Price", `${d.total} ${d.currency}${d.years > 1 ? (zh ? `（首年 ${d.registrationCost}，之后每年 ${d.renewalCost}）` : ` (first year ${d.registrationCost}, then ${d.renewalCost} a year)`) : ""}`],
    [zh ? "自动续费" : "Auto-renew", d.autoRenew ? (zh ? `开（每年 ${d.renewalCost} ${d.currency}）` : `on (${d.renewalCost} ${d.currency} a year)`) : (zh ? "关" : "off")]
  ];
}

// Rows of the request mail that describe the backend part: everything the TYO run will do.
function backendRows(b: BackendSpec | null, zh: boolean): [string, string][] {
  if (!b) return [];
  const rows: [string, string][] = [[zh ? "TYO 后端" : "TYO backend", `deploy.${b.product}${b.stage ? ` + deploy.${b.product}-stage` : ""}`]];
  if (b.zones.length) rows.push([zh ? "Cloudflare 域名" : "Cloudflare zones", b.zones.join(", ")]);
  if (b.repo || b.runner !== "gha-deploy") rows.push([zh ? "部署 runner" : "Deploy runner", `${b.repo ?? (zh ? "（不加仓库）" : "(no repository)")} → ${b.runner}`]);
  if (b.containers) rows.push([zh ? "容器" : "Containers", zh ? "部署 token 另加 Workers Containers 和 Cloudchamber 写权限" : "the deploy token also gets Workers Containers and Cloudchamber write"]);
  if (b.copy.length) rows.push([zh ? "复制共享 key" : "Copies shared keys", b.copy.join(", ")]);
  if (b.generate.length) rows.push([zh ? "生成" : "Generates", b.generate.join(", ")]);
  if (b.workers?.length) rows.push([zh ? "写进 Worker" : "Onto Workers", zh ? `${b.workers.join("、")}（上面这些 key 都写成 Worker 的 secret，已有的不动）` : `${b.workers.join(", ")} (every key above as a Worker secret; what a Worker has stays)`]);
  if (b.oauthRedirects.length) rows.push([zh ? "Clerk OAuth 应用" : "Clerk OAuth app", `${b.oauthName ?? b.product}: ${b.oauthRedirects.join(", ")}`]);
  if (b.sandbankCredit) rows.push([zh ? "Sandbank 租户" : "Sandbank tenant", `$${b.sandbankCredit}`]);
  if (b.stream) rows.push(["Cloudflare Stream", b.streamWorkers.join(", ") || (zh ? "只建 token" : "token only")]);
  rows.push([zh ? "理由" : "Reason", b.reason]);
  return rows;
}

const STEP_LABEL: Record<keyof Steps, [string, string]> = {
  bundleId: ["Bundle ID", "Bundle ID"], app: ["App record", "App 记录"], group: ["TestFlight group", "TestFlight 组"],
  testers: ["Testers", "测试员"], hayabuild: ["Hayabuild release", "Hayabuild 发布"]
};
const STEP_STATE: Record<string, [string, string]> = {
  added: ["added", "已添加"], present: ["already there", "已存在"], waiting: ["waiting", "等待中"], skipped: ["not needed", "不需要"]
};
export const stepText = (value: string, zh: boolean) =>
  value.startsWith("error:") ? `${zh ? "出错" : "error"}: ${value.slice(6).trim()}` : (STEP_STATE[value]?.[zh ? 1 : 0] ?? value);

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
// Whether the account has the Worker: false only when Cloudflare says it has not (404); null when the check failed.
export async function workerExists(f: typeof fetch, cf: { api: string; accountId: string; token: string }, worker: string): Promise<boolean | null> {
  try {
    const res = await f(`${cf.api}/accounts/${cf.accountId}/workers/scripts/${encodeURIComponent(worker)}/settings`, {
      headers: { authorization: `Bearer ${cf.token}` }, redirect: "manual", signal: AbortSignal.timeout(10_000)
    });
    if (res.status === 404) return false;
    return res.ok ? true : null;
  } catch {
    return null;
  }
}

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
