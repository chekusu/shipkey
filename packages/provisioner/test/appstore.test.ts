// The App Store part of a plan against fake App Store Connect and Hayabuild servers.
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import worker, { type Env } from "../src/index";
import { planHash } from "../src/provisioner";
import { AppleSpecError, parseAppleSpec } from "../src/appstore";
import { signGrantToken } from "../../gateway/src/token";
import { b64urlEncode } from "../../issuer/src/crypto";
import { ed25519Pkcs8, passkey, type Passkey, sqliteD1 } from "./helpers";

const ORIGIN = "https://keys.test";
let db: ReturnType<typeof sqliteD1>;
let signing: { pem: string; x: string };
let issuerKey: CryptoKey;
let issuerX: string;
let owner: Passkey;
let ascPem: string;
let ascPublic: CryptoKey;
const realFetch = globalThis.fetch;

// The fake App Store Connect: what exists, and every call.
let asc: { bundleIds: string[]; apps: Record<string, string>; groups: { id: string; app: string; name: string; internal: boolean }[]; testers: Record<string, string[]>; testerBodies: Record<string, string>[] };
let calls: { url: string; method: string; body: any; auth: string }[];
let hayabuildStatus: number;
let hayabuildApps: Set<string>;

beforeAll(async () => {
  signing = await ed25519Pkcs8();
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  issuerKey = pair.privateKey;
  issuerX = b64urlEncode(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  owner = await passkey("ES256", "keys.test", ORIGIN);
  const ec = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  ascPublic = ec.publicKey;
  const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", ec.privateKey));
  ascPem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der)).replace(/(.{64})/g, "$1\n")}\n-----END PRIVATE KEY-----\n`;
});

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function ascAuthorized(auth: string): Promise<boolean> {
  const [h, p, s] = auth.replace(/^Bearer /, "").split(".");
  const dec = (x: string) => Uint8Array.from(atob(x.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((x.length + 3) % 4)), (c) => c.charCodeAt(0));
  const header = JSON.parse(new TextDecoder().decode(dec(h)));
  const payload = JSON.parse(new TextDecoder().decode(dec(p)));
  if (header.alg !== "ES256" || header.kid !== "KEY123" || payload.iss !== "issuer-1" || payload.aud !== "appstoreconnect-v1") return false;
  return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, ascPublic, dec(s), new TextEncoder().encode(`${h}.${p}`));
}

beforeEach(() => {
  db = sqliteD1();
  calls = [];
  asc = { bundleIds: [], apps: {}, groups: [], testers: {}, testerBodies: [] };
  hayabuildStatus = 200;
  hayabuildApps = new Set();
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : null;
    const auth = String((init.headers as Record<string, string>)?.authorization ?? "");
    calls.push({ url: String(input), method, body, auth });
    if (url.host === "asc.test") {
      if (!(await ascAuthorized(auth))) return json(401, { errors: [{ title: "unauthorized" }] });
      const path = url.pathname;
      if (path === "/v1/bundleIds" && method === "GET") {
        const id = url.searchParams.get("filter[identifier]")!;
        // Apple's filter matches by prefix: the exact match is the caller's job.
        return json(200, { data: asc.bundleIds.filter((b) => b.startsWith(id)).map((b) => ({ id: `b-${b}`, attributes: { identifier: b } })) });
      }
      if (path === "/v1/bundleIds" && method === "POST") { asc.bundleIds.push(body.data.attributes.identifier); return json(201, { data: { id: "b-new" } }); }
      if (path === "/v1/apps" && method === "GET") {
        const id = url.searchParams.get("filter[bundleId]")!;
        return json(200, { data: Object.entries(asc.apps).filter(([b]) => b === id).map(([b, appId]) => ({ id: appId, attributes: { bundleId: b } })) });
      }
      const groupsOf = path.match(/^\/v1\/apps\/([^/]+)\/betaGroups$/);
      if (groupsOf) return json(200, { data: asc.groups.filter((g) => g.app === groupsOf[1]).map((g) => ({ id: g.id, attributes: { name: g.name, isInternalGroup: g.internal } })) });
      if (path === "/v1/betaGroups" && method === "POST") {
        const g = { id: `g${asc.groups.length + 1}`, app: body.data.relationships.app.data.id, name: body.data.attributes.name, internal: body.data.attributes.isInternalGroup };
        asc.groups.push(g);
        return json(201, { data: { id: g.id } });
      }
      if (path === "/v1/users") return json(200, { data: [{ attributes: { username: "owner@team.test", firstName: "Own", lastName: "Er" } }, { attributes: { username: "admin@team.test" } }] });
      const testersOf = path.match(/^\/v1\/betaGroups\/([^/]+)\/betaTesters$/);
      if (testersOf) return json(200, { data: (asc.testers[testersOf[1]] ?? []).map((e) => ({ attributes: { email: e } })) });
      // Apple refuses this for internal groups (409); the code must link through POST /v1/betaTesters instead.
      if (/^\/v1\/betaGroups\/[^/]+\/relationships\/betaTesters$/.test(path)) return json(409, { errors: [{ title: "Tester(s) cannot be assigned" }] });
      if (path === "/v1/betaTesters" && method === "GET") return json(200, { data: [{ id: "t-existing", attributes: { email: "owner@team.test" } }] });
      if (path === "/v1/betaTesters" && method === "POST") {
        const g = body.data.relationships.betaGroups.data[0].id;
        (asc.testers[g] ??= []).push(body.data.attributes.email);
        asc.testerBodies.push(body.data.attributes);
        return json(201, { data: { id: "t" } });
      }
      return json(404, { errors: [{ title: "not found" }] });
    }
    if (url.host === "haya.test") {
      if (auth !== "Bearer hbop_test") return json(401, { error: "unauthorized" });
      if (hayabuildStatus !== 200) return json(hayabuildStatus, { error: "nope" });
      const id = url.pathname.split("/").pop()!;
      const created = !hayabuildApps.has(id);
      hayabuildApps.add(id);
      return json(200, { app: { id }, created, changed: created ? ["agentUpload", "autoRelease"] : [] });
    }
    return json(200, { success: true });
  }) as typeof fetch;
});

afterEach(() => { globalThis.fetch = realFetch; });

const env = (over: Partial<Env> = {}): Env => ({
  DB: db, RP_ID: "keys.test", APPROVERS: [{ id: owner.id, name: "owner", publicKey: owner.publicKey }],
  PROVISION_SIGNING_KEY: signing.pem, REQUESTER_PUBLIC_KEYS: JSON.stringify([issuerX]), GATEWAY_AUDIENCE: "gw.test",
  PROVIDERS: "openai,deepseek", PROTECTED_WORKERS: "shipkey-provisioner",
  CLOUDFLARE_ACCOUNT_ID: "acct", CLOUDFLARE_API: "https://cf.test/client/v4", CLOUDFLARE_PROVISION_TOKEN: "cf-test",
  NOTIFY_EMAIL_TOKEN: "mail-test", NOTIFY_FROM: "keys@test", NOTIFY_TO: "owner@test",
  ASC_KEY_ID: "KEY123", ASC_ISSUER_ID: "issuer-1", ASC_PRIVATE_KEY: ascPem, ASC_API: "https://asc.test", APPLE_TEAM_ID: "FKSR2JD63B",
  HAYABUILD_API: "https://haya.test", HAYABUILD_OPERATOR_TOKEN: "hbop_test", HAYABUILD_USER_ID: "user-1",
  ...over
});

const askerToken = async () =>
  signGrantToken({ v: 1, gid: "cg-asker000000001", env: "cloud-env", exp: Math.floor(Date.now() / 1000) + 600, p: ["openai"] } as any, issuerKey);

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}, over: Partial<Env> = {}) {
  const res = await worker.fetch(new Request(`${ORIGIN}/provision${path}`, {
    method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body)
  }), env(over));
  const text = await res.text();
  let data: any = text;
  try { data = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, data };
}

const APPLE = {
  bundleId: "com.acme.app", name: "Acme",
  hayabuild: { repo: "acme/app", project: "Acme.xcodeproj", scheme: "Acme", prepare: "xcodegen generate", releasePaths: ["App/**"] }
};

const ask = async (body: Record<string, unknown> = {}) =>
  call("POST", "/requests", { product: "acme-app", providers: [], apple: APPLE, ...body }, { authorization: `Bearer ${await askerToken()}` });

async function decide(action: string, fields: Record<string, unknown>, over: Partial<Env> = {}) {
  const options = await call("POST", "/actions/options", { action, ...fields }, {}, over);
  if (options.status !== 200) return options;
  const credential = await owner.sign(options.data.publicKey.challenge);
  return call("POST", "/actions/act", { action, ...fields, credential }, {}, over);
}

const mails = () => calls.filter((c) => c.url.endsWith("/email/sending/send"));
const retry = async (id: string) => call("POST", `/requests/${id}/retry`, undefined, { "x-shipkey-token": await askerToken() });

describe("App Store setup", () => {
  test("approve: bundle ID now; waits for the app record; a retry after it exists does the group, testers and Hayabuild", async () => {
    const asked = await ask();
    expect(asked.status).toBe(200);
    expect(asked.data.request.apple).toMatchObject({ bundleId: "com.acme.app", name: "Acme", sku: "com.acme.app", locale: "en-US", group: "Internal",
      hayabuild: { id: "acme-app-ios", repo: "acme/app", teamId: "FKSR2JD63B" } });
    expect(mails()[0].body.text).toContain("com.acme.app");
    expect(mails()[0].body.text).toContain("acme-app-ios");
    // The approver sees the Clerk registration the asker will do once approved.
    expect(mails()[0].body.text).toContain("com.acme.app (FKSR2JD63B) + com.acme.app://callback");

    const done = await decide("approve", { code: asked.data.code });
    expect(done.status).toBe(200);
    expect(done.data.request.status).toBe("approved");
    expect(done.data.request.token).toBeNull();
    expect(calls.some((c) => c.url.includes("/secrets"))).toBe(false);
    expect(asc.bundleIds).toEqual(["com.acme.app"]);
    expect(done.data.request.appleSetup).toMatchObject({
      state: "waiting", steps: { bundleId: "added", app: "waiting", group: "waiting", hayabuild: "waiting" },
      appRecord: { url: "https://appstoreconnect.apple.com/apps", bundleId: "com.acme.app", name: "Acme", sku: "com.acme.app", locale: "en-US" },
      clerk: { bundleId: "com.acme.app", appIdPrefix: "FKSR2JD63B", redirectUrl: "com.acme.app://callback" }
    });
    expect(done.data.request.appleSetup.clerk.how).toContain("create_ios_application");
    // The first run does not mail: the asker usually creates the app record within minutes.
    expect(mails()).toHaveLength(1);
    expect(calls.some((c) => c.url.startsWith("https://haya.test"))).toBe(false);

    // The asker created the app record and asks for a retry.
    asc.apps["com.acme.app"] = "app-1";
    const again = await retry(done.data.request.id);
    expect(again.status).toBe(200);
    expect(again.data.apple).toMatchObject({ state: "done", appId: "app-1", steps: { bundleId: "present", app: "present", group: "added", testers: "added", hayabuild: "added" } });
    expect(asc.groups).toEqual([{ id: "g1", app: "app-1", name: "Internal", internal: true }]);
    expect(calls.find((c) => c.url.endsWith("/v1/betaGroups") && c.method === "POST")!.body.data.attributes.hasAccessToAllBuilds).toBe(true);
    expect(asc.testers.g1).toEqual(["owner@team.test", "admin@team.test"]);
    // An existing tester (owner@) is linked through POST /v1/betaTesters too, with the user's name.
    expect(asc.testerBodies[0]).toEqual({ email: "owner@team.test", firstName: "Own", lastName: "Er" });
    const put = calls.find((c) => c.url.startsWith("https://haya.test"))!;
    expect(put.method).toBe("PUT");
    expect(put.url).toBe("https://haya.test/ci/operator/release-apps/acme-app-ios");
    expect(put.body).toMatchObject({ userId: "user-1", requestId: done.data.request.id, ascKey: "chekusu", bundleId: "com.acme.app", teamId: "FKSR2JD63B",
      prepare: "xcodegen generate", releasePaths: ["App/**"], agentUpload: true, autoRelease: true });
    // Done is mailed once; a retry of a finished setup changes nothing.
    expect(mails()).toHaveLength(2);
    expect(mails()[1].body.subject).toContain("Acme");
    const n = calls.length;
    expect((await retry(done.data.request.id)).data.apple.state).toBe("done");
    expect(calls.length).toBe(n);
    const finished = (await call("GET", `/requests/${done.data.request.id}`)).data.apple;
    expect(finished.state).toBe("done");
    // Still named when the App Store part is done: the Clerk part is the asker's.
    expect(finished.clerk).toMatchObject({ bundleId: "com.acme.app", redirectUrl: "com.acme.app://callback" });
    // Nothing stored holds the App Store Connect key.
    expect(JSON.stringify(db.sqlite.query("SELECT * FROM apple_setups").all())).not.toContain("PRIVATE");
    expect(JSON.stringify(db.sqlite.query("SELECT * FROM audit").all())).not.toContain("PRIVATE");
  });

  test("the cron retries; still waiting for the app record after a retry mails the owner a link once; gives up after 14 days", async () => {
    const id = (await decide("approve", { code: (await ask()).data.code })).data.request.id;
    const realNow = Date.now;
    let now = Date.now();
    Date.now = () => now;
    try {
      now += 31 * 60_000;
      await worker.scheduled({}, env());
      expect(mails()).toHaveLength(2);
      expect(mails()[1].body.html).toContain("https://appstoreconnect.apple.com/apps");
      expect(mails()[1].body.text).toContain("com.acme.app");
      now += 31 * 60_000;
      await worker.scheduled({}, env());
      expect(mails()).toHaveLength(2);
      now += 15 * 86_400_000;
      await worker.scheduled({}, env());
      expect((await call("GET", `/requests/${id}`)).data.apple.state).toBe("failed");
      expect(mails()).toHaveLength(3);
      const n = calls.length;
      now += 31 * 60_000;
      await worker.scheduled({}, env());
      expect(calls.length).toBe(n);
    } finally { Date.now = realNow; }
  });

  test("only what is missing is added; Hayabuild without its route waits", async () => {
    asc.bundleIds.push("com.acme.app.widget", "com.acme.app");
    asc.apps["com.acme.app"] = "app-1";
    asc.groups.push({ id: "g9", app: "app-1", name: "Internal", internal: true });
    asc.testers.g9 = ["owner@team.test", "admin@team.test"];
    hayabuildStatus = 404;
    const done = await decide("approve", { code: (await ask()).data.code });
    expect(done.data.request.appleSetup).toMatchObject({ state: "waiting", steps: { bundleId: "present", app: "present", group: "present", testers: "present", hayabuild: "waiting" } });
    expect(calls.filter((c) => c.url.startsWith("https://asc.test") && c.method === "POST")).toHaveLength(0);
    hayabuildStatus = 200;
    expect((await retry(done.data.request.id)).data.apple).toMatchObject({ state: "done", steps: { hayabuild: "added" } });
  });

  test("with a gateway token too; the plan hash of a request without apple is unchanged", async () => {
    asc.apps["com.acme.app"] = "app-1";
    const done = await decide("approve", { code: (await ask({ providers: ["openai"] })).data.code });
    expect(done.data.request.status).toBe("approved");
    expect(done.data.request.token).toMatch(/^pg-/);
    expect(done.data.request.appleSetup.state).toBe("done");
    // Requests made before the apple block existed are still approvable: their hash is the old one.
    const base = { product: "p", worker: "p", secretName: "GATEWAY_TOKEN", providers: ["openai"], days: 365, audience: "gw.test" };
    const { sha256b64 } = await import("../../issuer/src/crypto");
    expect(await planHash({ ...base, apple: null })).toBe(await sha256b64(JSON.stringify(["p", "p", "GATEWAY_TOKEN", ["openai"], 365, "gw.test"])));
    expect(await planHash({ ...base, apple: { bundleId: "a.b", name: "A", sku: "a.b", locale: "en-US", group: "Internal", hayabuild: null } }))
      .not.toBe(await planHash({ ...base, apple: { bundleId: "a.c", name: "A", sku: "a.b", locale: "en-US", group: "Internal", hayabuild: null } }));
  });

  test("what may be asked; approval needs the App Store Connect key; retry needs the asker's token", async () => {
    const auth = { authorization: `Bearer ${await askerToken()}` };
    const bad = async (apple: unknown) => (await call("POST", "/requests", { product: "x", providers: [], apple }, auth)).status;
    expect(await bad({ name: "A" })).toBe(400);
    expect(await bad({ bundleId: "com.a.b" })).toBe(400);
    expect(await bad({ ...APPLE, hayabuild: { ...APPLE.hayabuild, repo: "nope" } })).toBe(400);
    expect(await bad({ ...APPLE, hayabuild: { ...APPLE.hayabuild, project: "Acme" } })).toBe(400);
    expect(await bad({ ...APPLE, hayabuild: { ...APPLE.hayabuild, teamId: "x" } })).toBe(400);
    expect(await bad({ ...APPLE, locale: "English" })).toBe(400);
    expect(await bad({ bundleId: "com.a.b", name: "A" })).toBe(200);
    const asked = await ask();
    expect((await decide("approve", { code: asked.data.code }, { ASC_PRIVATE_KEY: "" })).status).toBe(503);
    expect((await call("POST", `/requests/${asked.data.request.id}/retry`)).status).toBe(401);
    expect(asc.bundleIds).toEqual([]);
  });

  test("the approval page shows the App Store part", async () => {
    const asked = await ask();
    const found = await call("POST", "/approvals/find", { code: asked.data.code });
    expect(found.data.request.apple.bundleId).toBe("com.acme.app");
    const page = await call("GET", "/");
    expect(page.data).toContain("explain_apple");
  });
});

describe("apple.hayabuild.repo", () => {
  const spec = (repo: string) => parseAppleSpec({ bundleId: "com.acme.app", name: "Acme", hayabuild: { repo, project: "Acme.xcodeproj", scheme: "Acme" } }, "acme-app", { teamId: "FKSR2JD63B" });
  test("takes GitHub's owner/name and a repository on Chekusu's Forgejo, which Hayabuild reaches without anyone's token", () => {
    for (const repo of ["acme/app", "https://git.chekusu.com/chekusu/acme", "https://git.chekusu.com/chekusu/acme.git", "forgejo:chekusu/acme"]) {
      expect(spec(repo)?.hayabuild?.repo, repo).toBe(repo);
    }
  });
  test("refuses what is no repository", () => {
    for (const repo of ["", "acme", "http://git.chekusu.com/chekusu/acme", "https://git.chekusu.com/acme", "a/b/c", "https://u:p@git.chekusu.com/a/b"]) {
      expect(() => spec(repo), repo).toThrow(AppleSpecError);
    }
  });
});
