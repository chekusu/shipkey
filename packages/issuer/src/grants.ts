// Grants: short-lived credentials for cloud coding environments.
//
// An environment asks (POST /grants) and gets a check code and a claim secret. Its owner types the check code on the
// approval page and approves with a passkey, which signs the exact request and manifest. The environment then
// collects its grant once with the claim (GET /grants/<id>): a grant token for reading the manifest's values, a gateway
// token, and a JWT, all expiring together after tokenHours.
//
// Renewing needs no new approval while the approval's window (renewDays) lasts and the manifest is unchanged:
//   - with the current grant's token (a running container), once per grant, or
//   - with the environment key, handed out once at approval (a new container of the same environment).
// An environment holds a limited number of live grants at a time, so a loop (or a stolen token) cannot mint without end.
// Revoking ends every live grant of the environment and its environment key; the ids of revoked grants that have not
// yet expired are published at /revoked for the gateway. It also changes the environment's own seal keys.
//
// Every state change is one conditional SQL statement (or one batch), so two requests racing each other (a renewal
// and a revocation, two claims) cannot both win.

import { sendDigest } from "./digest";
import {
  type SigningKey,
  jwkOf,
  randomB64,
  randomHex,
  sameString,
  sealKey,
  sha256b64,
  signGatewayToken,
  signJwt
} from "./crypto";
import type { D1Database } from "./db";
import { CAP_PREFIX, CAPABILITY_NAME, type CapabilityMode, type CapabilityTier, type Manifest, ManifestError, manifestHash, mergeManifests, PROFILE_NAME, ProfileError, sealSpecs } from "./manifest";
import { type CloudflareIssuer, deleteCloudflareToken, deleteTailscaleKey, listCloudflareTokens, mintCloudflareToken, mintTailscaleKey, r2Credentials, type TailscaleIssuer } from "./minters";
import type { PushNote } from "./devices";
import { type Alert, CONFIRMED_REASON, ENROLLED_REASON, type Mailer, sendAlert, sendNotice } from "./notify";
import { publishRevoked, type RevokedPublisher } from "./revoked-store";
import { type PermissionItem, permissionItems } from "./permissions";
import { membersOf, roleOf } from "./people";
import { type Approver, AssertionError, type AssertionCredential, clientDataOf, verifyAssertion } from "./webauthn";
import { ACCESS_PREFIX, accessToken, readAccessToken } from "./wag";

export class HttpError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export interface IssuerConfig {
  db: D1Database;
  manifest: (profile?: string) => Manifest;   // "" or none: the manifest itself; throws ManifestError when broken, ProfileError for an unknown profile
  profiles?: () => string[];           // the manifest's profile names
  capabilities?: () => string[];       // the manifest's capability names
  capability?: (name: string) => { name: string; mode: CapabilityMode; description: string; default?: boolean; effect?: string; worst?: string; tier?: CapabilityTier };   // throws like manifest()
  approvers: Approver[];
  memberProfiles?: string[];           // manifest profiles a member may approve for their own environments (people.ts)
  rpId: string;
  origin: string;                      // the approval page's origin, as the browser reports it
  appOrigins?: string[];               // the origins of the Android apps the deployment names (app.ts)
  issuer: string;                      // "iss" of the JWTs; their keys are at <issuer>/jwks.json
  signingKey: SigningKey | null;       // signs gateway tokens (and the JWTs, unless jwtKey is set)
  jwtKey?: SigningKey | null;          // signs the JWTs, when they have a key of their own (JWT_SIGNING_KEY)
  ciPublicKey?: string | null;         // the key /ci/sign signs with, for /keys.json
  combinedJwt?: boolean;               // also issue one JWT naming every audience (default true: older clients read it)
  previousPublicKeys?: string[];       // still published in the JWKS while tokens they signed live
  gatewayAudience?: string;
  approveUrl?: string;                 // where the owner approves, shown to requesters
  anonymousTtlMs?: number;
  anonymousRequests?: boolean;          // false: a new environment needs an enrolment code (default true)
  knownTtlMs?: number;                  // how long a request of an environment approved before waits (default 24 h)
  maxLiveGrants?: number;               // live grants one environment may hold at a time (default 60)
  mintOnDemand?: boolean;               // Cloudflare token and Tailscale key only when the grant asks (POST /grants/<id>/mint/<kind>)
  alerts?: readonly string[];           // the alert kinds that are mailed (default: notify.ts DEFAULT_ALERTS)
  value: (service: string, key: string) => string | null;
  cloudflare?: CloudflareIssuer | null; // mints the manifest's Cloudflare token when set
  tailscale?: TailscaleIssuer | null;   // mints the manifest's Tailscale key when set
  sealRoot?: string | null;             // SEAL_ROOT_KEY: derives the manifest's seal keys when set
  mailer?: Mailer | null;               // approval notices
  push?: (note: PushNote) => Promise<string>;   // tells the paired devices (devices.ts)
  revoked?: RevokedPublisher | null;    // the store the gateway also reads revoked ids from (revoked-store.ts)
  fetchImpl?: typeof fetch;
  now?: () => number;
  // Workload Authorization Grants (wag.ts): the access tokens' secret and the resources they are for. Unset: an
  // access token is never accepted.
  wag?: { secret: string; api: string; mcp: string } | null;
}

// One name's seal keys in a grant: the current one seals and opens, the previous ones only open.
export interface SealKeys {
  version: number;
  scope: "shared" | "env";
  key: string;
  previous: { version: number; key: string; until: string }[];
}

export const GRANT_ID = /^cg-[a-z0-9]{12,40}$/;
const ENV_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const MAX_PENDING = 200;
const MAX_PENDING_PER_ENV = 10;
const MAX_LIVE_GRANTS = 60;
// A renewal approved by itself that its container never collected stops counting as live after this long.
const UNCLAIMED_TTL_MS = 3_600_000;
const MAX_ANONYMOUS_PENDING = 30;
const MAX_ANONYMOUS_PER_ORIGIN = 5;
const ANONYMOUS_PER_HOUR = 60;
const CODE_TRIES = 5;
const CHALLENGE_TTL_MS = 5 * 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
// The longest a green capability is kept by use alone after one approval (keepGreen).
const GREEN_MAX_MS = 90 * DAY;
// How long an approved "once" capability waits to be collected.
const CAPABILITY_CLAIM_MS = 30 * 60_000;
// The most standing capabilities one request may name, or one approval may tick.
const MAX_CHOICES = 40;
export type Action = "approve" | "confirm" | "reject" | "revoke" | "list" | "enroll";
export const ACTIONS: Action[] = ["approve", "confirm", "reject", "revoke"];
// The list of grants is behind a passkey too: it names every environment. Its challenge is bound to no grant.
const LIST = { id: "*", env: "*" };
const ENROLL_HOURS = 24;
const MAX_ENROLL_HOURS = 168;

interface GrantRow {
  id: string;
  env: string;
  requested_env: string | null;
  note: string;
  status: string;
  anonymous: number;
  manifest_hash: string;
  claim_hash: string;
  code: string;
  code_failures: number;
  requested_from: string;
  created_at: number;
  env_key: string | null;
  renewed_from: string | null;
  approved_by: string | null;
  approved_at: number | null;
  renew_until: number | null;
  issued_at: number | null;
  expires_at: number | null;
  token_hash: string | null;
  read_scope: string | null;
  parts: string | null;
  ended_at: number | null;
  ended_by: string | null;
  cf_token_id: string | null;
  cf_account_id: string | null;
  cf_deleted_at: number | null;
  ts_key_id: string | null;
  ts_deleted_at: number | null;
  notified: string | null;
  profile: string;
  wanted_caps?: string | null;
  why?: string | null;
  account?: string | null;
  title?: string | null;
  spend?: string | null;
  caps?: string | null;
  enrolled: number;
  person?: string | null;          // whose request it is (people.ts); null: the owners', or nobody's yet
  confirmed_by?: string | null;
  confirmed_at?: number | null;
  confirmed_caps?: string | null;
}

// What an agent writes about its request: plain text, control characters out, at most 500 characters.
export function whyText(value: unknown): string | null {
  const text = String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 500);
  return text || null;
}

// What the task is called, in a few words: one line, at most 80 characters.
export function titleText(value: unknown): string | null {
  return whyText(value)?.slice(0, 80).trim() || null;
}

// What an agent says a request will spend, and at which services (gateway provider names). It is the agent's word:
// nothing here or in the gateway stops at the amount. A malformed one is refused, never shown as no amount.
export interface Spend { limitUsd: number; estimateUsd: number | null; services: string[] }
export function spendOf(value: unknown): Spend | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "spend_invalid", "spend must be an object");
  const { limitUsd, estimateUsd, services } = value as Record<string, unknown>;
  const usd = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1_000_000;
  if (!usd(limitUsd)) throw new HttpError(400, "spend_invalid", "spend.limitUsd must be the most this will spend, in US dollars");
  const estimate = estimateUsd ?? null;
  if (estimate !== null && (!usd(estimate) || estimate > limitUsd)) throw new HttpError(400, "spend_invalid", "spend.estimateUsd must be an amount up to limitUsd");
  const names = services ?? [];
  if (!Array.isArray(names) || names.length > 20 || names.some((name) => typeof name !== "string" || !/^[a-z0-9][a-z0-9-]{0,40}$/.test(name))) {
    throw new HttpError(400, "spend_invalid", "spend.services must be a list of provider names");
  }
  return { limitUsd, estimateUsd: estimate, services: [...new Set(names as string[])] };
}

function accountLabel(value: unknown): string | null {
  const text = String(value ?? "").replace(/[^\w.@+-]/g, "").slice(0, 120);
  return text || null;
}

// The names of agents with a workload authorization grant (wag.ts, agentEnv) start with this. No other request may
// take or hold one: such a name is whose the agent is, and only its platform's grant says so.
const AGENT_ENV_PREFIX = "wag-";

