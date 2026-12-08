// The App Store part of a plan: after the owner approved a request that carries an `apple` block, make what an iOS app
// needs before its first TestFlight build, and register it with a release service (Hayabuild) that builds and uploads
// every merge. Each step looks first and only adds what is missing, so a retry, or a second request for a partly set-up
// app, fills the gaps and never adds anything twice.
//
//   1. the bundle ID                          App Store Connect API
//   2. the app record                         Apple has no API for it: the owner gets one mail with a link, and the
//                                             remaining steps run on the next tries (every cron run, for 14 days)
//   3. an internal TestFlight group           without one an upload succeeds and nobody sees the build
//      (all builds) with the testers
//   4. the release app                        PUT <HAYABUILD_API>/ci/operator/release-apps/<id>: waits while the route or
//                                             its token is missing
//
// The App Store Connect key (Admin or App Manager) is the provisioner's own secret; it is never answered or stored.

import { b64urlEncode } from "../../issuer/src/crypto";

export class AppleSpecError extends Error {}

export interface AppleSpec {
  bundleId: string;
  name: string;                 // the App Store name, used for the bundle ID's name and shown in the mail
  sku: string;
  locale: string;               // primary language of the app record
  group: string;                // internal TestFlight group
  hayabuild: null | {
    id: string; repo: string; project: string; scheme: string; teamId: string; prepare: string | null; releasePaths: string[];
  };
}

const BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9.-]{1,154}$/;
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
// A repository on GitHub (owner/name), or on a git server Hayabuild already reaches by its own token, such as
// Chekusu's Forgejo: its URL (https://git.chekusu.com/owner/name) or Hayabuild's id for it (forgejo:owner/name).
// Hayabuild decides which servers and owners it builds; nobody connects a server or pastes a token for this.
const SOURCE_REPO = /^(?:[a-z][a-z0-9-]{0,30}:|https:\/\/[a-z0-9.-]+(?::\d+)?\/)[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}?(?:\.git)?$/;
const TEAM = /^[A-Z0-9]{10}$/;
const RELEASE_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const PATHLIKE = /^[^\u0000-\u001f\u007f]{1,200}$/;
const LOCALE = /^[a-z]{2,3}(?:-[A-Za-z]{2,4})?$/;

const text = (value: unknown, max: number) => String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);

// The apple block of a request, checked and with its defaults filled in: this normalized form is what the passkey signs.
export function parseAppleSpec(raw: unknown, product: string, defaults: { teamId?: string }): AppleSpec | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new AppleSpecError("apple: an object");
  const a = raw as Record<string, unknown>;
  const bundleId = String(a.bundleId ?? "");
  if (!BUNDLE_ID.test(bundleId)) throw new AppleSpecError("apple.bundleId: a reverse-DNS bundle ID, e.g. com.example.app");
  const name = text(a.name, 30);
  if (!name) throw new AppleSpecError("apple.name: the app's name (at most 30 characters)");
  const sku = text(a.sku ?? bundleId, 100);
  const locale = String(a.locale ?? "en-US");
  if (!LOCALE.test(locale)) throw new AppleSpecError("apple.locale: e.g. en-US, ja, zh-Hans");
  const group = text(a.group ?? "Internal", 50) || "Internal";
  let hayabuild: AppleSpec["hayabuild"] = null;
  if (a.hayabuild !== undefined && a.hayabuild !== null) {
    if (typeof a.hayabuild !== "object" || Array.isArray(a.hayabuild)) throw new AppleSpecError("apple.hayabuild: an object");
    const h = a.hayabuild as Record<string, unknown>;
    const id = String(h.id ?? `${product}-ios`);
    const repo = String(h.repo ?? "");
    const project = String(h.project ?? "");
    const scheme = text(h.scheme, 100);
    const teamId = String(h.teamId ?? defaults.teamId ?? "");
    const prepare = h.prepare === undefined || h.prepare === null ? null : text(h.prepare, 500) || null;
    const releasePaths = Array.isArray(h.releasePaths) ? h.releasePaths.map(String) : [];
    if (!RELEASE_ID.test(id)) throw new AppleSpecError("apple.hayabuild.id: lowercase letters, digits and dashes");
    if (!REPO.test(repo) && !SOURCE_REPO.test(repo)) throw new AppleSpecError("apple.hayabuild.repo: owner/name on GitHub, or the repository's URL on Chekusu's Forgejo (https://git.chekusu.com/owner/name)");
    if (!PATHLIKE.test(project) || !/\.(xcodeproj|xcworkspace)$/.test(project)) throw new AppleSpecError("apple.hayabuild.project: the .xcodeproj or .xcworkspace");
    if (!scheme) throw new AppleSpecError("apple.hayabuild.scheme: the scheme to archive");
    if (!TEAM.test(teamId)) throw new AppleSpecError("apple.hayabuild.teamId: the 10-character Apple team ID");
    if (releasePaths.length > 20 || releasePaths.some((p) => !PATHLIKE.test(p))) throw new AppleSpecError("apple.hayabuild.releasePaths: up to 20 path globs");
    hayabuild = { id, repo, project, scheme, teamId, prepare, releasePaths };
  }
  return { bundleId, name, sku, locale, group, hayabuild };
}

// Fixed key order, so the hash of a plan never depends on how the request spelled it.
export const appleCanonical = (s: AppleSpec) => [
  s.bundleId, s.name, s.sku, s.locale, s.group,
  s.hayabuild ? [s.hayabuild.id, s.hayabuild.repo, s.hayabuild.project, s.hayabuild.scheme, s.hayabuild.teamId, s.hayabuild.prepare, s.hayabuild.releasePaths] : null
];

export interface AscKey { keyId: string; issuerId: string; privateKey: string }
export interface Hayabuild { api: string; token: string; userId: string; ascKey: string }

export type StepResult = "added" | "present" | "waiting" | "skipped" | `error: ${string}`;
// Native sign-in with Chekusu accounts (the unified Clerk instance) needs the app registered there: its bundle ID under
// the team's App ID prefix, and <bundleId>://callback allowlisted for SSO. Clerk has that only in its Platform API, which
// this Worker holds no key for, so the approved plan names it and the asker does it with the Clerk connector
// (create_ios_application, create_redirect_url), the same way it creates the App Store record.
export interface ClerkNative { bundleId: string; appIdPrefix: string | null; redirectUrl: string }
export const clerkNative = (spec: AppleSpec, teamId?: string): ClerkNative =>
  ({ bundleId: spec.bundleId, appIdPrefix: spec.hayabuild?.teamId ?? teamId ?? null, redirectUrl: `${spec.bundleId}://callback` });

export interface Steps { bundleId: StepResult; app: StepResult; group: StepResult; testers: StepResult; hayabuild: StepResult }
export interface RunResult { state: "done" | "waiting"; steps: Steps; appId: string | null }

export class AppStoreConnect {
  private jwt: { value: string; until: number } | null = null;
  private key: CryptoKey | null = null;
  constructor(private readonly f: typeof fetch, private readonly asc: AscKey, private readonly api = "https://api.appstoreconnect.apple.com", private readonly now = Date.now) {}