// Where a request comes from, for limits per place: the address, or for IPv6 the /64 it is in (one machine holds a
// whole /64, so its addresses count as one place). Not for unique local addresses (fc00::/7, a tailnet's among them),
// where each machine has one address and a /64 holds many machines, nor for anything that is not an address (the node
// writes who asks here, as Tailscale says).
export function originOf(address: string): string {
  const ip = address.trim().toLowerCase().slice(0, 80);
  if (!ip.includes(":")) return ip;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  if (mapped) return mapped[1];
  const halves = ip.split("::");
  if (halves.length > 2) return ip;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 ? (halves[1] ? halves[1].split(":") : []) : null;
  const groups = right === null ? left : [...left, ...new Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  const net = groups.slice(0, 4);
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group)) || /^f[cd][0-9a-f]{2}$/.test(net[0])) return ip;
  return `${net.map((group) => group.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

export function normalizeEnvName(value: unknown): string {
  const env = String(value ?? "").trim().toLowerCase();
  if (!ENV_NAME.test(env)) throw new HttpError(400, "invalid_grant_request", "env must be lowercase letters, digits and dashes");
  return env;
}

// The short code a requesting session prints, so the owner can check that they approve their own session.
// Rejection sampling keeps every letter equally likely.
export function grantCode(): string {
  let chars = "";
  while (chars.length < 8) {
    for (const byte of crypto.getRandomValues(new Uint8Array(16))) {
      if (byte < 248 && chars.length < 8) chars += CODE_ALPHABET[byte % CODE_ALPHABET.length];
    }
  }
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}

function normalizeCode(value: unknown): string {
  return String(value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

// What a passkey signs for an action: the action, the grant, its environment and manifest, and a one-time nonce.
export async function actionChallenge(action: Action, grant: { id: string; env: string; manifest_hash: string }, nonce: string): Promise<string> {
  return sha256b64(`shipkey-issuer:v1\n${action}\n${grant.id}\n${grant.env}\n${grant.manifest_hash}\n${nonce}`);
}

const iso = (ms: number | null | undefined) => (typeof ms === "number" ? new Date(ms).toISOString() : null);

export function grantToken(request: Request): string {
  const header = request.headers.get("x-cloud-grant-token");
  if (header) return header;
  const auth = request.headers.get("authorization") ?? "";
  // A WAG access token (wag.ts) is an agent's identity, not a grant token.
  return auth.startsWith("Bearer ") && !auth.startsWith(`Bearer ${ACCESS_PREFIX}`) ? auth.slice(7) : "";
}

export class Issuer {
  private readonly db: D1Database;
  private readonly now: () => number;
  private readonly anonymousTtlMs: number;
  private readonly knownTtlMs: number;
  private readonly maxLiveGrants: number;

  constructor(private readonly config: IssuerConfig) {
    this.db = config.db;
    this.now = config.now ?? Date.now;
    this.anonymousTtlMs = config.anonymousTtlMs ?? 30 * 60_000;
    this.knownTtlMs = config.knownTtlMs ?? DAY;
    this.maxLiveGrants = config.maxLiveGrants ?? MAX_LIVE_GRANTS;
    this.fetchImpl = config.fetchImpl ?? (((...args: Parameters<typeof fetch>) => fetch(...args)) as typeof fetch);
  }

  private readonly fetchImpl: typeof fetch;

  private manifest(profile = ""): Manifest {
    try {
      return this.config.manifest(profile);
    } catch (err) {
      // A profile taken out of the manifest is a changed manifest for whoever was approved for it.
      if (err instanceof ProfileError) throw new HttpError(409, "manifest_changed", "This profile is no longer in the grant manifest; ask again");
      if (err instanceof ManifestError) throw new HttpError(503, "manifest_invalid", err.message);
      throw err;
    }
  }

  private capabilityView(name: string) {
    const none = { effect: "", worst: "", tier: "red" as const };
    try { return this.config.capability?.(name) ?? { name, mode: "once", description: "", ...none }; } catch { return { name, mode: null, description: "", ...none }; }
  }

  // What a capability request's notice leads with: what approving does, the worst case, and its tier.
  private capabilityNotice(capName: string | null) {
    if (capName === null) return {};
    const info = this.capabilityView(capName);
    return { capability: capName, effect: info.effect ?? "", worst: info.worst ?? "", tier: info.tier ?? "red" };
  }

  // What approving gives, as the mail's permission tiles; none when the manifest cannot be read (the mail still goes).
  private noticeItems(profile: string): PermissionItem[] {
    try { return permissionItems(this.config.manifest(profile)); } catch { return []; }
  }

  // A push's one line for a capability request: its tier and what approving does (null when it says nothing).
  private capabilityHeadline(capName: string | null): string | null {
    if (capName === null) return null;
    const info = this.capabilityView(capName);
    return info.effect ? `[${info.tier ?? "red"}] ${info.effect}` : null;
  }

  // The standing capabilities of the manifest: what an environment's grant can carry, chosen on the approval page.
  private standingNames(): string[] {
    return (this.config.capabilities?.() ?? []).filter((name) => {
      try { return this.config.capability?.(name).mode === "standing"; } catch { return false; }
    });
  }

  private async capHash(name: string): Promise<string | null> {
    try { return await manifestHash(this.config.manifest(CAP_PREFIX + name), CAP_PREFIX + name); } catch { return null; }
  }

  // A list of standing capability names from a client: the known ones, each once, sorted. Unknown names are dropped
  // (a client may know a capability the manifest has taken out).
  private standingList(value: unknown): string[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw new HttpError(400, "capabilities_invalid", "capabilities must be a list of names");
    const known = this.standingNames();
    return [...new Set(value.map(String))].filter((name) => known.includes(name)).sort().slice(0, MAX_CHOICES);
  }

  // The standing capabilities an environment holds: approved, inside their window, unchanged since (held), or changed
  // since their approval (changed, carried by no grant until approved again).
  private async envCaps(env: string): Promise<{ held: Record<string, string>; changed: string[] }> {
    const { results } = await this.db.prepare("SELECT cap, cap_hash FROM env_caps WHERE env = ? AND renew_until > ?")
      .bind(env, this.now()).all<{ cap: string; cap_hash: string }>();
    const held: Record<string, string> = {};
    const changed: string[] = [];
    for (const row of results) {
      if ((await this.capHash(row.cap)) === row.cap_hash) held[row.cap] = row.cap_hash;
      else changed.push(row.cap);
    }
    return { held, changed: changed.sort() };
  }

  // A green standing capability (read-only or undone easily) stays held while it is used: each use moves its window to
  // a full renewDays from now, up to GREEN_MAX_MS after the approval, so it never asks again for as long as an
  // environment works with it, and still ends some weeks after anyone last looked. Yellow and red ones keep the window
  // they were approved with.
  private async keepGreen(env: string, names: string[]): Promise<void> {
    const now = this.now();
    for (const name of names) {
      let renewDays: number;
      try {
        if ((this.config.capability?.(name).tier ?? "red") !== "green") continue;
        renewDays = this.config.manifest(CAP_PREFIX + name).renewDays;
      } catch {
        continue;
      }
      await this.db.prepare(
        "UPDATE env_caps SET renew_until = MAX(renew_until, MIN(?, approved_at + ?)) WHERE env = ? AND cap = ? AND renew_until > ?"
      ).bind(now + renewDays * DAY, GREEN_MAX_MS, env, name, now).run();
    }
  }

  // What a grant gives: its manifest, with the standing capabilities in `caps` ({name: hash}) folded in while each is
  // still the one that was approved.
  private async effective(base: Manifest, caps: Record<string, string>): Promise<Manifest> {
    const extras: Manifest[] = [];
    for (const [name, hash] of Object.entries(caps)) {
      if ((await this.capHash(name)) === hash) extras.push(this.config.manifest(CAP_PREFIX + name));
    }
    return mergeManifests(base, extras);
  }

  // The choice an approval signs: which standing capabilities the environment holds from now on, each by its current
  // hash. null when the approver sent none (an older approval app): the environment keeps what it holds.
  private async choice(row: GrantRow, value: unknown): Promise<{ caps: Record<string, string>; digest: string } | null> {
    if (value === undefined || value === null) return null;
    if (row.profile.startsWith(CAP_PREFIX)) throw new HttpError(400, "capabilities_invalid", "A capability's request takes no capabilities");
    if (!Array.isArray(value) || value.length > MAX_CHOICES) throw new HttpError(400, "capabilities_invalid", "capabilities must be a list of names");
    const known = this.standingNames();
    const caps: Record<string, string> = {};
    for (const name of [...new Set(value.map(String))].sort()) {
      const hash = known.includes(name) ? await this.capHash(name) : null;
      if (!hash) throw new HttpError(409, "manifest_changed", `The grant manifest has no standing capability "${name.slice(0, 41)}" (any more)`);
      caps[name] = hash;
    }
    return { caps, digest: await sha256b64(Object.entries(caps).map(([name, hash]) => `${name}=${hash}`).join("\n")) };
  }

  // What the passkey signs for an approval: the request, and the choice when there is one.
  private signed(row: GrantRow, choice: { digest: string } | null) {
    return choice ? { ...row, manifest_hash: `${row.manifest_hash}\ncapabilities:${choice.digest}` } : row;
  }

  // ---- people (people.ts) ----

  private get members(): string[] {
    return membersOf(this.config.approvers);
  }

  private isMember(person: string | null | undefined): person is string {
    return Boolean(person) && roleOf(this.config.approvers, person) === "member";
  }

  // Who must approve a request: "member" (its own person is enough) or "owner". The highest of everything it would
  // give: red, spending and any profile not opened to members are the owners'. The manifest decides, not the asker; what
  // the asker declares (spend) can only raise it.
  private needs(row: GrantRow, caps: string[] = []): "member" | "owner" {
    const red = (name: string) => !["green", "yellow"].includes(this.capabilityView(name).tier ?? "red");
    if (row.spend) return "owner";
    if (row.profile.startsWith(CAP_PREFIX)) return red(row.profile.slice(CAP_PREFIX.length)) ? "owner" : "member";
    return !(this.config.memberProfiles ?? []).includes(row.profile) || caps.some(red) ? "owner" : "member";
  }

  // A stranger's request nobody has claimed: the first person to sign for it makes the environment theirs.
  private unclaimed(row: GrantRow): boolean {
    return Boolean(row.anonymous) && !row.enrolled && !row.person;
  }

  // Refuses what a member may not do to a request. An owner may do anything but confirm.
  private permit(approver: Approver, action: Action, row: GrantRow, caps: string[]): void {
    if (approver.role !== "member") {
      if (action === "confirm") throw new HttpError(409, "confirm_not_needed", "An owner approves this request; there is nothing to confirm");
      return;
    }
    if (row.person !== approver.person && !this.unclaimed(row)) throw new HttpError(403, "not_yours", "This environment is not yours; its own person or an owner decides");
    const needs = this.needs(row, caps);
    if (action === "approve" && needs === "owner") throw new HttpError(403, "needs_owner", "An owner has to approve this; confirm it, and it goes to them");
    if (action === "confirm" && needs === "member") throw new HttpError(409, "confirm_not_needed", "You can approve this yourself");
  }

  private async envPerson(env: string): Promise<string | null> {
    return (await this.db.prepare("SELECT person FROM env_owners WHERE env = ?").bind(env).first<{ person: string }>())?.person ?? null;
  }

  // Ends the environments of people who are no longer configured. Run by the schedule; until then they renew nothing
  // (create()). Without any approver the configuration is broken rather than empty, so nothing is ended.
  async revokeGone(): Promise<string[]> {
    if (!this.config.approvers.length) return [];
    const { results } = await this.db.prepare("SELECT env, person FROM env_owners").all<{ env: string; person: string }>();
    const gone = results.filter((row) => roleOf(this.config.approvers, row.person) === null);
    for (const row of gone) await this.revoke(row.env, `person-removed:${row.person}`);
    return gone.map((row) => row.env);
  }

  view(row: GrantRow) {
    const parts = row.parts ? JSON.parse(row.parts) : {};
    const now = this.now();
    return {
      id: row.id,
      env: row.env,
      profile: row.profile || null,
      capability: row.profile.startsWith(CAP_PREFIX) ? this.capabilityView(row.profile.slice(CAP_PREFIX.length)) : null,
      enrolled: Boolean(row.enrolled),
      anonymous: Boolean(row.anonymous),
      requestedEnv: row.requested_env,
      status: row.status === "issued" && (row.expires_at ?? 0) <= now ? "expired" : row.status,
      note: row.note,
      // What the asking agent wrote: why it needs this, and whose environment it is (a label, not proof).
      why: row.why ?? null,
      account: row.account ?? null,
      // What it calls its task, and what it says it will spend and where (its own word, not a cap).
      title: row.title ?? null,
      spend: row.spend ? JSON.parse(row.spend) as Spend : null,
      requestedFrom: row.requested_from,
      createdAt: iso(row.created_at),
      // Only where there are members: whose request it is, who must approve it (before any ticked red capability,
      // which always makes it an owner's), and whether its member has confirmed it.
      ...(this.members.length ? {
        approval: { person: row.person ?? null, needs: this.needs(row), confirmedBy: row.confirmed_by ?? null, confirmedAt: iso(row.confirmed_at) }
      } : {}),
      manifestHash: row.manifest_hash,
      renewedFrom: row.renewed_from,
      approvedBy: row.approved_by,
      approvedAt: iso(row.approved_at),
      renewUntil: iso(row.renew_until),
      issuedAt: iso(row.issued_at),
      expiresAt: iso(row.expires_at),
      gateway: parts.gateway ?? null,
      jwt: parts.jwt ?? null,
      cloudflare: parts.cloudflare ?? null,
      tailscale: parts.tailscale ?? null,
      seal: parts.seal ?? null,
      // The standing capabilities folded into this grant, and the ones the environment held that changed since
      // their approval (left out until approved again).
      capabilities: parts.capabilities ?? null,
      wantedCapabilities: row.wanted_caps ? JSON.parse(row.wanted_caps) : [],
      envKey: row.env_key,
      notified: row.notified,
      endedAt: iso(row.ended_at),
      endedBy: row.ended_by,
      approveUrl: this.config.approveUrl ?? null
    };
  }

  // The requester's view adds the check code: it is never on the approval page, so approving means typing it.
  requesterView(row: GrantRow) {
    return { ...this.view(row), code: row.code };
  }

  // A request that nobody approved in time lapses, so it cannot wait for a tired approver: a stranger's after half an
  // hour, a known environment's after a day (its session asks again when it is still there). So does a renewal that
  // was approved by itself and never collected, which would otherwise count as a live grant for the whole window.
  private async lapse(): Promise<void> {
    const now = this.now();
    await this.db.batch([
      this.db.prepare(
        `UPDATE grants SET status = 'lapsed', ended_at = ?, ended_by = 'timeout'
         WHERE status = 'pending' AND ((anonymous = 1 AND enrolled = 0 AND confirmed_at IS NULL AND created_at <= ?) OR ((anonymous = 0 OR enrolled = 1 OR confirmed_at IS NOT NULL) AND created_at <= ?))`
      ).bind(now, now - this.anonymousTtlMs, now - this.knownTtlMs),
      this.db.prepare(
        "UPDATE grants SET status = 'lapsed', ended_at = ?, ended_by = 'unclaimed' WHERE status = 'approved' AND renewed_from IS NOT NULL AND approved_at <= ?"
      ).bind(now, now - UNCLAIMED_TTL_MS)
    ]);
  }

  private alert(alert: Alert): Promise<string> {
    return sendAlert({ db: this.db, mailer: this.config.mailer ?? null, kinds: this.config.alerts, alert, now: this.now(), fetchImpl: this.fetchImpl });
  }

  // Grants of an environment that are live or about to be: collected and not expired, or approved and not collected.
  private async liveGrants(env: string): Promise<number> {
    const row = await this.db.prepare(
      "SELECT COUNT(*) AS n FROM grants WHERE env = ? AND (status = 'approved' OR (status = 'issued' AND expires_at > ?))"
    ).bind(env, this.now()).first<{ n: number }>();
    return row?.n ?? 0;
  }

  private async row(id: string): Promise<GrantRow> {
    if (!GRANT_ID.test(id)) throw new HttpError(404, "grant_not_found", "No such grant");
    await this.lapse();
    const row = await this.db.prepare("SELECT * FROM grants WHERE id = ?").bind(id).first<GrantRow>();
    if (!row) throw new HttpError(404, "grant_not_found", "No such grant");
    return row;
  }

  // The live grant a grant token belongs to.
  async grantFor(token: string): Promise<GrantRow | null> {
    if (!token) return null;
    return this.db.prepare("SELECT * FROM grants WHERE token_hash = ? AND status = 'issued' AND expires_at > ?")
      .bind(await sha256b64(token), this.now()).first<GrantRow>();
  }

  private async envForKey(key: string): Promise<{ env: string; profile: string } | null> {
    if (!key) return null;
    return this.db.prepare("SELECT env, profile FROM env_keys WHERE key_hash = ?").bind(await sha256b64(key)).first<{ env: string; profile: string }>();
  }

  // Uses up an enrolment code: null when it is unknown, used or expired. `profile` is the one it was made for, if any.
  // The agent a WAG access token names (wag.ts), for the resource this request is made to: the MCP server for
  // {base}/mcp, the API for everything else. Null without one; a token that does not verify is refused, so the agent's
  // platform fetches a new one (401 invalid_token).
  // The account label: the one asked with, else, for an agent, the platform that vouches for it.
  private accountOf(value: unknown, wag: { registration: string } | null): string | null {
    return accountLabel(value) ?? (wag ? accountLabel(`wag-${wag.registration}`) : null);
  }

  async wagCaller(request: Request): Promise<{ env: string; registration: string; nickname: string | null } | null> {
    const token = accessToken(request);
    if (!token) return null;
    const wag = this.config.wag;
    const audience = wag ? (new URL(request.url).pathname.endsWith("/mcp") ? wag.mcp : wag.api) : "";
    const claims = wag ? await readAccessToken(wag.secret, token, audience, this.now()) : null;
    if (!claims) throw new HttpError(401, "invalid_token", "This access token is invalid or expired; exchange a new workload authorization grant at /oauth/token");
    return { env: claims.env, registration: claims.reg, nickname: claims.nick ?? null };
  }

  private async takeEnrollCode(code: string, grantId: string): Promise<{ profile: string | null; person: string | null } | null> {
    const now = this.now();
    return this.db.prepare(
      "UPDATE enroll_codes SET used_at = ?, used_by = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING profile, person"
    ).bind(now, grantId, await sha256b64(code), now).first<{ profile: string | null; person: string | null }>();
  }

  // A name no environment holds: the requested one, else with -2, -3, ... (the agents that ask pick the names, and two
  // environments often pick the same one).
  private async freeEnvName(env: string): Promise<string> {
    const { results } = await this.db.prepare(
      "SELECT env FROM env_keys UNION SELECT env FROM grants WHERE status IN ('pending', 'approved') OR (status = 'issued' AND renew_until > ?)"
    ).bind(this.now()).all<{ env: string }>();
    const taken = new Set(results.map((row) => row.env));
    if (!taken.has(env)) return env;
    for (let i = 2; i < 1000; i++) {
      const name = `${env.slice(0, 58)}-${i}`;
      if (!taken.has(name)) return name;
    }
    throw new HttpError(409, "env_names_exhausted", "No free environment name");
  }

  async create(request: Request, body: { env?: unknown; note?: unknown; profile?: unknown; capability?: unknown; capabilities?: unknown; why?: unknown; account?: unknown; title?: unknown; spend?: unknown }): Promise<{ grant: ReturnType<Issuer["requesterView"]>; claim: string }> {
    const presentedKey = request.headers.get("x-cloud-env-key") ?? "";
    const keyRow = await this.envForKey(presentedKey);
    // An agent with a workload authorization grant is its own environment, whatever name it asks for.
    const wag = keyRow ? null : await this.wagCaller(request);
    const requestedEnv = wag ? wag.env : normalizeEnvName(body?.env);
    const note = String(body?.note ?? "").replace(/[\r\n]+/g, " ").slice(0, 200) || (wag?.nickname ? `agent: ${wag.nickname}` : "");
    const why = whyText(body?.why);
    const title = titleText(body?.title);
    const spend = spendOf(body?.spend);
    const asked = body?.profile === undefined || body?.profile === null || body?.profile === "" ? null : String(body.profile);
    if (asked !== null && !(PROFILE_NAME.test(asked) && (this.config.profiles?.() ?? []).includes(asked))) {
      throw new HttpError(400, "unknown_profile", "The grant manifest has no such profile");
    }
    // The environment key names the environment, not the name asked for. Without one (and without a current grant
    // token of this very environment, or a WAG access token) the request is anonymous: a new environment, or anyone on
    // the internet. A name another environment holds is then changed to a free one.
    const keyEnv = keyRow?.env ?? null;
    const wagEnv = wag?.env ?? null;
    const wagRow = wagEnv ? await this.db.prepare("SELECT profile, wag FROM env_keys WHERE env = ?").bind(wagEnv).first<{ profile: string; wag: number }>() : null;
    const token = keyEnv ? "" : grantToken(request);
    const tokenGrant = token ? await this.grantFor(token) : null;
    const anonymous = !keyEnv && !wagEnv && tokenGrant?.env !== requestedEnv;
    // An agent's name is the agent's: nobody else starts an environment under one (an enrolment code does not either).
    if (anonymous && requestedEnv.startsWith(AGENT_ENV_PREFIX)) {
      throw new HttpError(400, "env_name_reserved", "Names that start with wag- are reserved for agents with a workload authorization grant");
    }
    // A capability (manifest.ts): a grant of its own next to the environment's, asked for by an environment that is
    // already known: its key, or a live grant token of it. Never by a stranger, so a capability never names a new one.
    const capName = body?.capability === undefined || body?.capability === null || body?.capability === "" ? null : String(body.capability);
    let capMode: CapabilityMode = "once";
    if (capName !== null) {
      if (!(CAPABILITY_NAME.test(capName) && (this.config.capabilities?.() ?? []).includes(capName))) {
        throw new HttpError(400, "unknown_capability", "The grant manifest has no such capability");
      }
      if (asked !== null) throw new HttpError(400, "capability_and_profile", "Ask for a profile or a capability, not both");
      if (anonymous) throw new HttpError(403, "capability_needs_grant", "Ask for a capability with this environment's key or a live grant token of it");
      capMode = this.config.capability?.(capName).mode ?? "once";
    }
    const env = keyEnv ?? wagEnv ?? (anonymous ? await this.freeEnvName(requestedEnv) : requestedEnv);
    // The standing capabilities the session would like, ticked for it on the approval page. They grant nothing here.
    const wanted = capName === null ? this.standingList(body?.capabilities) : [];
    const id = `cg-${randomHex(10)}`;
    // A new environment may come with an enrolment code its owner made on the approval page: its request then waits
    // with the known environments (it is mailed, and the strangers' queue cannot crowd it out). The code is used up
    // by the first request that presents it; it approves nothing by itself.
    const enrollCode = anonymous ? request.headers.get("x-cloud-enroll-code") ?? "" : "";
    let enrolled: { profile: string | null; person: string | null } | null = null;
    if (enrollCode) {
      enrolled = await this.takeEnrollCode(enrollCode, id);
      if (!enrolled) throw new HttpError(403, "enroll_code_invalid", "This enrolment code is unknown, used or expired; ask the owner for a new one");
      if (enrolled.profile !== null && asked !== null && asked !== enrolled.profile) {
        throw new HttpError(403, "enroll_code_invalid", "This enrolment code was made for another profile");
      }
    } else if (anonymous && this.config.anonymousRequests === false) {
      throw new HttpError(403, "enroll_code_required", "New environments need an enrolment code from the owner (the approval page makes one)");
    }
    // The profile: the one asked for, else the one this environment was approved for, else the manifest itself. An
    // environment approved for one profile that asks for another waits for a new approval.
    const profile = capName !== null ? CAP_PREFIX + capName
      : asked ?? enrolled?.profile ?? keyRow?.profile ?? wagRow?.profile ?? (!anonymous && tokenGrant && !tokenGrant.profile.startsWith(CAP_PREFIX) ? tokenGrant.profile : "") ?? "";
    const manifest = this.manifest(profile);
    const hash = await manifestHash(manifest, profile);
    const now = this.now();
    const claim = randomB64(32);
    const code = grantCode();
    const claimHash = await sha256b64(claim);
    const from = (request.headers.get("cf-connecting-ip") ?? "").slice(0, 80);
    const origin = originOf(from);
    // An environment under an agent's name that was approved for something else (one from before these names were
    // reserved) is nobody's from now on. The agent is never put into it: what was approved there was approved for
    // whoever asked then, with a key the agent does not hold. And its key and its grant tokens get nothing more from
    // it, whatever was approved under the name since. The owner hears of it and revokes that environment; the agent
    // then asks as a new one.
    if (!anonymous && env.startsWith(AGENT_ENV_PREFIX)) {
      const held = wagRow ?? await this.db.prepare("SELECT wag FROM env_keys WHERE env = ?").bind(env).first<{ wag: number }>();
      if (wagEnv ? held && !held.wag : keyEnv || !held?.wag) {
        await this.alert({ kind: "agent_name_taken", key: env, rows: [["Environment", env], ...(wag ? [["Agent", wag.registration] as [string, string]] : []), ["From", from]] });
        throw new HttpError(409, "env_not_agents", wagEnv
          ? "An environment of this agent's name was approved without a workload authorization grant; its owner has to revoke it before the agent can ask"
          : "This name belongs to an agent with a workload authorization grant; this environment was approved another way and gets nothing more until its owner revokes it");
      }
    }
    // A live grant token of an agent's environment is the agent's too (every grant of such an environment came with
    // its platform's grant): its request stays an agent's, so approving it keeps the environment the agent's.
    const tokenAgent = !keyEnv && !wagEnv && !anonymous
      && Boolean(await this.db.prepare("SELECT 1 AS k FROM env_keys WHERE env = ? AND wag = 1").bind(env).first());
    const requested = env !== requestedEnv ? requestedEnv : null;
    const account = this.accountOf(body?.account, wag);
    const done = async () => ({ grant: this.requesterView(await this.row(id)), claim });
    await this.lapse();

    // Whose environment it is. One of a person no longer configured renews nothing by itself: an owner decides.
    const envPerson = anonymous ? null : await this.envPerson(env);
    const asker = enrolled?.person ?? envPerson;
    const gone = roleOf(this.config.approvers, asker) === null;
    const person = gone ? null : asker;
    // A member's request that declares spending is an owner's to decide (needs()): what was approved before does not
    // answer it.
    const ownerDecides = spend !== null && this.isMember(person);

    // Approved by itself (the two cases below) only while the environment holds fewer live grants than its limit: a
    // loop, or a stolen credential, cannot mint without end. The count is part of each statement, so requests sent at
    // the same moment cannot all slip under it.
    const liveLimit = "(SELECT COUNT(*) FROM grants g WHERE g.env = ? AND (g.status = 'approved' OR (g.status = 'issued' AND g.expires_at > ?))) < ?";
    const tooManyLive = async () => {
      if ((await this.liveGrants(env)) < this.maxLiveGrants) return;
      await this.alert({ kind: "limit_reached", key: env, rows: [["Environment", env], ["Limit", `${this.maxLiveGrants} live grants`], ["From", from]] });
      throw new HttpError(429, "too_many_live_grants", "This environment holds too many live grants; wait for some to expire");
    };

    // A standing capability this environment was approved for: approved again by itself inside its window, while the
    // capability's manifest is the approved one (a new container asks once, like for its grant).
    // The environment's key, or an agent's workload authorization grant, asks as often as it likes. A grant token
    // proves less (it is what a running container holds): the environment's own grant gives each
    // capability once while that one is live, and a second ask is refused loudly, like a second renewal below. A
    // capability grant's token gives none here: it renews its own capability, once, below.
    const byToken = !keyEnv && !wagEnv;
    if (capName !== null && !gone && !ownerDecides && !(byToken && tokenGrant!.profile.startsWith(CAP_PREFIX))) {
      const parent = byToken ? `cap:${tokenGrant!.id}` : "env-cap";
      const { meta } = await this.db.prepare(
        `INSERT INTO grants (id, env, requested_env, note, status, anonymous, manifest_hash, claim_hash, code, requested_from, created_at,
           env_key, renewed_from, approved_by, approved_at, renew_until, profile)
         SELECT ?, ?, NULL, ?, 'approved', 0, ?, ?, ?, ?, ?, NULL, ?, c.approved_by, ?, c.renew_until, ?
         FROM env_caps c WHERE c.env = ? AND c.cap = ? AND c.cap_hash = ? AND c.renew_until > ?
           AND (? = 0 OR NOT EXISTS (SELECT 1 FROM grants g WHERE g.renewed_from = ? AND g.profile = ? AND (g.status = 'approved' OR (g.status = 'issued' AND g.expires_at > ?))))
           AND ${liveLimit}`
      ).bind(id, env, note, hash, claimHash, code, from, now, parent, now, profile, env, capName, hash, now,
        byToken ? 1 : 0, parent, profile, now, env, now, this.maxLiveGrants).run();
      if (meta.changes === 1) return done();
      const given = byToken ? await this.db.prepare(
        "SELECT id FROM grants WHERE renewed_from = ? AND profile = ? AND (status = 'approved' OR (status = 'issued' AND expires_at > ?)) LIMIT 1"
      ).bind(parent, profile, now).first<{ id: string }>() : null;
      if (given) {
        console.log(JSON.stringify({ event: "capability_refused", grant: tokenGrant!.id, env, capability: capName, givenBy: given.id, from }));
        await this.alert({ kind: "renewal_refused", key: env, rows: [["Environment", env], ["Grant", tokenGrant!.id], ["Capability", capName], ["Given by", given.id], ["From", from]] });
        throw new HttpError(409, "capability_already_given", "This grant's token already got this capability; use that grant, or ask with the environment key");
      }
      await tooManyLive();
    }
    // A new container of an approved environment: its key, inside the approved window, same manifest.
    if (keyEnv && capName === null && !gone && !ownerDecides) {
      const { meta } = await this.db.prepare(
        `INSERT INTO grants (id, env, requested_env, note, status, anonymous, manifest_hash, claim_hash, code, requested_from, created_at,
           env_key, renewed_from, approved_by, approved_at, renew_until, profile)
         SELECT ?, ?, ?, ?, 'approved', 0, ?, ?, ?, ?, ?, 'presented', 'env-key', k.approved_by, ?, k.renew_until, k.profile
         FROM env_keys k WHERE k.env = ? AND k.key_hash = ? AND k.manifest_hash = ? AND k.profile = ? AND k.renew_until > ? AND ${liveLimit}`
      ).bind(id, env, requested, note, hash, claimHash, code, from, now, now, env, await sha256b64(presentedKey), hash, profile, now, env, now, this.maxLiveGrants).run();
      if (meta.changes === 1) return done();
      await tooManyLive();
    }
    // An agent with a workload authorization grant: like the environment key, inside the approved window, same
    // manifest. Its platform vouches for who it is; the owner's approval of that environment is what grants.
    if (wagEnv && capName === null && !gone && !ownerDecides) {
      const { meta } = await this.db.prepare(
        `INSERT INTO grants (id, env, requested_env, note, status, anonymous, manifest_hash, claim_hash, code, requested_from, created_at,
           env_key, renewed_from, approved_by, approved_at, renew_until, profile, account)
         SELECT ?, ?, NULL, ?, 'approved', 0, ?, ?, ?, ?, ?, 'wag', 'wag', k.approved_by, ?, k.renew_until, k.profile, ?
         FROM env_keys k WHERE k.env = ? AND k.wag = 1 AND k.manifest_hash = ? AND k.profile = ? AND k.renew_until > ? AND ${liveLimit}`
      ).bind(id, env, note, hash, claimHash, code, from, now, now, account, env, hash, profile, now, env, now, this.maxLiveGrants).run();
      if (meta.changes === 1) return done();
      await tooManyLive();
    }
    // A running container: the current grant's token, same environment and manifest, inside the approved window.
    // One renewal per grant: the container that holds a grant renews it once, shortly before it expires. A second
    // renewal of the same grant means its token is in use somewhere else too (or a retry), and is refused loudly.
    // A capability for this grant only ("once") is never renewed.
    // A standing capability renews only while the environment still holds it (env_caps): the owner may have unticked it
    // on the approval page, or approved the environment again without it.
    if (tokenGrant && !anonymous && !gone && !ownerDecides && !(capName !== null && capMode === "once")) {
      const { meta } = await this.db.prepare(
        `INSERT INTO grants (id, env, requested_env, note, status, anonymous, manifest_hash, claim_hash, code, requested_from, created_at,
           env_key, renewed_from, approved_by, approved_at, renew_until, profile)
         SELECT ?, ?, NULL, ?, 'approved', 0, ?, ?, ?, ?, ?, NULL, p.id, p.approved_by, ?, p.renew_until, p.profile
         FROM grants p WHERE p.id = ? AND p.status = 'issued' AND p.expires_at > ? AND p.env = ? AND p.manifest_hash = ? AND p.profile = ? AND p.renew_until > ?
           AND NOT EXISTS (SELECT 1 FROM grants c WHERE c.renewed_from = p.id AND c.status IN ('approved', 'issued'))
           AND (? IS NULL OR EXISTS (SELECT 1 FROM env_caps e WHERE e.env = p.env AND e.cap = ? AND e.cap_hash = ? AND e.renew_until > ?))
           AND ${liveLimit}`
      ).bind(id, env, note, hash, claimHash, code, from, now, now, tokenGrant.id, now, env, hash, profile, now,
        capName, capName, hash, now, env, now, this.maxLiveGrants).run();
      if (meta.changes === 1) return done();
      const renewed = await this.db.prepare("SELECT id FROM grants WHERE renewed_from = ? AND status IN ('approved', 'issued') LIMIT 1")
        .bind(tokenGrant.id).first<{ id: string }>();
      if (renewed) {
        console.log(JSON.stringify({ event: "renewal_refused", grant: tokenGrant.id, env, renewedBy: renewed.id, from }));
        await this.alert({ kind: "renewal_refused", key: env, rows: [["Environment", env], ["Grant", tokenGrant.id], ["Renewed by", renewed.id], ["From", from]] });
        throw new HttpError(409, "already_renewed", "This grant was already renewed with its token; use the renewed grant, or the environment key");
      }
      await tooManyLive();
    }

    // Everything else waits for an approval. Strangers have their own, tighter limits, so they cannot crowd out
    // the environments approved before; a known environment has its own share of the queue, so one environment
    // (every new container of it asks once when the manifest changes) cannot crowd out the others.
    const counts = await this.db.prepare(
      `SELECT
         SUM(CASE WHEN status = 'pending' AND (anonymous = 0 OR enrolled = 1) THEN 1 ELSE 0 END) AS known,
         SUM(CASE WHEN status = 'pending' AND anonymous = 0 AND env = ? THEN 1 ELSE 0 END) AS same_env,
         SUM(CASE WHEN status = 'pending' AND anonymous = 0 AND env = ? AND profile = ? AND notified IN ('sent', 'pushed') THEN 1 ELSE 0 END) AS same_env_mailed,
         SUM(CASE WHEN status = 'pending' AND anonymous = 1 AND enrolled = 0 THEN 1 ELSE 0 END) AS strangers,
         SUM(CASE WHEN status = 'pending' AND anonymous = 1 AND enrolled = 0 AND COALESCE(origin, requested_from) = ? THEN 1 ELSE 0 END) AS same_origin,
         SUM(CASE WHEN anonymous = 1 AND enrolled = 0 AND created_at > ? THEN 1 ELSE 0 END) AS last_hour
       FROM grants WHERE status = 'pending' OR created_at > ?`
    ).bind(env, env, profile, origin, now - HOUR, now - HOUR).first<{ known: number; same_env: number; same_env_mailed: number; strangers: number; same_origin: number; last_hour: number }>();
    const stranger = anonymous && !enrolled;
    const full = stranger
      ? (counts?.strangers ?? 0) >= MAX_ANONYMOUS_PENDING || (counts?.last_hour ?? 0) >= ANONYMOUS_PER_HOUR
        || (counts?.same_origin ?? 0) >= MAX_ANONYMOUS_PER_ORIGIN
      : (counts?.known ?? 0) >= MAX_PENDING || (counts?.same_env ?? 0) >= MAX_PENDING_PER_ENV;
    if (full) {
      if (!stranger) await this.alert({ kind: "limit_reached", key: env, rows: [["Environment", env], ["Limit", `${MAX_PENDING_PER_ENV} waiting requests`], ["From", from]] });
      throw new HttpError(429, "too_many_requests", "Too many grant requests are waiting");
    }
    await this.db.prepare(
      `INSERT INTO grants (id, env, requested_env, note, status, anonymous, manifest_hash, claim_hash, code, requested_from, created_at, env_key, profile, enrolled, wanted_caps, why, account, title, spend, person, origin)
       VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(id, env, requested, note, anonymous ? 1 : 0, hash, claimHash, code, from, now, capName !== null ? null : keyEnv ? "presented" : wagEnv || tokenAgent ? "wag" : null, profile, enrolled ? 1 : 0,
      wanted.length ? JSON.stringify(wanted) : null, why, account, title, spend ? JSON.stringify(spend) : null, person, origin).run();
    // Only an environment approved before mails the owner; a stranger's request waits silently (its session tells the
    // owner the check code). One mail per environment while a mailed request of it still waits: approving that one
    // approves the others that came with the environment key (approve()).
    // A member's request is that member's first: only their phones hear of it, and the owners once it is confirmed.
    const member = this.isMember(person) ? person : null;
    let notified = stranger ? "not_sent_anonymous" : (counts?.same_env_mailed ?? 0) > 0 ? "not_sent_duplicate" : member ? "off" : await sendNotice(this.config.mailer ?? null, {
      id, code, env, note, requestedFrom: from, why, account, title, spend, ...this.capabilityNotice(capName), items: this.noticeItems(profile),
      reason: capName !== null ? `it asks for the capability ${capName}${this.config.capability?.(capName).description ? ` (${this.config.capability!(capName).description})` : ""}`
        : enrolled ? ENROLLED_REASON : keyEnv || wagRow ? "its approval window is over or the manifest changed"
        : wagEnv ? `it is a new agent, vouched for by ${wag!.registration} with a workload authorization grant` : "its grant cannot be renewed without a new approval"
    }, this.config.approveUrl ?? null, this.fetchImpl);
    // Paired devices hear about exactly the requests that are mailed (devices.ts); "pushed" when only the push went out.
    if (this.config.push && !notified.startsWith("not_sent")) {
      const pushed = await this.config.push({ kind: "grant", id, subject: env, detail: this.capabilityHeadline(capName) ?? why ?? note, ...(member ? { to: member } : {}) });
      if (pushed === "sent" && notified !== "sent") notified = "pushed";
    }
    await this.db.prepare("UPDATE grants SET notified = ? WHERE id = ?").bind(notified, id).run();
    console.log(JSON.stringify({ event: "grant_requested", grant: id, env, anonymous, enrolled: Boolean(enrolled), wag: wag?.registration ?? null, profile, notified }));
    return done();
  }

  // Issues an approved grant once, to the holder of its claim. With `partial`, a credential that cannot be minted
  // right now is reported as "failed" and the rest is issued (the holder asks for it again at /mint); without it,
  // a Cloudflare failure fails the claim, which older clients retry.
  async claim(id: string, claim: string, partial = false) {
    let row = await this.row(id);
    if (!claim || !sameString(row.claim_hash, await sha256b64(claim))) {
      throw new HttpError(403, "claim_invalid", "This claim does not match the grant");
    }
    if (row.status === "issued") throw new HttpError(409, "already_issued", "This grant was already collected; ask for a new one");
    if (row.status !== "approved") return this.requesterView(row);
    const now = this.now();
    if (!((row.renew_until ?? 0) > now)) {
      await this.end(id, "approved", "lapsed", "renewal-window");
      throw new HttpError(409, "approval_lapsed", "This approval's renewal window has passed; ask again");
    }
    let manifest: Manifest;
    try {
      manifest = this.manifest(row.profile);
    } catch (err) {
      if (err instanceof HttpError && err.code === "manifest_changed") await this.end(id, "approved", "superseded", "manifest-changed");
      throw err;
    }
    if ((await manifestHash(manifest, row.profile)) !== row.manifest_hash) {
      await this.end(id, "approved", "superseded", "manifest-changed");
      throw new HttpError(409, "manifest_changed", "The grant manifest changed after this request; ask again");
    }
    // The environment's standing capabilities ride along in its own grant (never in a capability's grant).
    const parts: Record<string, unknown> = {};
    let folded: Record<string, string> = {};
    if (!row.profile.startsWith(CAP_PREFIX)) {
      const caps = await this.envCaps(row.env);
      folded = caps.held;
      await this.keepGreen(row.env, Object.keys(folded));
      manifest = await this.effective(manifest, folded);
      if (Object.keys(folded).length || caps.changed.length) parts.capabilities = { held: Object.keys(folded).sort(), changed: caps.changed };
    } else {
      // A capability's own grant, collected: that is a use of it.
      await this.keepGreen(row.env, [row.profile.slice(CAP_PREFIX.length)]);
    }
    const expiresAt = now + manifest.tokenHours * HOUR;
    const exp = Math.floor(expiresAt / 1000);
    const key = this.config.signingKey;
    let gatewayToken: string | null = null;
    let jwt: string | null = null;
    let jwtTokens: Record<string, string> | null = null;
    if (manifest.gateway) {
      if (key) {
        const aud = this.config.gatewayAudience;
        gatewayToken = await signGatewayToken(key, { v: 1, gid: id, env: row.env, exp, p: manifest.gateway.providers, ...(aud ? { aud } : {}), iat: Math.floor(now / 1000), kid: key.kid });
        parts.gateway = { providers: manifest.gateway.providers };
      } else parts.gateway = "not_configured";
    }
    if (manifest.jwt) {
      const jwtKey = this.jwtSigner();
      if (jwtKey) {
        // One JWT per audience: a service that receives its own cannot present it to another. The JWT that names
        // every audience is what clients read before there was one each; a deployment whose clients have moved on
        // switches it off (JWT_COMBINED=false).
        const claims = { iss: this.config.issuer, sub: `cloud:${row.env}`, grant: id, iat: Math.floor(now / 1000), exp };
        jwtTokens = {};
        for (const audience of manifest.jwt.audiences) jwtTokens[audience] = await signJwt(jwtKey, { ...claims, aud: audience });
        if (this.config.combinedJwt !== false) jwt = await signJwt(jwtKey, { ...claims, aud: manifest.jwt.audiences });
        parts.jwt = { audiences: manifest.jwt.audiences };
      } else parts.jwt = "not_configured";
    }
    // Minted at the provider, unless the deployment mints on demand. A Cloudflare failure fails the claim (the grant
    // stays approved, so the client tries again), or with `partial` only leaves the token out: what the issuer signs
    // itself (the gateway token, the JWT) does not wait for Cloudflare. A Tailscale failure only leaves the key out.
    const onDemand = Boolean(this.config.mintOnDemand);
    const cf = this.config.cloudflare ?? null;
    let cloudflare: { id: string; value: string; missing: string[] } | null = null;
    if (manifest.cloudflare.length) {
      if (!cf) parts.cloudflare = "not_configured";
      else if (onDemand) parts.cloudflare = "on_demand";
      else {
        try {
          cloudflare = await mintCloudflareToken({ cf, name: `grant ${row.env} ${id}`, policies: manifest.cloudflare, expiresAt, fetchImpl: this.fetchImpl });
          parts.cloudflare = { tokenId: cloudflare.id, accountId: cf.accountId, missing: cloudflare.missing };
        } catch (err) {
          console.error(`grant ${id}: Cloudflare token failed: ${(err as Error).message}`);
          if (!partial) throw new HttpError(502, "cloudflare_failed", "Could not mint the Cloudflare token; try again");
          parts.cloudflare = "failed";
        }
      }
    }
    let tailscale: { id: string; value: string } | null = null;
    if (manifest.tailscale) {
      const ts = this.config.tailscale ?? null;
      if (ts && onDemand) parts.tailscale = "on_demand";
      else if (ts) {
        try {
          tailscale = await mintTailscaleKey({ ts, tags: manifest.tailscale.tags, expiresAt, now, description: `grant ${row.env}`, fetchImpl: this.fetchImpl });
          parts.tailscale = { keyId: tailscale.id };
        } catch (err) {
          console.error(`grant ${id}: Tailscale key failed: ${(err as Error).message}`);
          parts.tailscale = "failed";
        }
      } else parts.tailscale = "not_configured";
    }
    // Seal keys: the current version of each name, and the previous versions the manifest still lets open old data.
    // `sealKeys` is the current key by name (what clients from before versions read); `seals` says which is which.
    let sealKeys: Record<string, string> | null = null;
    let seals: Record<string, SealKeys> | null = null;
    if (manifest.seal) {
      const root = this.config.sealRoot;
      if (root) {
        const specs = sealSpecs(manifest);
        const epoch = specs.some((spec) => spec.scope === "env") ? await this.sealEpoch(row.env) : 0;
        sealKeys = {};
        seals = {};
        for (const spec of specs) {
          const env = spec.scope === "env" ? { name: row.env, epoch } : undefined;
          const previous = [];
          for (const old of spec.previous) {
            if (Date.parse(old.until) > now) previous.push({ version: old.version, key: await sealKey(root, spec.name, { version: old.version, env }), until: old.until });
          }
          const key = await sealKey(root, spec.name, { version: spec.version, env });
          sealKeys[spec.name] = key;
          seals[spec.name] = { version: spec.version, scope: spec.scope, key, previous };
        }
        parts.seal = {
          names: specs.map((spec) => spec.name),
          keys: specs.map((spec) => ({ name: spec.name, version: spec.version, scope: spec.scope, previous: seals![spec.name].previous.map((old) => old.version) }))
        };
      } else parts.seal = "not_configured";
    }
    const token = `cg_${randomB64(32)}`;
    const mintedNow = [
      ...(cloudflare ? [{ kind: "cloudflare" as const, id: cloudflare.id, accountId: cf!.accountId }] : []),
      ...(tailscale ? [{ kind: "tailscale" as const, id: tailscale.id, accountId: null }] : [])
    ];
    let meta: { changes?: number };
    try {
      ({ meta } = await this.db.prepare(
        `UPDATE grants SET status = 'issued', issued_at = ?, expires_at = ?, token_hash = ?, read_scope = ?, parts = ?, cf_token_id = ?, cf_account_id = ?, ts_key_id = ?, caps = ?
         WHERE id = ? AND status = 'approved' AND renew_until > ?`
      ).bind(now, expiresAt, await sha256b64(token), JSON.stringify(manifest.read.keys), JSON.stringify(parts),
        cloudflare?.id ?? null, cloudflare ? cf!.accountId : null, tailscale?.id ?? null, Object.keys(folded).length ? JSON.stringify(folded) : null, id, now).run());
    } catch (err) {
      // The database failed after the provider minted: nothing records these credentials, so they are taken back
      // here (recorded as orphans when the database answers again, deleted directly when it does not). The sweep's
      // reconciliation finds a Cloudflare token that even this misses.
      await this.discard(mintedNow).catch(() => this.deleteUnrecorded(mintedNow));
      throw err;
    }
    row = await this.row(id);
    if (meta.changes !== 1) {
      // Lost a race: collected or revoked meanwhile. What was minted for this answer is not handed out; it is recorded
      // first, so a failed delete is retried by the sweep.
      await this.discard(mintedNow);
      if (row.status === "issued") throw new HttpError(409, "already_issued", "This grant was already collected; ask for a new one");
      return this.requesterView(row);
    }
    console.log(JSON.stringify({ event: "grant_issued", grant: id, env: row.env, until: iso(expiresAt), gateway: Boolean(gatewayToken), jwt: Boolean(jwt), cloudflare: Boolean(cloudflare), tailscale: Boolean(tailscale), seal: Boolean(sealKeys) }));
    const buckets = manifest.cloudflare.filter((policy) => policy.scope === "r2-bucket").map((policy) => policy.bucket!);
    return {
      ...this.requesterView(row),
      token,
      read: manifest.read,
      gatewayToken,
      gatewayProviders: gatewayToken ? manifest.gateway!.providers : [],
      jwtToken: jwt,
      // One per audience, by audience: what a client should send to that service.
      jwtTokens,
      // The name existing clients read the JWT under (they hand it to a package registry).
      npmToken: jwt,
      cloudflareToken: cloudflare?.value ?? null,
      cloudflareAccountId: cloudflare ? cf!.accountId : null,
      tailscaleAuthKey: tailscale?.value ?? null,
      r2: cloudflare && buckets.length ? await r2Credentials(cf!.accountId, cloudflare, buckets) : null,
      sealKeys,
      seals
    };
  }

  // Mints a credential the grant's claim left out: one that failed then ("failed"), or all of them in a deployment
  // that mints on demand ("on_demand"). With the grant's own token, once per grant and kind; the value is answered
  // once and never stored.
  async mint(request: Request, id: string, kind: "cloudflare" | "tailscale") {
    const grant = await this.grantFor(grantToken(request));
    if (!grant || grant.id !== id) throw new HttpError(401, "grant_token_required", "Send this grant's live token");
    const state = (grant.parts ? JSON.parse(grant.parts) : {})[kind];
    if (state !== "failed" && state !== "on_demand") {
      throw new HttpError(409, "nothing_to_mint", state && typeof state === "object" ? "This grant already has that credential" : "This grant has no such credential to mint");
    }
    const base = this.manifest(grant.profile);
    if ((await manifestHash(base, grant.profile)) !== grant.manifest_hash) {
      throw new HttpError(409, "manifest_changed", "The grant manifest changed after this grant was issued; ask for a new grant");
    }
    const manifest = await this.effective(base, grant.caps ? JSON.parse(grant.caps) : {});
    const expiresAt = grant.expires_at!;
    const now = this.now();
    if (kind === "cloudflare") {
      const cf = this.config.cloudflare ?? null;
      if (!cf || !manifest.cloudflare.length) throw new HttpError(409, "nothing_to_mint", "This grant has no such credential to mint");
      let minted: { id: string; value: string; missing: string[] };
      try {
        minted = await mintCloudflareToken({ cf, name: `grant ${grant.env} ${id}`, policies: manifest.cloudflare, expiresAt, fetchImpl: this.fetchImpl });
      } catch (err) {
        console.error(`grant ${id}: Cloudflare token failed: ${(err as Error).message}`);
        throw new HttpError(502, "cloudflare_failed", "Could not mint the Cloudflare token; try again");
      }
      const orphan = [{ kind: "cloudflare" as const, id: minted.id, accountId: cf.accountId }];
      let changes: number | undefined;
      try {
        ({ meta: { changes } } = await this.db.prepare(
          `UPDATE grants SET cf_token_id = ?, cf_account_id = ?, parts = json_set(parts, '$.cloudflare', json(?))
           WHERE id = ? AND status = 'issued' AND expires_at > ? AND cf_token_id IS NULL`
        ).bind(minted.id, cf.accountId, JSON.stringify({ tokenId: minted.id, accountId: cf.accountId, missing: minted.missing }), id, now).run());
      } catch (err) {
        await this.discard(orphan).catch(() => this.deleteUnrecorded(orphan));
        throw err;
      }
      if (changes !== 1) {
        await this.discard(orphan);
        throw new HttpError(409, "nothing_to_mint", "This grant already has that credential, or has ended");
      }
      console.log(JSON.stringify({ event: "grant_minted", grant: id, env: grant.env, kind }));
      const buckets = manifest.cloudflare.filter((policy) => policy.scope === "r2-bucket").map((policy) => policy.bucket!);
      return {
        cloudflareToken: minted.value,
        cloudflareAccountId: cf.accountId,
        missing: minted.missing,
        r2: buckets.length ? await r2Credentials(cf.accountId, minted, buckets) : null
      };
    }
    const ts = this.config.tailscale ?? null;
    if (!ts || !manifest.tailscale) throw new HttpError(409, "nothing_to_mint", "This grant has no such credential to mint");
    let key: { id: string; value: string };
    try {
      key = await mintTailscaleKey({ ts, tags: manifest.tailscale.tags, expiresAt, now, description: `grant ${grant.env}`, fetchImpl: this.fetchImpl });
    } catch (err) {
      console.error(`grant ${id}: Tailscale key failed: ${(err as Error).message}`);
      throw new HttpError(502, "tailscale_failed", "Could not mint the Tailscale key; try again");
    }
    const orphan = [{ kind: "tailscale" as const, id: key.id, accountId: null }];
    let changes: number | undefined;
    try {
      ({ meta: { changes } } = await this.db.prepare(
        `UPDATE grants SET ts_key_id = ?, parts = json_set(parts, '$.tailscale', json(?))
         WHERE id = ? AND status = 'issued' AND expires_at > ? AND ts_key_id IS NULL`
      ).bind(key.id, JSON.stringify({ keyId: key.id }), id, now).run());
    } catch (err) {
      await this.discard(orphan).catch(() => this.deleteUnrecorded(orphan));
      throw err;
    }
    if (changes !== 1) {
      await this.discard(orphan);
      throw new HttpError(409, "nothing_to_mint", "This grant already has that credential, or has ended");
    }
    console.log(JSON.stringify({ event: "grant_minted", grant: id, env: grant.env, kind }));
    return { tailscaleAuthKey: key.value };
  }

  // The environment's seal epoch: how many times it was revoked. Part of its own (scope "env") seal keys.
  private async sealEpoch(env: string): Promise<number> {
    const row = await this.db.prepare("SELECT epoch FROM seal_epochs WHERE env = ?").bind(env).first<{ epoch: number }>();
    return row?.epoch ?? 0;
  }

  private async end(id: string, from: string, to: string, by: string): Promise<void> {
    await this.db.prepare("UPDATE grants SET status = ?, ended_at = ?, ended_by = ? WHERE id = ? AND status = ?")
      .bind(to, this.now(), by, id, from).run();
  }

  // Approving needs the check code the requesting session printed. Wrong codes are counted and never close the
  // request: a grant id is no secret, so closing would let anyone end a request that waits. Guessing is throttled per
  // place (index.ts), a code is one of 31^8, and a right guess shows the request and no more: approving takes a passkey.
  private async requireCode(row: GrantRow, code: unknown): Promise<void> {
    const given = normalizeCode(code);
    if (given && sameString(normalizeCode(row.code), given)) return;
    // Counted in the statement itself (SQLite reads the row's old value on the right-hand sides), so wrong guesses
    // sent at the same moment each count, instead of all writing "one more than the row I read".
    const counted = await this.db.prepare("UPDATE grants SET code_failures = code_failures + 1 WHERE id = ? AND status = 'pending' RETURNING code_failures")
      .bind(row.id).first<{ code_failures: number }>();
    if (counted?.code_failures === CODE_TRIES) console.log(JSON.stringify({ event: "check_code_guesses", grant: row.id, env: row.env }));
    throw new HttpError(403, "check_code_mismatch", "That is not the check code this request's session shows");
  }

  // The asking agent explains a request that waits, with the request's claim (only its own session holds it): why it
  // needs this. A request that was mailed without a reason is mailed (and pushed) once more, now with it.
  async explain(id: string, claim: string, body: { why?: unknown }) {
    const row = await this.row(id);
    if (!claim || !sameString(row.claim_hash, await sha256b64(claim))) throw new HttpError(403, "claim_invalid", "This claim does not match the grant");
    if (row.status !== "pending") throw new HttpError(409, "grant_not_pending", `This grant is already ${row.status}`);
    // What a member confirmed is what an owner reads: the reason stays as it was then.
    if (row.confirmed_at) throw new HttpError(409, "already_confirmed", "This request was already confirmed and waits for an owner");
    const why = whyText(body?.why);
    if (!why) throw new HttpError(400, "why_required", "Say why this environment needs the grant");
    // Only the call that gives the first reason may mail again: the conditional update decides it atomically, so two
    // calls at once cannot both send. A later reason only replaces the text the page and the app show.
    const first = await this.db.prepare("UPDATE grants SET why = ? WHERE id = ? AND status = 'pending' AND confirmed_at IS NULL AND why IS NULL RETURNING id")
      .bind(why, id).first<{ id: string }>();
    if (!first) {
      const { meta } = await this.db.prepare("UPDATE grants SET why = ? WHERE id = ? AND status = 'pending' AND confirmed_at IS NULL").bind(why, id).run();
      // Confirmed or decided since the row was read above.
      if (meta.changes !== 1) {
        const now = await this.row(id);
        if (now.status !== "pending") throw new HttpError(409, "grant_not_pending", `This grant is already ${now.status}`);
        throw new HttpError(409, "already_confirmed", "This request was already confirmed and waits for an owner");
      }
    }
    const mailed = Boolean(first) && (row.notified === "sent" || row.notified === "pushed");
    if (mailed) {
      const capName = row.profile.startsWith(CAP_PREFIX) ? row.profile.slice(CAP_PREFIX.length) : null;
      let described: string | undefined;
      try { described = capName !== null ? this.config.capability?.(capName).description : undefined; } catch { described = undefined; }
      const member = this.isMember(row.person) ? row.person : null;
      let notified = member ? "off" : await sendNotice(this.config.mailer ?? null, {
        id, code: row.code, env: row.env, note: row.note, requestedFrom: row.requested_from, why, account: row.account ?? null, title: row.title ?? null, spend: row.spend ? JSON.parse(row.spend) as Spend : null, again: true,
        items: this.noticeItems(row.profile),
        ...this.capabilityNotice(capName),
        reason: capName !== null ? `it asks for the capability ${capName}${described ? ` (${described})` : ""}`
          : row.enrolled ? ENROLLED_REASON : row.env_key ? "its approval window is over or the manifest changed" : "its grant cannot be renewed without a new approval"
      }, this.config.approveUrl ?? null, this.fetchImpl);
      if (this.config.push) {
        const pushed = await this.config.push({ kind: "grant", id, subject: row.env, detail: this.capabilityHeadline(capName) ?? why, ...(member ? { to: member } : {}) });
        if (pushed === "sent" && notified !== "sent") notified = "pushed";
      }
      console.log(JSON.stringify({ event: "grant_explained", grant: id, env: row.env, notified }));
    }
    return this.requesterView(await this.row(id));
  }

  // What a request that waits has come to, for its asker (mcp.ts): checked with its claim like a collection, but it
  // never issues anything. An approved grant stays approved, for whoever holds the claim to collect.
  async peek(id: string, claim: string) {
    const row = await this.row(id);
    if (!claim || !sameString(row.claim_hash, await sha256b64(claim))) throw new HttpError(403, "claim_invalid", "This claim does not match the grant");
    return this.requesterView(row);
  }

  // An approved grant that its asker will never collect (mcp.ts keeps the claim and never collects): ended, so it
  // stops counting as live. What the approval wrote for the environment (its key's window, its standing capabilities)
  // stays. Returns the request as it is now.
  async release(id: string, claim: string) {
    const row = await this.row(id);
    if (!claim || !sameString(row.claim_hash, await sha256b64(claim))) throw new HttpError(403, "claim_invalid", "This claim does not match the grant");
    if (row.status === "approved") await this.end(id, "approved", "lapsed", "not-collected");
    return this.requesterView(await this.row(id));
  }

  // The environment a request proves (mcp.ts): its key, or a live grant token of it. Null for anyone else.
  async caller(request: Request): Promise<{ env: string; via: "env-key" | "grant-token" | "wag"; profile: string } | null> {
    const key = await this.envForKey(request.headers.get("x-cloud-env-key") ?? "");
    if (key) return { env: key.env, via: "env-key", profile: key.profile };
    const agent = await this.wagCaller(request);
    if (agent) {
      const row = await this.db.prepare("SELECT profile FROM env_keys WHERE env = ?").bind(agent.env).first<{ profile: string }>();
      return { env: agent.env, via: "wag", profile: row?.profile ?? "" };
    }
    const grant = await this.grantFor(grantToken(request));
    if (grant) return { env: grant.env, via: "grant-token", profile: grant.profile.startsWith(CAP_PREFIX) ? "" : grant.profile };
    return null;
  }

  // What an environment holds, for that environment only (mcp.ts): its approval window and whether a new container
  // renews without the owner, its standing capabilities, its live grants and what of it waits. No secret, no check code.
  async environment(request: Request) {
    const caller = await this.caller(request);
    if (!caller) throw new HttpError(401, "environment_unknown", "Send this environment's key (x-cloud-env-key), a live grant token of it, or a WAG access token");
    await this.lapse();
    const now = this.now();
    const key = await this.db.prepare("SELECT renew_until, manifest_hash, profile, approved_at FROM env_keys WHERE env = ?")
      .bind(caller.env).first<{ renew_until: number; manifest_hash: string; profile: string; approved_at: number }>();
    let manifestCurrent = false;
    if (key) {
      try { manifestCurrent = (await manifestHash(this.config.manifest(key.profile), key.profile)) === key.manifest_hash; } catch { manifestCurrent = false; }
    }
    const caps = await this.envCaps(caller.env);
    const { results } = await this.db.prepare(
      "SELECT id, profile, created_at, why FROM grants WHERE env = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 20"
    ).bind(caller.env).all<{ id: string; profile: string; created_at: number; why: string | null }>();
    return {
      env: caller.env,
      provedWith: caller.via,
      profile: (key?.profile ?? caller.profile) || null,
      approval: key ? {
        approvedAt: iso(key.approved_at),
        renewUntil: iso(key.renew_until),
        manifestCurrent,
        // A new container with the environment key gets its grant without asking the owner.
        renewsWithoutOwner: key.renew_until > now && manifestCurrent
      } : null,
      liveGrants: await this.liveGrants(caller.env),
      capabilities: { held: Object.keys(caps.held).sort(), changed: caps.changed },
      waiting: results.map((row) => ({
        id: row.id,
        capability: row.profile.startsWith(CAP_PREFIX) ? row.profile.slice(CAP_PREFIX.length) : null,
        createdAt: iso(row.created_at),
        why: row.why
      }))
    };
  }

  // The waiting request a check code belongs to (the approval page asks with what its owner typed).
  async findByCode(code: unknown) {
    const given = normalizeCode(code);
    if (given.length < 8) throw new HttpError(400, "check_code_required", "Type the check code the session shows");
    await this.lapse();
    const { results } = await this.db.prepare("SELECT * FROM grants WHERE status = 'pending' ORDER BY created_at DESC LIMIT 200").all<GrantRow>();
    const row = results.find((item) => sameString(normalizeCode(item.code), given));
    if (!row) await this.notWaiting(given);
    let manifest: Manifest | null = null;
    try { manifest = this.manifest(row.profile); } catch { /* shown as missing */ }
    return {
      ...this.view(row),
      manifest,
      manifestCurrent: manifest ? (await manifestHash(manifest, row.profile)) === row.manifest_hash : false,
      ...(row.profile.startsWith(CAP_PREFIX) ? {} : { choices: await this.choices(row) })
    };
  }

  // A check code that is not waiting: say why, when it belongs to a request of the last week that was decided or
  // lapsed, so the person who opened an old link learns there is nothing left to do, or that the session has to ask
  // again, instead of doubting the link. What it says is only the status: the request itself stays out of sight.
  private async notWaiting(given: string): Promise<never> {
    // Looked up by the code as grantCode() writes it, so newer requests (automatic renewals among them) never crowd
    // it out of a bounded scan.
    const ended = given.length === 8 ? await this.db.prepare(
      "SELECT status, approved_at FROM grants WHERE code = ? AND status != 'pending' AND created_at > ? ORDER BY created_at DESC LIMIT 1"
    ).bind(`${given.slice(0, 4)}-${given.slice(4)}`, this.now() - 7 * DAY).first<{ status: string; approved_at: number | null }>() : null;
    if (ended?.status === "lapsed" && ended.approved_at === null) {
      throw new HttpError(410, "request_lapsed", "This request waited too long without an answer and expired. Ask the session for a new link.");
    }
    if (ended?.status === "rejected") {
      throw new HttpError(410, "request_rejected", "This request was rejected. If the session still needs it, it has to ask again.");
    }
    if (ended) {
      throw new HttpError(410, "request_already_approved", "This request was already approved. There is nothing left to do here.");
    }
    throw new HttpError(404, "check_code_unknown", "No waiting request has this check code");
  }

  // The standing capabilities the approval page offers for an environment's request, each with what it gives and
  // whether it starts ticked: held now, changed since its approval, asked for by the session, or ticked by default
  // for an environment that has never been approved.
  private async choices(row: GrantRow) {
    const { held, changed } = await this.envCaps(row.env);
    const wanted: string[] = row.wanted_caps ? JSON.parse(row.wanted_caps) : [];
    // What the member ticked when they confirmed is where the owner starts.
    const confirmed: string[] | null = row.confirmed_caps ? JSON.parse(row.confirmed_caps) : null;
    const known = Boolean(await this.db.prepare("SELECT 1 AS k FROM env_keys WHERE env = ?").bind(row.env).first());
    return this.standingNames().map((name) => {
      const info = this.capabilityView(name);
      let manifest: Manifest | null = null;
      try { manifest = this.config.manifest(CAP_PREFIX + name); } catch { /* shown as missing */ }
      const state = held[name] ? "held" : changed.includes(name) ? "changed" : "none";
      return {
        name,
        description: info.description,
        effect: info.effect ?? "",
        worst: info.worst ?? "",
        tier: info.tier ?? "red",
        manifest,
        state,
        wanted: wanted.includes(name),
        checked: confirmed ? confirmed.includes(name) : state !== "none" || wanted.includes(name) || (!known && Boolean((info as { default?: boolean }).default))
      };
    });
  }

  private pendingOnly(row: GrantRow): void {
    if (row.status !== "pending") throw new HttpError(409, "grant_not_pending", `This grant is already ${row.status}`);
  }

  // Step 1 of an action: the WebAuthn options, with a one-time challenge bound to the action and the grant.
  async actionOptions(id: string, action: Action, body: { code?: unknown; capabilities?: unknown }) {
    const row = await this.row(id);
    if (action !== "revoke") this.pendingOnly(row);
    let choice: { caps: Record<string, string>; digest: string } | null = null;
    if (action === "approve" || action === "confirm") {
      await this.requireCode(row, body?.code);
      if ((await manifestHash(this.manifest(row.profile), row.profile)) !== row.manifest_hash) {
        throw new HttpError(409, "manifest_changed", "The grant manifest changed after this request");
      }
      choice = await this.choice(row, body?.capabilities);
    }
    if (!this.config.approvers.length) throw new HttpError(503, "no_approvers", "No approvers are configured");
    const now = this.now();
    const nonce = randomB64(32);
    const challenge = await actionChallenge(action, this.signed(row, choice), nonce);
    await this.db.batch([
      this.db.prepare("DELETE FROM challenges WHERE expires_at <= ?").bind(now),
      this.db.prepare("INSERT INTO challenges (challenge, nonce, action, grant_id, expires_at) VALUES (?, ?, ?, ?, ?)")
        .bind(challenge, nonce, action, id, now + CHALLENGE_TTL_MS)
    ]);
    // The request's details only where the check code was given: a grant id is no secret (the gateway answers with
    // it, /revoked lists it), and anyone may ask for reject and revoke options.
    return { ...(action === "approve" || action === "confirm" ? { grant: this.view(row) } : {}), publicKey: this.assertionOptions(challenge) };
  }

  // Step 2: the signed assertion. The challenge is used up whether or not the signature verifies.
  async act(id: string, action: Action, body: { code?: unknown; credential?: AssertionCredential; capabilities?: unknown }) {
    const row = await this.row(id);
    if (action !== "revoke") this.pendingOnly(row);
    const giving = action === "approve" || action === "confirm";
    if (giving) await this.requireCode(row, body?.code);
    // The ticked capabilities are part of what was signed: another list (or a capability changed meanwhile) does not
    // verify.
    const choice = giving ? await this.choice(row, body?.capabilities) : null;
    const credential = body?.credential ?? (body as AssertionCredential);
    const nonce = await this.takeChallenge(credential, action, id);
    const approver = await this.verify(credential, await actionChallenge(action, this.signed(row, choice), nonce));
    const by = `passkey:${approver.name || approver.id.slice(0, 12)}`;
    if (action === "revoke") {
      // By whose the environment is now: an old grant of a name says nothing about who holds the name today.
      if (approver.role === "member" && (await this.envPerson(row.env)) !== approver.person) throw new HttpError(403, "not_yours", "This environment is not yours to revoke; an owner can");
      return this.revoke(row.env, by);
    }
    // A stranger's request is found by its check code: a member who turns one away has to have it.
    if (action === "reject" && approver.role === "member" && this.unclaimed(row)) await this.requireCode(row, body?.code);
    this.permit(approver, action, row, choice ? Object.keys(choice.caps) : []);
    if (action === "confirm") return this.confirm(row, by, approver.person!, choice);
    if (action === "reject") {
      await this.end(id, "pending", "rejected", by);
      return this.view(await this.row(id));
    }
    return this.approve(row, by, choice, row.person ?? approver.person ?? null);
  }

  // A member's signature that a request is theirs and wanted. It gives nothing: the request keeps waiting, now for an
  // owner, who is told here and signs the same request. Signing again (another choice) replaces it and tells nobody.
  private async confirm(row: GrantRow, by: string, person: string, choice: { caps: Record<string, string> } | null) {
    if ((await manifestHash(this.manifest(row.profile), row.profile)) !== row.manifest_hash) {
      throw new HttpError(409, "manifest_changed", "The grant manifest changed after this request");
    }
    const { meta } = await this.db.prepare(
      "UPDATE grants SET person = ?, confirmed_by = ?, confirmed_at = ?, confirmed_caps = ? WHERE id = ? AND status = 'pending' AND person IS ?"
    ).bind(person, by, this.now(), choice ? JSON.stringify(Object.keys(choice.caps)) : null, row.id, row.person ?? null).run();
    if (meta.changes !== 1) throw new HttpError(409, "grant_not_pending", "This grant is no longer waiting");
    if (!row.confirmed_at) {
      const capName = row.profile.startsWith(CAP_PREFIX) ? row.profile.slice(CAP_PREFIX.length) : null;
      let notified = await sendNotice(this.config.mailer ?? null, {
        id: row.id, code: row.code, env: row.env, note: row.note, requestedFrom: row.requested_from, why: row.why ?? null, account: row.account ?? null,
        title: row.title ?? null, spend: row.spend ? JSON.parse(row.spend) as Spend : null, items: this.noticeItems(row.profile), ...this.capabilityNotice(capName),
        reason: `${CONFIRMED_REASON}${person}`
      }, this.config.approveUrl ?? null, this.fetchImpl);
      if (this.config.push) {
        const pushed = await this.config.push({ kind: "grant", id: row.id, subject: row.env, detail: this.capabilityHeadline(capName) ?? row.why ?? row.note });
        if (pushed === "sent" && notified !== "sent") notified = "pushed";
      }
      await this.db.prepare("UPDATE grants SET notified = ? WHERE id = ?").bind(notified, row.id).run();
      console.log(JSON.stringify({ event: "grant_confirmed", grant: row.id, env: row.env, by, notified }));
    }
    return this.view(await this.row(row.id));
  }

  private async approve(row: GrantRow, by: string, choice: { caps: Record<string, string> } | null, person: string | null) {
    const manifest = this.manifest(row.profile);
    if ((await manifestHash(manifest, row.profile)) !== row.manifest_hash) {
      throw new HttpError(409, "manifest_changed", "The grant manifest changed after this request");
    }
    if (row.profile.startsWith(CAP_PREFIX)) return this.approveCapability(row, manifest, by);
    const now = this.now();
    const renewUntil = now + manifest.renewDays * DAY;
    // The environment key: kept when the request came with the current one, otherwise a new one, shown once here.
    const existing = await this.db.prepare("SELECT key_hash, wag FROM env_keys WHERE env = ?").bind(row.env).first<{ key_hash: string; wag: number }>();
    // An agent's environment and any other never become one another: an agent's request is approved only into an
    // agent's environment (or a new one), and no other request into an agent's, or under an agent's name.
    const agents = row.env_key === "wag" ? 1 : 0;
    if ((existing && existing.wag !== agents) || (!agents && row.env.startsWith(AGENT_ENV_PREFIX))) {
      throw new HttpError(409, "env_not_agents", agents
        ? "An environment of this agent's name was approved without a workload authorization grant; revoke it first, then the agent asks again"
        : "This name belongs to an agent with a workload authorization grant; this request cannot be approved under it");
    }
    // An agent with a workload authorization grant proves itself with its platform's grant: it gets no key (one that
    // nobody holds is stored, so the environment has its approval window like any other).
    const envKey = (row.env_key === "presented" || row.env_key === "wag") && existing ? null : row.env_key === "wag" ? null : `cek_${randomB64(32)}`;
    const keyHash = envKey ? await sha256b64(envKey) : existing?.key_hash ?? await sha256b64(randomB64(32));
    const [updated] = await this.db.batch([
      this.db.prepare(
        `UPDATE grants SET status = 'approved', approved_by = ?, approved_at = ?, renew_until = ?, env_key = ?, person = ? WHERE id = ? AND status = 'pending' AND person IS ?
           AND NOT EXISTS (SELECT 1 FROM env_keys k WHERE k.env = ? AND k.wag != ?)`
      ).bind(by, now, renewUntil, envKey ? "issued" : row.env_key === "wag" ? "wag" : "presented", person, row.id, row.person ?? null, row.env, agents),
      // Whose the environment is from now on (people.ts); no row is the owners'.
      person
        ? this.db.prepare(
          `INSERT INTO env_owners (env, person, since) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM grants WHERE id = ? AND status = 'approved' AND approved_at = ?)
           ON CONFLICT (env) DO UPDATE SET person = excluded.person, since = excluded.since WHERE person IS NOT excluded.person`
        ).bind(row.env, person, now, row.id, now)
        : this.db.prepare("DELETE FROM env_owners WHERE env = ? AND EXISTS (SELECT 1 FROM grants WHERE id = ? AND status = 'approved' AND approved_at = ?)").bind(row.env, row.id, now),
      this.db.prepare(
        `INSERT INTO env_keys (env, key_hash, renew_until, manifest_hash, approved_by, approved_at, profile, wag)
         SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM grants WHERE id = ? AND status = 'approved' AND approved_at = ?)
         ON CONFLICT (env) DO UPDATE SET key_hash = excluded.key_hash, renew_until = excluded.renew_until,
           manifest_hash = excluded.manifest_hash, approved_by = excluded.approved_by, approved_at = excluded.approved_at, profile = excluded.profile`
      ).bind(row.env, keyHash, renewUntil, row.manifest_hash, by, now, row.profile, agents, row.id, now),
      // Other containers of the same environment that asked with the same environment key for the same manifest (each
      // new container asks once when the manifest changes) are approved with it: each would be approved by itself the
      // moment it asked again. Only when the key stays the one they presented, and not a member's that declares
      // spending: that one is an owner's to decide by itself (create()).
      this.db.prepare(
        `UPDATE grants SET status = 'approved', approved_by = ?, approved_at = ?, renew_until = ?, renewed_from = ?
         WHERE env = ? AND status = 'pending' AND anonymous = 0 AND env_key = 'presented' AND manifest_hash = ? AND profile = ? AND id != ? AND ? = 1 AND (spend IS NULL OR ? = 0)
           AND EXISTS (SELECT 1 FROM grants WHERE id = ? AND status = 'approved' AND approved_at = ?)`
      ).bind(by, now, renewUntil, `with:${row.id}`, row.env, row.manifest_hash, row.profile, row.id, envKey ? 0 : 1, this.isMember(person) ? 1 : 0, row.id, now),
      // The ticked standing capabilities: the environment holds exactly these from now on, each for its own window.
      ...(choice ? this.chosen(row, choice.caps, by, now) : [])
    ]);
    if (updated.meta.changes !== 1) throw new HttpError(409, "grant_not_pending", "This grant is no longer waiting");
    console.log(JSON.stringify({ event: "grant_approved", grant: row.id, env: row.env, by, newEnvKey: Boolean(envKey), ...(choice ? { capabilities: Object.keys(choice.caps) } : {}) }));
    if (row.anonymous && !row.enrolled) {
      await this.alert({ kind: "environment_approved", key: row.env, rows: [["Environment", row.env], ["Request", row.id], ["Approved by", by], ["From", row.requested_from], ["Note", row.note]] });
    }
    return { ...this.view(await this.row(row.id)), ...(envKey ? { envKeyValue: envKey } : {}) };
  }

  private chosen(row: GrantRow, caps: Record<string, string>, by: string, now: number) {
    const approved = "EXISTS (SELECT 1 FROM grants WHERE id = ? AND status = 'approved' AND approved_at = ?)";
    const names = Object.keys(caps);
    return [
      this.db.prepare(`DELETE FROM env_caps WHERE env = ? AND cap NOT IN (SELECT value FROM json_each(?)) AND ${approved}`)
        .bind(row.env, JSON.stringify(names), row.id, now),
      ...names.map((name) => this.db.prepare(
        `INSERT INTO env_caps (env, cap, cap_hash, renew_until, approved_by, approved_at)
         SELECT ?, ?, ?, ?, ?, ? WHERE ${approved}
         ON CONFLICT (env, cap) DO UPDATE SET cap_hash = excluded.cap_hash, renew_until = excluded.renew_until,
           approved_by = excluded.approved_by, approved_at = excluded.approved_at`
      ).bind(row.env, name, caps[name], now + this.config.manifest(CAP_PREFIX + name).renewDays * DAY, by, now, row.id, now))
    ];
  }

  // A capability touches neither the environment key nor the environment's own approval. "standing": remembered for
  // the environment (env_caps) until its renewal window ends, so its other containers get it by themselves; "once":
  // only this request, collected within CAPABILITY_CLAIM_MS, never renewed.
  private async approveCapability(row: GrantRow, manifest: Manifest, by: string) {
    const name = row.profile.slice(CAP_PREFIX.length);
    let mode: CapabilityMode;
    try { mode = this.config.capability?.(name).mode ?? "once"; } catch { throw new HttpError(409, "manifest_changed", "This capability is no longer in the grant manifest; ask again"); }
    const now = this.now();
    const renewUntil = mode === "standing" ? now + manifest.renewDays * DAY : now + CAPABILITY_CLAIM_MS;
    const [updated] = await this.db.batch([
      this.db.prepare("UPDATE grants SET status = 'approved', approved_by = ?, approved_at = ?, renew_until = ?, env_key = NULL WHERE id = ? AND status = 'pending'")
        .bind(by, now, renewUntil, row.id),
      this.db.prepare(
        `INSERT INTO env_caps (env, cap, cap_hash, renew_until, approved_by, approved_at)
         SELECT ?, ?, ?, ?, ?, ? WHERE ? = 1 AND EXISTS (SELECT 1 FROM grants WHERE id = ? AND status = 'approved' AND approved_at = ?)
         ON CONFLICT (env, cap) DO UPDATE SET cap_hash = excluded.cap_hash, renew_until = excluded.renew_until,
           approved_by = excluded.approved_by, approved_at = excluded.approved_at`
      ).bind(row.env, name, row.manifest_hash, renewUntil, by, now, mode === "standing" ? 1 : 0, row.id, now)
    ]);
    if (updated.meta.changes !== 1) throw new HttpError(409, "grant_not_pending", "This grant is no longer waiting");
    console.log(JSON.stringify({ event: "capability_approved", grant: row.id, env: row.env, capability: name, mode, by }));
    return this.view(await this.row(row.id));
  }

  // Revoking ends every live grant of the environment at once (grant tokens stop working, the gateway refuses their
  // gateway tokens within its refresh time) and drops the environment key, so it has to be approved again.
  private async revoke(env: string, by: string) {
    const now = this.now();
    const [updated] = await this.db.batch<{ id: string }>([
      this.db.prepare(
        `UPDATE grants SET status = 'revoked', ended_at = ?, ended_by = ?, renew_until = ?
         WHERE env = ? AND (status = 'approved' OR (status = 'issued' AND (expires_at > ? OR renew_until > ?))) RETURNING id`
      ).bind(now, by, now, env, now, now),
      // Requests of this environment still waiting were made with the key or a grant now revoked, and say "approved
      // before" on the approval page: they end too, so the environment starts over as a new one.
      this.db.prepare("UPDATE grants SET status = 'rejected', ended_at = ?, ended_by = ? WHERE env = ? AND status = 'pending'").bind(now, by, env),
      this.db.prepare("DELETE FROM env_keys WHERE env = ?").bind(env),
      this.db.prepare("DELETE FROM env_owners WHERE env = ?").bind(env),
      this.db.prepare("DELETE FROM env_caps WHERE env = ?").bind(env),
      // Its own seal keys (scope "env") change: whatever held the old ones, or takes this name next, cannot derive
      // the new ones, and a grant being collected right now loses the race above before it is handed out.
      this.db.prepare(
        "INSERT INTO seal_epochs (env, epoch, changed_at) VALUES (?, 1, ?) ON CONFLICT (env) DO UPDATE SET epoch = epoch + 1, changed_at = excluded.changed_at"
      ).bind(env, now)
    ]);
    const revoked = updated.results.map((item) => item.id).sort();
    console.log(JSON.stringify({ event: "grants_revoked", env, by, grants: revoked }));
    // The store first: the gateway may be reading it instead of /revoked right now.
    const stored = await this.publishRevoked();
    // Their minted credentials go now: Cloudflare tokens, and Tailscale auth keys (no new nodes). One that cannot be
    // deleted stays pending and the sweep retries it.
    const cf = await this.deleteMinted(`env = ? AND status = 'revoked'`, [env]);
    const ts = await this.deleteTailscaleKeys(`env = ? AND status = 'revoked'`, [env]);
    return { env, revoked, cloudflarePending: cf.pending, tailscalePending: ts, ...(stored ? {} : { storePending: true }) };
  }

  // Writes the revoked ids to the store, when the deployment has one: after every revocation and on every scheduled
  // run. false when the write failed (the next run writes again).
  // The weekly digest (digest.ts), when one is due and not sent yet this week.
  digest(): Promise<string> {
    return sendDigest({
      db: this.db, mailer: this.config.mailer ?? null, now: this.now(), approveUrl: this.config.approveUrl ?? null, fetchImpl: this.fetchImpl,
      cap: (name) => {
        try {
          const info = this.config.capability?.(name);
          return info ? { name, tier: info.tier ?? "red", effect: info.effect ?? "" } : null;
        } catch {
          return null;   // no longer in the manifest
        }
      }
    });
  }

  publishRevoked(): Promise<boolean> {
    return publishRevoked(this.config.revoked, () => this.revokedIds(), this.now(), "issuer");
  }

  // Values the grant may read. Its scope is the manifest's read.keys when it was issued; a name taken out of the
  // manifest since is no longer readable, and one added is not readable by grants issued before.
  private async readable(request: Request, service: string): Promise<string[]> {
    const grant = await this.grantFor(grantToken(request));
    if (!grant) throw new HttpError(401, "grant_token_required", "Send a live grant token");
    // Own properties only: "constructor" or "__proto__" as a service name finds nothing.
    const own = (keys: Record<string, string[]>) => (Object.hasOwn(keys, service) && Array.isArray(keys[service]) ? keys[service] : []);
    const issued = own(JSON.parse(grant.read_scope || "{}"));
    const current = own((await this.effective(this.manifest(grant.profile), grant.caps ? JSON.parse(grant.caps) : {})).read.keys);
    const names = issued.filter((name) => current.includes(name));
    if (!names.length) throw new HttpError(403, "service_not_allowed", "This grant reads nothing of that service");
    return names;
  }

  async readEnv(request: Request, service: string): Promise<Record<string, string>> {
    const names = await this.readable(request, service);
    const out: Record<string, string> = {};
    for (const name of names) {
      const value = this.config.value(service, name);
      if (value !== null) out[name] = value;
    }
    return out;
  }

  async readKey(request: Request, service: string, key: string): Promise<string> {
    const names = await this.readable(request, service);
    if (!names.includes(key)) throw new HttpError(403, "key_not_allowed", "This grant cannot read that key");
    const value = this.config.value(service, key);
    if (value === null) throw new HttpError(404, "key_not_found", "No such key");
    return value;
  }

  // Revoked grants whose credentials have not expired yet: what the gateway must refuse.
  async revokedIds(): Promise<string[]> {
    const { results } = await this.db.prepare("SELECT id FROM grants WHERE status = 'revoked' AND expires_at > ? ORDER BY id")
      .bind(this.now()).all<{ id: string }>();
    return results.map((row) => row.id);
  }

  // The key JWTs are signed with: their own when the deployment has one (never the signing key in its place when that
  // one is set and unusable), else the signing key.
  private jwtSigner(): SigningKey | null {
    return this.config.jwtKey === undefined ? this.config.signingKey : this.config.jwtKey;
  }

  // The keys a JWT of this issuer may be signed with: the JWT key (the signing key, unless JWTs have their own) and the
  // ones being retired. A deployment with a JWT key of its own does not list its gateway or CI keys here: a service
  // that trusts this document must not accept a JWT signed with them.
  async jwks() {
    const xs = [this.jwtSigner()?.x, ...(this.config.previousPublicKeys ?? [])].filter((x): x is string => Boolean(x));
    return { keys: await Promise.all([...new Set(xs)].map(jwkOf)) };
  }

  // Every public key by what it signs, raw base64url: the gateway's GRANT_PUBLIC_KEYS, JWT verifiers (also at
  // /jwks.json) and whoever checks /ci/sign signatures.
  publicKeys() {
    const gateway = this.config.signingKey?.x ?? null;
    const one = (x: string | null | undefined) => (x ? [x] : []);
    return {
      gateway: one(gateway),
      jwt: [...new Set([...one(this.jwtSigner()?.x), ...(this.config.previousPublicKeys ?? [])])],
      sign: one(this.config.ciPublicKey === undefined ? gateway : this.config.ciPublicKey)
    };
  }

  // Deletes the Cloudflare tokens of grants matching `where` that are not deleted yet, all of them, a batch at a time;
  // answers the ids that are still to delete (failed, or beyond this run's limit).
  private async deleteMinted(where: string, params: unknown[]): Promise<{ pending: string[] }> {
    const cf = this.config.cloudflare;
    const failed: string[] = [];
    for (let batch = 0; batch < 20; batch++) {
      // Deleted rows drop out of the selection; failed ones stay, so the offset skips them.
      const { results } = await this.db.prepare(
        `SELECT id, cf_token_id, cf_account_id FROM grants WHERE cf_token_id IS NOT NULL AND cf_deleted_at IS NULL AND (${where})
         ORDER BY id LIMIT 50 OFFSET ?`
      ).bind(...params, failed.length).all<{ id: string; cf_token_id: string; cf_account_id: string }>();
      if (!results.length) return { pending: failed };
      for (const row of results) {
        try {
          if (!cf) throw new Error("no Cloudflare issuer token");
          await deleteCloudflareToken({ cf: { ...cf, accountId: row.cf_account_id }, tokenId: row.cf_token_id, fetchImpl: this.fetchImpl });
          await this.db.prepare("UPDATE grants SET cf_deleted_at = ? WHERE id = ?").bind(this.now(), row.id).run();
        } catch (err) {
          failed.push(row.id);
          console.error(`grant ${row.id}: deleting its Cloudflare token failed: ${(err as Error).message}`);
        }
      }
    }
    const { results } = await this.db.prepare(
      `SELECT id FROM grants WHERE cf_token_id IS NOT NULL AND cf_deleted_at IS NULL AND (${where})`
    ).bind(...params).all<{ id: string }>();
    return { pending: results.map((row) => row.id) };
  }

  // Deletes the Tailscale auth keys of grants matching `where`, all of them, a batch at a time; answers the ids still
  // to delete (failed, or beyond this run's limit).
  private async deleteTailscaleKeys(where: string, params: unknown[]): Promise<string[]> {
    const failed: string[] = [];
    for (let batch = 0; batch < 20; batch++) {
      const { results } = await this.db.prepare(
        `SELECT id, ts_key_id FROM grants WHERE ts_key_id IS NOT NULL AND ts_deleted_at IS NULL AND (${where})
         ORDER BY id LIMIT 50 OFFSET ?`
      ).bind(...params, failed.length).all<{ id: string; ts_key_id: string }>();
      if (!results.length) return failed;
      for (const row of results) {
        try {
          if (!this.config.tailscale) throw new Error("no Tailscale OAuth client");
          await deleteTailscaleKey({ ts: this.config.tailscale, keyId: row.ts_key_id, fetchImpl: this.fetchImpl });
          await this.db.prepare("UPDATE grants SET ts_deleted_at = ? WHERE id = ?").bind(this.now(), row.id).run();
        } catch (err) {
          failed.push(row.id);
          console.error(`grant ${row.id}: deleting its Tailscale key failed: ${(err as Error).message}`);
        }
      }
    }
    const { results } = await this.db.prepare(
      `SELECT id FROM grants WHERE ts_key_id IS NOT NULL AND ts_deleted_at IS NULL AND (${where})`
    ).bind(...params).all<{ id: string }>();
    return results.map((row) => row.id);
  }

  // Deletes minted credentials that could not even be recorded. Never throws.
  private async deleteUnrecorded(items: { kind: "cloudflare" | "tailscale"; id: string; accountId: string | null }[]): Promise<void> {
    for (const item of items) {
      try {
        if (item.kind === "cloudflare" && this.config.cloudflare) {
          await deleteCloudflareToken({ cf: { ...this.config.cloudflare, accountId: item.accountId ?? this.config.cloudflare.accountId }, tokenId: item.id, fetchImpl: this.fetchImpl });
        } else if (item.kind === "tailscale" && this.config.tailscale) {
          await deleteTailscaleKey({ ts: this.config.tailscale, keyId: item.id, fetchImpl: this.fetchImpl });
        }
      } catch (err) {
        console.error(`unrecorded ${item.kind} credential: delete failed: ${(err as Error).message}`);
      }
    }
  }

  // Cloudflare tokens named after one of this issuer's grants ("grant <env> <grant id>") that the grant does not
  // record: minted for a claim whose answer and whose record were both lost. They become orphans, which the sweep
  // deletes. A token whose name names no grant of this issuer is left alone (another issuer may share the account), and
  // so is one minted in the last few minutes (its claim may still be writing its record).
  private async reconcile(): Promise<number> {
    const cf = this.config.cloudflare;
    if (!cf) return 0;
    let found = 0;
    try {
      const now = this.now();
      const tokens = await listCloudflareTokens({ cf, fetchImpl: this.fetchImpl });
      const { results } = await this.db.prepare(
        "SELECT cf_token_id AS id FROM grants WHERE cf_token_id IS NOT NULL AND cf_deleted_at IS NULL UNION SELECT id FROM orphans WHERE kind = 'cloudflare'"
      ).all<{ id: string }>();
      const recorded = new Set(results.map((row) => row.id));
      for (const token of tokens) {
        const id = token.name.match(/^grant \S+ (cg-[a-z0-9]{12,40})$/)?.[1];
        if (!id || recorded.has(token.id) || (token.issuedOn !== null && token.issuedOn > now - 10 * 60_000)) continue;
        const row = await this.db.prepare("SELECT cf_token_id FROM grants WHERE id = ?").bind(id).first<{ cf_token_id: string | null }>();
        if (!row || row.cf_token_id === token.id) continue;
        const { meta } = await this.db.prepare("INSERT OR IGNORE INTO orphans (kind, id, account_id, created_at) VALUES ('cloudflare', ?, ?, ?)")
          .bind(token.id, cf.accountId, now).run();
        if (meta.changes === 1) {
          found += 1;
          console.log(JSON.stringify({ event: "unrecorded_token", grant: id }));
        }
      }
    } catch (err) {
      console.error(`reconcile: ${(err as Error).message}`);
    }
    return found;
  }

  // Records minted credentials that were never handed out, then deletes them; a failed delete stays recorded.
  private async discard(items: { kind: "cloudflare" | "tailscale"; id: string; accountId: string | null }[]): Promise<void> {
    for (const item of items) {
      await this.db.prepare("INSERT OR IGNORE INTO orphans (kind, id, account_id, created_at) VALUES (?, ?, ?, ?)")
        .bind(item.kind, item.id, item.accountId, this.now()).run();
    }
    // These first: an older record that keeps failing must not hold up a new one.
    await this.deleteOrphans(items.map((item) => [item.kind, item.id]));
  }

  // Deletes recorded orphans (only `only`, when given), walking past the ones that fail, so a record that keeps
  // failing cannot block the others.
  private async deleteOrphans(only?: [string, string][]): Promise<string[]> {
    const rows: { kind: string; id: string; account_id: string | null }[] = [];
    if (only) {
      for (const [kind, id] of only) {
        const row = await this.db.prepare("SELECT kind, id, account_id FROM orphans WHERE kind = ? AND id = ?").bind(kind, id)
          .first<{ kind: string; id: string; account_id: string | null }>();
        if (row) rows.push(row);
      }
    } else {
      for (let offset = 0; offset < 1000; offset += 100) {
        const { results } = await this.db.prepare("SELECT kind, id, account_id FROM orphans ORDER BY created_at, kind, id LIMIT 100 OFFSET ?")
          .bind(offset).all<{ kind: string; id: string; account_id: string | null }>();
        rows.push(...results);
        if (results.length < 100) break;
      }
    }
    const failed: string[] = [];
    for (const row of rows) {
      try {
        if (row.kind === "cloudflare") {
          if (!this.config.cloudflare) throw new Error("no Cloudflare issuer token");
          await deleteCloudflareToken({ cf: { ...this.config.cloudflare, accountId: row.account_id ?? this.config.cloudflare.accountId }, tokenId: row.id, fetchImpl: this.fetchImpl });
        } else {
          if (!this.config.tailscale) throw new Error("no Tailscale OAuth client");
          await deleteTailscaleKey({ ts: this.config.tailscale, keyId: row.id, fetchImpl: this.fetchImpl });
        }
        await this.db.prepare("DELETE FROM orphans WHERE kind = ? AND id = ?").bind(row.kind, row.id).run();
      } catch (err) {
        failed.push(`${row.kind}:${row.id}`);
        console.error(`orphaned ${row.kind} credential: delete failed: ${(err as Error).message}`);
      }
    }
    return failed;
  }

  // Periodic upkeep: lapse stale requests, drop used-up challenges, delete the Cloudflare tokens of expired and
  // revoked grants, the Tailscale keys of revoked ones (expired keys lapse by themselves), and orphaned credentials,
  // after looking for Cloudflare tokens no record knows. What stays undeleted is mailed (at most every six hours).
  async sweep(): Promise<{ cloudflarePending: string[]; tailscalePending: string[]; orphansPending: string[] }> {
    await this.lapse();
    await this.db.prepare("DELETE FROM challenges WHERE expires_at <= ?").bind(this.now()).run();
    await this.db.prepare("DELETE FROM alerts WHERE sent_at <= ?").bind(this.now() - 7 * DAY).run();
    await this.db.prepare("DELETE FROM wag_assertions WHERE expires_at <= ?").bind(this.now()).run();
    const cf = await this.deleteMinted("status = 'revoked' OR expires_at <= ?", [this.now()]);
    const ts = await this.deleteTailscaleKeys("status = 'revoked' AND expires_at > ?", [this.now()]);
    await this.reconcile();
    const pending = { cloudflarePending: cf.pending, tailscalePending: ts, orphansPending: await this.deleteOrphans() };
    const total = pending.cloudflarePending.length + pending.tailscalePending.length + pending.orphansPending.length;
    if (total) {
      await this.alert({
        kind: "cleanup_pending", key: "sweep", quietMs: 6 * HOUR,
        rows: [["Cloudflare tokens", String(pending.cloudflarePending.length)], ["Tailscale keys", String(pending.tailscalePending.length)], ["Orphans", String(pending.orphansPending.length)]]
      });
    }
    return pending;
  }

  // The grant list for the approval page, behind a passkey: step 1, the options.
  async listOptions() {
    if (!this.config.approvers.length) throw new HttpError(503, "no_approvers", "No approvers are configured");
    const now = this.now();
    const nonce = randomB64(32);
    const challenge = await actionChallenge("list", { ...LIST, manifest_hash: "-" }, nonce);
    await this.db.batch([
      this.db.prepare("DELETE FROM challenges WHERE expires_at <= ?").bind(now),
      this.db.prepare("INSERT INTO challenges (challenge, nonce, action, grant_id, expires_at) VALUES (?, ?, 'list', '*', ?)")
        .bind(challenge, nonce, now + CHALLENGE_TTL_MS)
    ]);
    return { publicKey: this.assertionOptions(challenge) };
  }

  // Step 2: the assertion; answers the grants of the last 30 days and the live ones, newest first.
  async list(body: { credential?: AssertionCredential }) {
    const credential = body?.credential ?? (body as AssertionCredential);
    const nonce = await this.takeChallenge(credential, "list", "*");
    const approver = await this.verify(credential, await actionChallenge("list", { ...LIST, manifest_hash: "-" }, nonce));
    await this.lapse();
    const now = this.now();
    const { results } = await this.db.prepare(
      // A member sees their own environments and requests.
      `SELECT * FROM grants WHERE (created_at > ? OR (status = 'issued' AND expires_at > ?) OR status IN ('pending', 'approved'))
         AND (? IS NULL OR person = ? OR env IN (SELECT env FROM env_owners WHERE person = ?)) ORDER BY created_at DESC LIMIT 200`
    ).bind(now - 30 * DAY, now, ...Array(3).fill(approver.role === "member" ? approver.person! : null)).all<GrantRow>();
    let manifest: Manifest | null = null;
    let hash: string | null = null;
    try {
      manifest = this.manifest();
      hash = await manifestHash(manifest);
    } catch { /* shown as missing */ }
    return {
      grants: results.map((row) => this.view(row)),
      manifest,
      manifestHash: hash,
      signingPublicKey: this.config.signingKey?.x ?? null,
      publicKeys: this.publicKeys(),
      cloudflare: Boolean(this.config.cloudflare),
      tailscale: Boolean(this.config.tailscale),
      seal: Boolean(this.config.sealRoot),
      mail: Boolean(this.config.mailer?.to.length),
      profiles: this.config.profiles?.() ?? [],
      anonymousRequests: this.config.anonymousRequests !== false
    };
  }

  // An enrolment code for one new environment, made by the owner on the approval page: step 1, the options. The
  // challenge is bound to the profile the code is for ("" for whichever the environment asks).
  private enrollProfile(value: unknown): string {
    const profile = value === undefined || value === null ? "" : String(value);
    if (profile && !(PROFILE_NAME.test(profile) && (this.config.profiles?.() ?? []).includes(profile))) {
      throw new HttpError(400, "unknown_profile", "The grant manifest has no such profile");
    }
    return profile;
  }

  async enrollOptions(body: { profile?: unknown }) {
    if (!this.config.approvers.length) throw new HttpError(503, "no_approvers", "No approvers are configured");
    const profile = this.enrollProfile(body?.profile);
    const now = this.now();
    const nonce = randomB64(32);
    const challenge = await actionChallenge("enroll", { id: "+", env: profile, manifest_hash: "-" }, nonce);
    await this.db.batch([
      this.db.prepare("DELETE FROM challenges WHERE expires_at <= ?").bind(now),
      this.db.prepare("INSERT INTO challenges (challenge, nonce, action, grant_id, expires_at) VALUES (?, ?, 'enroll', ?, ?)")
        .bind(challenge, nonce, `+${profile}`, now + CHALLENGE_TTL_MS)
    ]);
    return { publicKey: this.assertionOptions(challenge) };
  }

  // Step 2: the assertion; answers the code, once. Only its hash is kept. The code lets one new environment's request
  // wait with the known ones; the request still needs its own approval.
  async enroll(body: { credential?: AssertionCredential; profile?: unknown; hours?: unknown }) {
    const credential = body?.credential as AssertionCredential;
    if (!credential) throw new HttpError(400, "passkey_invalid", "No passkey assertion");
    const profile = this.enrollProfile(body?.profile);
    const nonce = await this.takeChallenge(credential, "enroll", `+${profile}`);
    const approver = await this.verify(credential, await actionChallenge("enroll", { id: "+", env: profile, manifest_hash: "-" }, nonce));
    const asked = Number(body?.hours ?? ENROLL_HOURS);
    const hours = Number.isFinite(asked) ? Math.min(MAX_ENROLL_HOURS, Math.max(1, Math.floor(asked))) : ENROLL_HOURS;
    const now = this.now();
    const code = `ce_${randomB64(24)}`;
    await this.db.batch([
      this.db.prepare("DELETE FROM enroll_codes WHERE expires_at <= ?").bind(now - 30 * DAY),
      this.db.prepare("INSERT INTO enroll_codes (code_hash, profile, created_by, created_at, expires_at, person) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(await sha256b64(code), profile || null, approver.name, now, now + hours * HOUR, approver.person ?? null)
    ]);
    return { code, profile: profile || null, expiresAt: iso(now + hours * HOUR) };
  }

  private assertionOptions(challenge: string) {
    return {
      challenge,
      rpId: this.config.rpId,
      timeout: 120_000,
      userVerification: "required",
      allowCredentials: this.config.approvers.map((item) => ({ type: "public-key", id: item.id, transports: ["internal", "hybrid"] }))
    };
  }

  private async takeChallenge(credential: AssertionCredential, action: Action, grantId: string): Promise<string> {
    let signed: string;
    try {
      signed = String(clientDataOf(credential).challenge ?? "");
    } catch (err) {
      throw new HttpError(400, "passkey_invalid", (err as Error).message);
    }
    const pending = await this.db.prepare(
      "DELETE FROM challenges WHERE challenge = ? AND action = ? AND grant_id = ? AND expires_at > ? RETURNING nonce"
    ).bind(signed, action, grantId, this.now()).first<{ nonce: string }>();
    if (!pending) throw new HttpError(400, "challenge_invalid", "Ask for a new passkey challenge");
    return pending.nonce;
  }

  private async verify(credential: AssertionCredential, challenge: string): Promise<Approver> {
    try {
      return await verifyAssertion({ credential, challenge, rpId: this.config.rpId, origin: [this.config.origin, ...(this.config.appOrigins ?? [])], approvers: this.config.approvers });
    } catch (err) {
      if (err instanceof AssertionError) throw new HttpError(401, "passkey_invalid", err.message);
      throw err;
    }
  }
}