  private async token(): Promise<string> {
    const now = this.now();
    if (this.jwt && this.jwt.until > now + 60_000) return this.jwt.value;
    if (!this.key) {
      const pem = this.asc.privateKey.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
      const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
      this.key = await crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    }
    const iat = Math.floor(now / 1000);
    const enc = (o: unknown) => b64urlEncode(new TextEncoder().encode(JSON.stringify(o)));
    const input = `${enc({ alg: "ES256", kid: this.asc.keyId, typ: "JWT" })}.${enc({ iss: this.asc.issuerId, iat, exp: iat + 15 * 60, aud: "appstoreconnect-v1" })}`;
    // WebCrypto's ECDSA signature is already r||s, the JOSE form.
    const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, this.key, new TextEncoder().encode(input)));
    this.jwt = { value: `${input}.${b64urlEncode(sig)}`, until: (iat + 15 * 60) * 1000 };
    return this.jwt.value;
  }

  async call(method: string, path: string, body?: unknown): Promise<{ status: number; data: any }> {
    const res = await this.f(`${this.api}${path}`, {
      method,
      headers: { authorization: `Bearer ${await this.token()}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(20_000)
    });
    let data: any = null;
    try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  }

  async must(method: string, path: string, body?: unknown): Promise<any> {
    const { status, data } = await this.call(method, path, body);
    if (status < 200 || status >= 300) {
      const detail = (data?.errors ?? []).map((e: any) => e?.detail || e?.title).filter(Boolean).join("; ");
      throw new Error(`App Store Connect ${method} ${path.split("?")[0]}: HTTP ${status}${detail ? ` ${detail}` : ""}`.slice(0, 300));
    }
    return data;
  }
}

const q = encodeURIComponent;
// Apple allows letters, digits and spaces in a bundle ID's name.
const bundleName = (name: string) => name.replace(/[^A-Za-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim() || "App";

export async function runAppleSetup(options: {
  spec: AppleSpec; product: string; requestId: string; asc: AppStoreConnect | null; hayabuild: Hayabuild | null; testers: string[];
  f: typeof fetch;
}): Promise<RunResult> {
  const { spec, asc } = options;
  const steps: Steps = { bundleId: "waiting", app: "waiting", group: "waiting", testers: "waiting", hayabuild: spec.hayabuild ? "waiting" : "skipped" };
  let appId: string | null = null;
  const err = (e: unknown): StepResult => `error: ${(e as Error).message.slice(0, 240)}`;

  if (!asc) {
    steps.bundleId = steps.app = steps.group = steps.testers = "error: the provisioner has no App Store Connect key";
  } else {
    try {
      const found = await asc.must("GET", `/v1/bundleIds?filter[identifier]=${q(spec.bundleId)}&limit=200`);
      if ((found?.data ?? []).some((b: any) => b?.attributes?.identifier === spec.bundleId)) steps.bundleId = "present";
      else {
        await asc.must("POST", "/v1/bundleIds", { data: { type: "bundleIds", attributes: { identifier: spec.bundleId, name: bundleName(spec.name), platform: "IOS" } } });
        steps.bundleId = "added";
      }
    } catch (e) { steps.bundleId = err(e); }

    try {
      const apps = await asc.must("GET", `/v1/apps?filter[bundleId]=${q(spec.bundleId)}&limit=10`);
      appId = (apps?.data ?? []).find((a: any) => a?.attributes?.bundleId === spec.bundleId)?.id ?? null;
      steps.app = appId ? "present" : "waiting";
    } catch (e) { steps.app = err(e); }

    if (appId) {
      let groupId: string | null = null;
      try {
        const groups = await asc.must("GET", `/v1/apps/${q(appId)}/betaGroups?limit=200`);
        groupId = (groups?.data ?? []).find((g: any) => g?.attributes?.name === spec.group && g?.attributes?.isInternalGroup)?.id ?? null;
        if (groupId) steps.group = "present";
        else {
          const made = await asc.must("POST", "/v1/betaGroups", { data: {
            type: "betaGroups", attributes: { name: spec.group, isInternalGroup: true, hasAccessToAllBuilds: true },
            relationships: { app: { data: { type: "apps", id: appId } } }
          } });
          groupId = made?.data?.id ?? null;
          steps.group = "added";
        }
      } catch (e) { steps.group = err(e); }

      if (groupId) {
        try { steps.testers = await addTesters(asc, groupId, options.testers); } catch (e) { steps.testers = err(e); }
      }
    }
  }

  // Hayabuild needs the app record: its builds number after the ones App Store Connect has.
  if (spec.hayabuild && appId) {
    const h = options.hayabuild;
    if (!h) steps.hayabuild = "waiting";
    else {
      try { steps.hayabuild = await registerRelease(options.f, h, spec, options.requestId); } catch (e) { steps.hayabuild = err(e); }
    }
  }

  const done = Object.values(steps).every((s) => s === "added" || s === "present" || s === "skipped");
  return { state: done ? "done" : "waiting", steps, appId };
}

// Internal testers must be users of the team. The configured ones, or else every Admin and the Account Holder.
// Always POST /v1/betaTesters with the group relationship: for someone who is already a tester (of another app) it
// links them to this group. POST /v1/betaGroups/<id>/relationships/betaTesters answers 409 "Tester(s) cannot be
// assigned" for internal groups (first real run, Vernissy 2026-12-05).
async function addTesters(asc: AppStoreConnect, groupId: string, configured: string[]): Promise<StepResult> {
  let people: { email: string; firstName?: string; lastName?: string }[] = configured.map((email) => ({ email }));
  if (!people.length) {
    const users = await asc.must("GET", "/v1/users?filter[roles]=ACCOUNT_HOLDER,ADMIN&limit=50");
    people = (users?.data ?? []).map((u: any) => ({
      email: String(u?.attributes?.username ?? ""),
      firstName: u?.attributes?.firstName ? String(u.attributes.firstName) : undefined,
      lastName: u?.attributes?.lastName ? String(u.attributes.lastName) : undefined
    })).filter((p: { email: string }) => p.email.includes("@"));
  }
  if (!people.length) return "skipped";
  const inGroup = await asc.must("GET", `/v1/betaGroups/${q(groupId)}/betaTesters?limit=200`);
  const have = new Set((inGroup?.data ?? []).map((t: any) => String(t?.attributes?.email ?? "").toLowerCase()));
  let added = false;
  for (const { email, firstName, lastName } of people) {
    if (have.has(email.toLowerCase())) continue;
    const attributes: Record<string, string> = { email };
    if (firstName) attributes.firstName = firstName;
    if (lastName) attributes.lastName = lastName;
    await asc.must("POST", "/v1/betaTesters", { data: {
      type: "betaTesters", attributes, relationships: { betaGroups: { data: [{ type: "betaGroups", id: groupId }] } }
    } });
    added = true;
  }
  return added ? "added" : "present";
}

async function registerRelease(f: typeof fetch, h: Hayabuild, spec: AppleSpec, requestId: string): Promise<StepResult> {
  const r = spec.hayabuild!;
  const res = await f(`${h.api.replace(/\/$/, "")}/ci/operator/release-apps/${encodeURIComponent(r.id)}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${h.token}`, "content-type": "application/json" },
    body: JSON.stringify({
      userId: h.userId, requestId, name: spec.name, repo: r.repo, project: r.project, scheme: r.scheme, platform: "ios", teamId: r.teamId,
      ascKey: h.ascKey, bundleId: spec.bundleId, prepare: r.prepare, releasePaths: r.releasePaths.length ? r.releasePaths : null,
      releaseBranch: null, agentUpload: true, autoRelease: true
    }),
    redirect: "manual",
    signal: AbortSignal.timeout(20_000)
  });
  // The route not being there yet is waiting, not failing.
  if (res.status === 404 || res.status === 405) return "waiting";
  let data: any = null;
  try { data = await res.json(); } catch { /* empty */ }
  if (!res.ok) throw new Error(`Hayabuild: HTTP ${res.status}${data?.error ? ` ${String(data.error).slice(0, 200)}` : ""}`);
  return data?.created || (data?.changed ?? []).length ? "added" : "present";
}

// The App Store Connect page where the owner adds the app record.
export const ASC_NEW_APP_URL = "https://appstoreconnect.apple.com/apps";
