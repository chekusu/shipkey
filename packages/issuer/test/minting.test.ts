import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import worker, { type Env } from "../src/index";
import { ed25519Pkcs8, type Passkey, passkey, sqliteD1 } from "./helpers";
import { ENROLLED_REASON } from "../src/notify";

const RP = "keys.test";
const ORIGIN = "https://keys.test";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const MANIFEST = {
  tokenHours: 12,
  renewDays: 7,
  gateway: { providers: ["openai"] },
  cloudflare: [
    { scope: "account", permissions: ["Workers Scripts Read", "Renamed Group"] },
    { scope: "r2-bucket", bucket: "browser-profiles", permissions: ["Workers R2 Storage Bucket Item Read"] }
  ],
  tailscale: { tags: ["tag:agents"] },
  seal: { names: ["browser-profile"] }
};

let signing: { pem: string; x: string };
let owner: Passkey;
let stranger: Passkey;
let db: ReturnType<typeof sqliteD1>;
let manifest: unknown;
let now: number;
let calls: { method: string; url: string; body: any }[];
let cloudflareDown: boolean;
let tailscaleDown: boolean;
let minted: number;
let onMint: (() => void) | null;
let deleteDown: boolean;
let listed: { id: string; name: string; issued_on: string }[];
const realNow = Date.now;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  signing = await ed25519Pkcs8();
  owner = await passkey("ES256", RP, ORIGIN);
  stranger = await passkey("Ed25519", RP, ORIGIN);
});

beforeEach(() => {
  db = sqliteD1();
  manifest = MANIFEST;
  // A fixed Wednesday noon (UTC): with the real clock, a test that moves time on could cross Monday 00:00 UTC, where the
  // scheduled run also sends the weekly digest (src/digest.ts) and the test sees one mail more. The digest tests set their own time.
  now = Date.UTC(2026, 11, 2, 12);
  Date.now = () => now;
  calls = [];
  cloudflareDown = false;
  tailscaleDown = false;
  minted = 0;
  onMint = null;
  deleteDown = false;
  listed = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    let body: any = init.body;
    try { body = JSON.parse(String(init.body)); } catch { /* form or none */ }
    calls.push({ method, url, body });
    const ok = (result: unknown) => new Response(JSON.stringify({ success: true, result }), { headers: { "content-type": "application/json" } });
    if (url.startsWith("https://cf.test/")) {
      if (cloudflareDown) return new Response(JSON.stringify({ success: false, errors: [{ message: "down" }] }), { status: 503 });
      if (url.endsWith("/tokens/permission_groups")) {
        return ok([{ id: "pg-scripts", name: "Workers Scripts Read" }, { id: "pg-r2", name: "Workers R2 Storage Bucket Item Read" }]);
      }
      if (url.endsWith(`/accounts/${ACCOUNT}/tokens`) && method === "POST") {
        minted += 1;
        onMint?.();
        return ok({ id: `cf-token-${minted}`, value: `cf-value-${minted}` });
      }
      if (/\/tokens\/[a-z0-9-]+$/.test(url) && method === "DELETE") {
        if (deleteDown) return new Response(JSON.stringify({ success: false, errors: [{ message: "down" }] }), { status: 503 });
        return ok({ id: url.split("/").pop() });
      }
      if (url.endsWith("/email/sending/send")) return ok({});
      if (url.includes(`/accounts/${ACCOUNT}/tokens?`) && method === "GET") return ok(new URL(url).searchParams.get("page") === "1" ? listed : []);
    }
    if (url.startsWith("https://ts.test/")) {
      if (tailscaleDown) return new Response("{}", { status: 500 });
      if (url.endsWith("/oauth/token")) return new Response(JSON.stringify({ access_token: "ts-access" }));
      if (url.endsWith("/tailnet/-/keys")) return new Response(JSON.stringify({ id: "ts-key-1", key: "tskey-auth-test" }));
      if (url.includes("/tailnet/-/keys/") && method === "DELETE") return new Response(null, { status: deleteDown ? 503 : 200 });
    }
    return new Response("unexpected", { status: 599 });
  }) as typeof fetch;
});

afterEach(() => {
  Date.now = realNow;
  globalThis.fetch = realFetch;
});

const env = (over: Partial<Env> = {}): Env => ({
  DB: db,
  GRANT_MANIFEST: manifest,
  APPROVERS: [{ id: owner.id, name: "owner", publicKey: owner.publicKey }],
  RP_ID: RP,
  ISSUER_URL: "https://keys.test",
  APPROVE_URL: "https://keys.test/",
  GRANT_SIGNING_KEY: signing.pem,
  CLOUDFLARE_API: "https://cf.test/client/v4",
  CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
  CLOUDFLARE_ISSUER_TOKEN: "test-issuer-token",
  TAILSCALE_API: "https://ts.test",
  TAILSCALE_OAUTH_CLIENT_ID: "test-client",
  TAILSCALE_OAUTH_CLIENT_SECRET: "test-secret",
  SEAL_ROOT_KEY: "test-seal-root-key-0123456789abcdef",
  NOTIFY_TO: "owner@example.com",
  NOTIFY_FROM: "keys@example.com",
  NOTIFY_EMAIL_TOKEN: "test-mail-token",
  ...over
});

async function call(method: string, path: string, opts: { body?: unknown; headers?: Record<string, string>; env?: Partial<Env> } = {}) {
  const res = await worker.fetch(new Request(`https://keys.test${path}`, {
    method,
    headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.9", ...(opts.headers ?? {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body)
  }), env(opts.env));
  const text = await res.text();
  let data: any = text;
  try { data = JSON.parse(text); } catch { /* text */ }
  return { status: res.status, data, headers: res.headers };
}

async function approved(name = "dev-env", headers: Record<string, string> = {}) {
  const asked = await call("POST", "/grants", { body: { env: name }, headers });
  const options = await call("POST", `/grants/${asked.data.id}/approve/options`, { body: { code: asked.data.code } });
  const done = await call("POST", `/grants/${asked.data.id}/approve`, { body: { code: asked.data.code, credential: await owner.sign(options.data.publicKey.challenge) } });
  expect(done.status).toBe(200);
  return { asked, envKey: done.data.envKeyValue as string };
}

const collect = (asked: { data: any }) => call("GET", `/grants/${asked.data.id}`, { headers: { "x-grant-claim": asked.data.claim } });

async function revoke(id: string) {
  const options = await call("POST", `/grants/${id}/revoke/options`, { body: {} });
  return call("POST", `/grants/${id}/revoke`, { body: { credential: await owner.sign(options.data.publicKey.challenge) } });
}

describe("minted credentials", () => {
  test("a grant carries a Cloudflare token, its R2 credentials and a Tailscale key, expiring with it", async () => {
    const { asked } = await approved();
    const got = await collect(asked);
    expect(got.status).toBe(200);
    expect(got.data).toMatchObject({
      status: "issued",
      cloudflareToken: "cf-value-1",
      cloudflareAccountId: ACCOUNT,
      tailscaleAuthKey: "tskey-auth-test",
      cloudflare: { tokenId: "cf-token-1", accountId: ACCOUNT, missing: ["Renamed Group"] },
      tailscale: { keyId: "ts-key-1" }
    });
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("cf-value-1")));
    expect(got.data.r2).toEqual({
      endpoint: `https://${ACCOUNT}.r2.cloudflarestorage.com`,
      buckets: ["browser-profiles"],
      accessKeyId: "cf-token-1",
      secretAccessKey: [...digest].map((b) => b.toString(16).padStart(2, "0")).join("")
    });

    const create = calls.find((c) => c.method === "POST" && c.url.endsWith(`/accounts/${ACCOUNT}/tokens`))!;
    expect(create.body.name).toBe(`grant dev-env ${asked.data.id}`);
    expect(create.body.expires_on).toBe(new Date(now + 12 * 3600_000).toISOString().replace(/\.\d{3}Z$/, "Z"));
    expect(create.body.policies).toEqual([
      { effect: "allow", permission_groups: [{ id: "pg-scripts" }], resources: { [`com.cloudflare.api.account.${ACCOUNT}`]: "*" } },
      { effect: "allow", permission_groups: [{ id: "pg-r2" }], resources: { [`com.cloudflare.edge.r2.bucket.${ACCOUNT}_default_browser-profiles`]: "*" } }
    ]);
    const tsKey = calls.find((c) => c.url.endsWith("/tailnet/-/keys"))!;
    expect(tsKey.body.capabilities.devices.create).toEqual({ reusable: true, ephemeral: true, preauthorized: true, tags: ["tag:agents"] });
    expect(tsKey.body.expirySeconds).toBe(12 * 3600);
  });

  test("a grant carries the manifest's seal keys: the same in every grant, derived from SEAL_ROOT_KEY", async () => {
    const first = await collect((await approved("env-one")).asked);
    const second = await collect((await approved("env-two")).asked);
    const root = await crypto.subtle.importKey("raw", new TextEncoder().encode("test-seal-root-key-0123456789abcdef"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", root, new TextEncoder().encode("shipkey/seal/v1/browser-profile")));
    const expected = btoa(String.fromCharCode(...mac)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect(first.data.sealKeys).toEqual({ "browser-profile": expected });
    expect(second.data.sealKeys).toEqual(first.data.sealKeys);
    expect(first.data.seal).toEqual({ names: ["browser-profile"], keys: [{ name: "browser-profile", version: 1, scope: "shared", previous: [] }] });
    expect(first.data.seals).toEqual({ "browser-profile": { version: 1, scope: "shared", key: expected, previous: [] } });
    const third = (await approved("env-three")).asked;
    const other = await call("GET", `/grants/${third.data.id}`, { headers: { "x-grant-claim": third.data.claim }, env: { SEAL_ROOT_KEY: "another-seal-root-key-0123456789abcdef" } });
    expect(other.data.sealKeys["browser-profile"]).not.toBe(expected);
  });

  test("without SEAL_ROOT_KEY the grant has no seal keys and says so", async () => {
    const { asked } = await approved();
    const got = await call("GET", `/grants/${asked.data.id}`, { headers: { "x-grant-claim": asked.data.claim }, env: { SEAL_ROOT_KEY: "" } });
    expect(got.data).toMatchObject({ status: "issued", sealKeys: null, seal: "not_configured" });
  });

  test("Cloudflare down: the claim fails and can be retried; Tailscale down: the key is left out", async () => {
    const { asked } = await approved();
    cloudflareDown = true;
    const failed = await collect(asked);
    expect(failed.status).toBe(502);
    expect(failed.data.error).toBe("cloudflare_failed");
    cloudflareDown = false;
    tailscaleDown = true;
    const got = await collect(asked);
    expect(got.data).toMatchObject({ status: "issued", cloudflareToken: "cf-value-1", tailscaleAuthKey: null, tailscale: "failed" });
  });

  test("without the issuer secrets the grant says what it lacks", async () => {
    const { asked } = await approved();
    const got = await call("GET", `/grants/${asked.data.id}`, {
      headers: { "x-grant-claim": asked.data.claim },
      env: { CLOUDFLARE_ISSUER_TOKEN: "", TAILSCALE_OAUTH_CLIENT_SECRET: "" }
    });
    expect(got.data).toMatchObject({ status: "issued", cloudflareToken: null, r2: null, cloudflare: "not_configured", tailscale: "not_configured" });
  });

  test("revoking deletes the Cloudflare token; a failed delete is retried by the sweep", async () => {
    const { asked } = await approved();
    await collect(asked);
    cloudflareDown = true;
    const res = await revoke(asked.data.id);
    expect(res.data).toMatchObject({ revoked: [asked.data.id], cloudflarePending: [asked.data.id] });
    cloudflareDown = false;
    await worker.scheduled({}, env());
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.url.split("/").pop())).toContain("cf-token-1");
    const deletes = calls.filter((c) => c.method === "DELETE").length;
    await worker.scheduled({}, env());
    expect(calls.filter((c) => c.method === "DELETE").length).toBe(deletes);
  });

  test("the sweep deletes the tokens of expired grants, once", async () => {
    const { asked } = await approved();
    await collect(asked);
    await worker.scheduled({}, env());
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
    now += 12 * 3600_000;
    await worker.scheduled({}, env());
    await worker.scheduled({}, env());
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
  });
});

describe("seal key rotation", () => {
  const rotated = (keys: unknown[]) => ({ ...MANIFEST, seal: { keys } });
  const sealOf = (got: { data: any }, name = "browser-profile") => got.data.seals[name];

  test("raising the version gives a new key; version 1 in seal.keys is the key seal.names gave", async () => {
    const before = await collect((await approved("env-one")).asked);
    manifest = rotated([{ name: "browser-profile" }]);
    const same = await collect((await approved("env-two")).asked);
    expect(same.data.sealKeys).toEqual(before.data.sealKeys);
    manifest = rotated([{ name: "browser-profile", version: 2 }]);
    const after = await collect((await approved("env-three")).asked);
    expect(after.data.sealKeys["browser-profile"]).not.toBe(before.data.sealKeys["browser-profile"]);
    expect(sealOf(after)).toEqual({ version: 2, scope: "shared", key: after.data.sealKeys["browser-profile"], previous: [] });
    // Another environment gets the same version 2: it is still a shared key.
    expect((await collect((await approved("env-four")).asked)).data.sealKeys).toEqual(after.data.sealKeys);
  });

  test("a rotation needs a new approval: the environment key and a live grant do not carry it over", async () => {
    const { asked, envKey } = await approved("known-env");
    const got = await collect(asked);
    manifest = rotated([{ name: "browser-profile", version: 2 }]);
    const byKey = await call("POST", "/grants", { body: { env: "known-env" }, headers: { "x-cloud-env-key": envKey } });
    const byToken = await call("POST", "/grants", { body: { env: "known-env" }, headers: { "x-cloud-grant-token": got.data.token } });
    expect(byKey.data.status).toBe("pending");
    expect(byToken.data.status).toBe("pending");
  });

  test("a previous version is handed out, for opening only, until its date and not after", async () => {
    const v1 = (await collect((await approved("env-one")).asked)).data.sealKeys["browser-profile"];
    const until = new Date(now + 3 * 86_400_000).toISOString();
    manifest = rotated([{ name: "browser-profile", version: 2, previous: [{ version: 1, until }] }]);
    const { asked, envKey } = await approved("env-two");
    const during = await collect(asked);
    expect(sealOf(during).previous).toEqual([{ version: 1, key: v1, until }]);
    expect(during.data.sealKeys["browser-profile"]).toBe(sealOf(during).key);
    expect(during.data.seal.keys).toEqual([{ name: "browser-profile", version: 2, scope: "shared", previous: [1] }]);
    // Past the date the same manifest (so no new approval) stops handing the old key out.
    now += 3 * 86_400_000 + 1;
    const renewed = await call("POST", "/grants", { body: { env: "env-two" }, headers: { "x-cloud-env-key": envKey } });
    expect(renewed.data.status).toBe("approved");
    const later = await collect(renewed);
    expect(sealOf(later)).toEqual({ ...sealOf(during), previous: [] });
    expect(later.data.seal.keys[0].previous).toEqual([]);
  });

  test("a per-environment key: each environment its own, the same across its renewals, new after a revocation", async () => {
    manifest = rotated([{ name: "browser-profile", scope: "env" }, { name: "shared-notes" }]);
    const one = await approved("env-one");
    const first = await collect(one.asked);
    const second = await approved("env-two");
    const other = await collect(second.asked);
    expect(sealOf(first)).toMatchObject({ version: 1, scope: "env" });
    expect(sealOf(first).key).not.toBe(sealOf(other).key);
    expect(sealOf(first, "shared-notes").key).toBe(sealOf(other, "shared-notes").key);
    // Not the shared key of the same name and version either.
    manifest = rotated([{ name: "browser-profile" }, { name: "shared-notes" }]);
    const shared = await collect((await approved("env-three")).asked);
    expect(sealOf(shared).key).not.toBe(sealOf(first).key);
    manifest = rotated([{ name: "browser-profile", scope: "env" }, { name: "shared-notes" }]);

    const renewed = await collect(await call("POST", "/grants", { body: { env: "env-one" }, headers: { "x-cloud-env-key": one.envKey } }));
    expect(sealOf(renewed).key).toBe(sealOf(first).key);

    // Revoked and approved again under the same name: a different key, and the other environment keeps its own.
    expect((await revoke(one.asked.data.id)).status).toBe(200);
    const again = await collect((await approved("env-one")).asked);
    expect(sealOf(again).key).not.toBe(sealOf(first).key);
    expect(sealOf(again, "shared-notes").key).toBe(sealOf(first, "shared-notes").key);
    const two = await collect(await call("POST", "/grants", { body: { env: "env-two" }, headers: { "x-cloud-env-key": second.envKey } }));
    expect(sealOf(two).key).toBe(sealOf(other).key);
    expect(db.sqlite.query("SELECT env, epoch FROM seal_epochs ORDER BY env").all()).toEqual([{ env: "env-one", epoch: 1 }]);
  });

  test("a grant collected while its environment is revoked is not handed out with the old per-environment key", async () => {
    manifest = rotated([{ name: "browser-profile", scope: "env" }]);
    const { asked } = await approved("env-one");
    // The revocation lands while the claim is minting (after it read the epoch).
    onMint = () => {
      onMint = null;
      db.sqlite.query("UPDATE grants SET status = 'revoked' WHERE id = ?").run(asked.data.id);
    };
    const got = await collect(asked);
    expect(got.data.status).toBe("revoked");
    expect(got.data.sealKeys).toBeUndefined();
    expect(got.data.seals).toBeUndefined();
  });
});

describe("review fixes", () => {
  test("revoking deletes the environment's Tailscale auth key too", async () => {
    const { asked } = await approved();
    await collect(asked);
    const res = await revoke(asked.data.id);
    expect(res.data).toMatchObject({ cloudflarePending: [], tailscalePending: [] });
    expect(calls.some((c) => c.method === "DELETE" && c.url === "https://ts.test/api/v2/tailnet/-/keys/ts-key-1")).toBe(true);
  });

  test("revoking drains every Cloudflare token of the environment, not just the first batch", async () => {
    const { asked } = await approved("bulk-env");
    await collect(asked);
    const now0 = now;
    for (let i = 0; i < 120; i++) {
      db.sqlite.query(
        `INSERT INTO grants (id, env, status, manifest_hash, claim_hash, code, created_at, issued_at, expires_at, renew_until, cf_token_id, cf_account_id)
         VALUES (?, 'bulk-env', 'issued', 'h', 'c', 'AAAA-AAAA', ?, ?, ?, ?, ?, ?)`
      ).run(`cg-bulk${String(i).padStart(8, "0")}`, now0, now0, now0 + 3600_000, now0 + 86400_000, `bulk-${i}`, ACCOUNT);
    }
    const res = await revoke(asked.data.id);
    expect(res.data.revoked).toHaveLength(121);
    expect(res.data.cloudflarePending).toEqual([]);
    expect(calls.filter((c) => c.method === "DELETE" && c.url.includes("/tokens/")).length).toBe(121);
  });

  test("a token minted for a claim that lost a race is recorded and deleted, retried by the sweep if needed", async () => {
    const { asked } = await approved("race-env");
    // The environment is revoked while its token is being minted; Cloudflare refuses the first delete.
    onMint = () => {
      db.sqlite.query("UPDATE grants SET status = 'revoked' WHERE id = ?").run(asked.data.id);
      deleteDown = true;
    };
    const got = await collect(asked);
    expect(got.data.status).toBe("revoked");
    expect(got.data.cloudflareToken).toBeUndefined();
    expect(db.sqlite.query("SELECT kind, id FROM orphans ORDER BY kind").all()).toEqual([
      { kind: "cloudflare", id: "cf-token-1" }, { kind: "tailscale", id: "ts-key-1" }
    ]);
    deleteDown = false;
    await worker.scheduled({}, env());
    expect(db.sqlite.query("SELECT * FROM orphans").all()).toEqual([]);
    expect(calls.filter((c) => c.method === "DELETE" && c.url.endsWith("/tokens/cf-token-1")).length).toBe(2);
  });
});

describe("second review", () => {
  test("revoking drains every Tailscale key of the environment", async () => {
    const { asked } = await approved("ts-bulk");
    await collect(asked);
    for (let i = 0; i < 120; i++) {
      db.sqlite.query(
        `INSERT INTO grants (id, env, status, manifest_hash, claim_hash, code, created_at, issued_at, expires_at, renew_until, ts_key_id)
         VALUES (?, 'ts-bulk', 'issued', 'h', 'c', 'AAAA-AAAA', ?, ?, ?, ?, ?)`
      ).run(`cg-tsbulk${String(i).padStart(8, "0")}`, now, now, now + 3600_000, now + 86400_000, `tskey-${i}`);
    }
    const res = await revoke(asked.data.id);
    expect(res.data.tailscalePending).toEqual([]);
    expect(calls.filter((c) => c.method === "DELETE" && c.url.includes("/tailnet/-/keys/")).length).toBe(121);
  });

  test("orphans that keep failing do not hold up the others", async () => {
    // 150 old Cloudflare orphans that cannot be deleted (no Cloudflare issuer), then one Tailscale orphan.
    for (let i = 0; i < 150; i++) db.sqlite.query("INSERT INTO orphans (kind, id, account_id, created_at) VALUES ('cloudflare', ?, ?, ?)").run(`old-${i}`, ACCOUNT, now - 1000 + i);
    db.sqlite.query("INSERT INTO orphans (kind, id, account_id, created_at) VALUES ('tailscale', 'ts-late', NULL, ?)").run(now);
    await worker.scheduled({}, env({ CLOUDFLARE_ISSUER_TOKEN: "" }));
    expect(db.sqlite.query("SELECT COUNT(*) AS n FROM orphans WHERE kind = 'cloudflare'").get()).toEqual({ n: 150 });
    expect(db.sqlite.query("SELECT COUNT(*) AS n FROM orphans WHERE kind = 'tailscale'").get()).toEqual({ n: 0 });
  });
});

describe("runs on Workers", () => {
  test("no fetch uses redirect: \"error\" (Workers reject it without a compatibility flag)", async () => {
    const { readdirSync, readFileSync } = await import("node:fs");
    const dir = new URL("../src/", import.meta.url);
    for (const name of readdirSync(dir)) expect(readFileSync(new URL(name, dir), "utf8")).not.toContain('redirect: "error"');
  });

  test("a redirect from Cloudflare is not followed and fails the claim", async () => {
    const { asked } = await approved("redirect-env");
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).startsWith("https://cf.test/") ? new Response(null, { status: 302, headers: { location: "https://evil.test/" } }) : real(input, init)) as typeof fetch;
    const got = await collect(asked);
    expect(got.status).toBe(502);
    expect(calls.some((c) => c.url.startsWith("https://evil.test"))).toBe(false);
  });
});

describe("revocation upstreams", () => {
  test("publishes another issuer's revocations with its own; an unreadable one fails the list", async () => {
    const { asked } = await approved("own-env");
    await collect(asked);
    await revoke(asked.data.id);
    const real = globalThis.fetch;
    let up = true;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "https://old.test/revoked") {
        return up ? new Response(JSON.stringify({ revoked: ["cg-old000000000001"] })) : new Response("down", { status: 502 });
      }
      return real(input, init);
    }) as typeof fetch;
    const res = await call("GET", "/revoked", { env: { REVOCATION_UPSTREAMS: '["https://old.test/revoked"]' } });
    expect(res.data.revoked).toEqual([asked.data.id, "cg-old000000000001"].sort());
    up = false;
    const down = await call("GET", "/revoked", { env: { REVOCATION_UPSTREAMS: "https://old.test/revoked" } });
    expect(down.status).toBe(503);
    expect((await call("GET", "/revoked")).data.revoked).toEqual([asked.data.id]);
    for (const broken of ['["https://old.test/revoked",]', "ftp://old.test/revoked", "not a url", '{"a":1}']) {
      expect((await call("GET", "/revoked", { env: { REVOCATION_UPSTREAMS: broken } })).status).toBe(503);
    }
    expect((await call("GET", "/revoked", { env: { REVOCATION_UPSTREAMS: "" } })).status).toBe(200);
  });
});

describe("notices", () => {
  test("an environment approved before mails the owner a link to its request; a stranger does not", async () => {
    const { envKey } = await approved("known-env");
    // Approving a new environment is itself reported (an alert), but its request was not mailed.
    expect(calls.filter((c) => c.url.endsWith("/email/sending/send")).map((c) => c.body.subject)).toEqual(["A new environment was approved: known-env"]);
    calls.length = 0;
    manifest = { ...MANIFEST, tokenHours: 6 };
    const again = await call("POST", "/grants", { body: { env: "known-env", note: "session 1234" }, headers: { "x-cloud-env-key": envKey } });
    expect(again.data).toMatchObject({ status: "pending", anonymous: false, notified: "sent" });
    const mail = calls.find((c) => c.url.endsWith("/email/sending/send"))!;
    expect(mail.url).toBe(`https://cf.test/client/v4/accounts/${ACCOUNT}/email/sending/send`);
    expect(mail.body).toMatchObject({ from: { address: "keys@example.com" }, to: ["owner@example.com"], subject: "Grant request from known-env" });
    expect(mail.body.text).toContain("session 1234");
    // A known environment's notice links straight to its request: one passkey touch.
    const code = again.data.code as string;
    expect(mail.body.text).toContain(`https://keys.test/#${code}`);
    expect(mail.body.html).toContain(`href="https://keys.test/#${code}"`);

    const stranger = await call("POST", "/grants", { body: { env: "new-env" } });
    expect(stranger.data.notified).toBe("not_sent_anonymous");
    expect(calls.filter((c) => c.url.endsWith("/email/sending/send"))).toHaveLength(1);
  });
});

describe("approval links", () => {
  test("the code replaces any fragment of the configured page", async () => {
    const { approvalLink } = await import("../src/notify");
    expect(approvalLink("https://keys.test/#approve", "ABCD-EFGH")).toBe("https://keys.test/#ABCD-EFGH");
    expect(approvalLink("https://keys.test/", "ABCD-EFGH")).toBe("https://keys.test/#ABCD-EFGH");
    expect(approvalLink("https://keys.test/base", "ABCD-EFGH")).toBe("https://keys.test/base#ABCD-EFGH");
  });
});

describe("the grant list", () => {
  test("needs an approver's passkey, once per challenge", async () => {
    const { asked } = await approved("listed-env");
    const options = await call("POST", "/admin/list/options");
    expect(options.status).toBe(200);
    const bad = await call("POST", "/admin/list", { body: { credential: await stranger.sign(options.data.publicKey.challenge) } });
    expect(bad.status).toBe(401);
    const used = await call("POST", "/admin/list", { body: { credential: await owner.sign(options.data.publicKey.challenge) } });
    expect(used.status).toBe(400);
    const fresh = await call("POST", "/admin/list/options");
    const list = await call("POST", "/admin/list", { body: { credential: await owner.sign(fresh.data.publicKey.challenge) } });
    expect(list.status).toBe(200);
    expect(list.data.grants.map((g: any) => g.id)).toEqual([asked.data.id]);
    expect(list.data).toMatchObject({ signingPublicKey: signing.x, cloudflare: true, tailscale: true, mail: true });
    expect(list.data.grants[0].code).toBeUndefined();
    // A list challenge does not approve anything.
    const other = await call("POST", "/grants", { body: { env: "other" } });
    const listChallenge = (await call("POST", "/admin/list/options")).data.publicKey.challenge;
    const misuse = await call("POST", `/grants/${other.data.id}/approve`, { body: { code: other.data.code, credential: await owner.sign(listChallenge) } });
    expect(misuse.status).toBe(400);
  });

  test("find shows what the request would be granted", async () => {
    const asked = await call("POST", "/grants", { body: { env: "find-me" } });
    const found = await call("POST", "/approvals/find", { body: { code: asked.data.code } });
    expect(found.data).toMatchObject({ id: asked.data.id, manifestCurrent: true, manifest: { gateway: { providers: ["openai"] } } });
    // The page draws what is asked as icon tiles in groups, from the same mapping the mails use.
    expect(found.data.permissions).toContainEqual({ kind: "gateway", items: [{ icon: "provider.openai", label: "OpenAI" }] });
    manifest = { ...MANIFEST, tokenHours: 1 };
    expect((await call("POST", "/approvals/find", { body: { code: asked.data.code } })).data.manifestCurrent).toBe(false);
  });
});

describe("pages", () => {
  test("the approval page is self-contained and never framed", async () => {
    const res = await call("GET", "/");
    expect(res.headers.get("content-type")).toContain("text/html");
    const csp = res.headers.get("content-security-policy")!;
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(res.data).toContain("navigator.credentials.get");
    expect(res.data).toContain('$("find").requestSubmit()');
    // The app's look: the agent's face, permission tiles and the signing mark.
    expect(res.data).toContain("function signMark(");
    expect(res.data).toContain("agent.claude");
    expect((await call("GET", "/healthz")).data).toEqual({ ok: true, service: "shipkey-issuer" });
  });
});

const mails = () => calls.filter((c) => c.url.endsWith("/email/sending/send")).map((c) => c.body.subject as string);
const ask = (name: string, headers: Record<string, string> = {}) => call("POST", "/grants", { body: { env: name }, headers });

describe("renewals are bounded", () => {
  test("a grant renews once with its token; a second renewal is refused and reported", async () => {
    const { asked } = await approved();
    const grant = (await collect(asked)).data;
    const first = await ask("dev-env", { "x-cloud-grant-token": grant.token });
    expect(first.data).toMatchObject({ status: "approved", renewedFrom: grant.id });
    calls.length = 0;
    const second = await ask("dev-env", { "x-cloud-grant-token": grant.token });
    expect(second.status).toBe(409);
    expect(second.data.error).toBe("already_renewed");
    expect(mails()).toEqual(["A grant token tried to renew twice: dev-env"]);
    // The same alert is not mailed again within the hour.
    expect((await ask("dev-env", { "x-cloud-grant-token": grant.token })).status).toBe(409);
    expect(mails()).toHaveLength(1);
    // The renewed grant renews in its turn.
    const next = (await collect(first)).data;
    expect((await ask("dev-env", { "x-cloud-grant-token": next.token })).data.status).toBe("approved");
  });

  test("a renewal nobody collected lapses after an hour and can be asked again", async () => {
    const { asked } = await approved();
    const grant = (await collect(asked)).data;
    const first = await ask("dev-env", { "x-cloud-grant-token": grant.token });
    now += 61 * 60_000;
    expect((await collect(first)).data.status).toBe("lapsed");
    expect((await ask("dev-env", { "x-cloud-grant-token": grant.token })).data.status).toBe("approved");
    // An approval made with a passkey waits for its session however long it takes.
    const fresh = await approved("other-env");
    now += 5 * 3600_000;
    expect((await collect(fresh.asked)).data.status).toBe("issued");
  });

  test("an environment holds a limited number of live grants: a loop cannot mint without end", async () => {
    const { envKey } = await approved();
    const limit = { MAX_LIVE_GRANTS: "3" };
    // The approved request itself counts; two more containers fit.
    for (let i = 0; i < 2; i++) expect((await call("POST", "/grants", { body: { env: "dev-env" }, headers: { "x-cloud-env-key": envKey }, env: limit })).data.status).toBe("approved");
    calls.length = 0;
    const over = await call("POST", "/grants", { body: { env: "dev-env" }, headers: { "x-cloud-env-key": envKey }, env: limit });
    expect(over.status).toBe(429);
    expect(over.data.error).toBe("too_many_live_grants");
    expect(mails()).toEqual(["An environment reached a limit: dev-env"]);
    // Nothing waits for the owner because of it, and nothing was minted.
    expect(db.sqlite.query("SELECT COUNT(*) AS n FROM grants WHERE status = 'pending'").get()).toEqual({ n: 0 });
    expect(minted).toBe(0);
    // Uncollected renewals lapse, and the environment can ask again.
    now += 61 * 60_000;
    expect((await call("POST", "/grants", { body: { env: "dev-env" }, headers: { "x-cloud-env-key": envKey }, env: limit })).data.status).toBe("approved");
  });
});

describe("the waiting queue", () => {
  test("one mail per environment; approving one request approves the others that came with the environment key", async () => {
    const { envKey } = await approved("known-env");
    manifest = { ...MANIFEST, tokenHours: 6 };
    calls.length = 0;
    const a = await ask("known-env", { "x-cloud-env-key": envKey });
    const b = await ask("known-env", { "x-cloud-env-key": envKey });
    const c = await ask("known-env", { "x-cloud-env-key": envKey });
    expect([a, b, c].map((r) => r.data.notified)).toEqual(["sent", "not_sent_duplicate", "not_sent_duplicate"]);
    expect(mails()).toEqual(["Grant request from known-env"]);
    const options = await call("POST", `/grants/${a.data.id}/approve/options`, { body: { code: a.data.code } });
    const done = await call("POST", `/grants/${a.data.id}/approve`, { body: { code: a.data.code, credential: await owner.sign(options.data.publicKey.challenge) } });
    expect(done.status).toBe(200);
    expect(done.data.envKeyValue).toBeUndefined();
    for (const other of [b, c]) {
      const got = await collect(other);
      expect(got.data).toMatchObject({ status: "issued", renewedFrom: `with:${a.data.id}`, approvedBy: "passkey:owner" });
    }
  });

  test("a stranger's request is not approved along with another's", async () => {
    const first = await ask("new-env");
    const second = await ask("new-env");
    expect(second.data.env).toBe("new-env-2");
    const options = await call("POST", `/grants/${first.data.id}/approve/options`, { body: { code: first.data.code } });
    await call("POST", `/grants/${first.data.id}/approve`, { body: { code: first.data.code, credential: await owner.sign(options.data.publicKey.challenge) } });
    expect((await collect(second)).data.status).toBe("pending");
  });

  test("a known environment has its own share of the queue, and its requests lapse after a day", async () => {
    const { envKey } = await approved("known-env");
    const other = await approved("other-env");
    manifest = { ...MANIFEST, tokenHours: 6 };
    for (let i = 0; i < 10; i++) expect((await ask("known-env", { "x-cloud-env-key": envKey })).status).toBe(201);
    calls.length = 0;
    const over = await ask("known-env", { "x-cloud-env-key": envKey });
    expect(over.status).toBe(429);
    expect(mails()).toEqual(["An environment reached a limit: known-env"]);
    // Another environment is not held up by it.
    const theirs = await ask("other-env", { "x-cloud-env-key": other.envKey });
    expect(theirs.data.status).toBe("pending");
    now += 23 * 3600_000;
    expect((await collect(theirs)).data.status).toBe("pending");
    now += 2 * 3600_000;
    expect((await collect(theirs)).data).toMatchObject({ status: "lapsed", endedBy: "timeout" });
    expect((await ask("known-env", { "x-cloud-env-key": envKey })).status).toBe(201);
  });
});

describe("minting apart from the claim", () => {
  test("with x-grant-partial a Cloudflare failure leaves only the token out; the grant mints it later, once", async () => {
    const { asked } = await approved();
    cloudflareDown = true;
    const got = await call("GET", `/grants/${asked.data.id}`, { headers: { "x-grant-claim": asked.data.claim, "x-grant-partial": "1" } });
    expect(got.status).toBe(200);
    expect(got.data).toMatchObject({ status: "issued", cloudflare: "failed", cloudflareToken: null, r2: null, tailscaleAuthKey: "tskey-auth-test" });
    expect(got.data.gatewayToken).toMatch(/^sk1\./);
    const mint = (token: string, kind = "cloudflare") => call("POST", `/grants/${asked.data.id}/mint/${kind}`, { headers: { "x-cloud-grant-token": token } });
    expect((await mint(got.data.token)).status).toBe(502);
    cloudflareDown = false;
    expect((await mint("cg_wrong")).status).toBe(401);
    const done = await mint(got.data.token);
    expect(done.status).toBe(200);
    expect(done.data).toMatchObject({ cloudflareToken: "cf-value-1", cloudflareAccountId: ACCOUNT, r2: { accessKeyId: "cf-token-1", buckets: ["browser-profiles"] } });
    expect((await mint(got.data.token)).status).toBe(409);
    expect((await mint(got.data.token, "tailscale")).status).toBe(409);
    expect(minted).toBe(1);
    // It expires with the grant and is deleted like any other.
    const body = calls.find((c) => c.method === "POST" && c.url.endsWith("/tokens"))!.body;
    expect(Date.parse(body.expires_on)).toBe(Math.floor(Date.parse(got.data.expiresAt) / 1000) * 1000);
    const res = await revoke(asked.data.id);
    expect(res.data.cloudflarePending).toEqual([]);
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.url.split("/").pop())).toContain("cf-token-1");
  });

  test("a deployment that mints on demand mints nothing at the claim", async () => {
    const { asked } = await approved();
    const got = await call("GET", `/grants/${asked.data.id}`, { headers: { "x-grant-claim": asked.data.claim }, env: { MINT_ON_DEMAND: "true" } });
    expect(got.data).toMatchObject({ status: "issued", cloudflare: "on_demand", tailscale: "on_demand", cloudflareToken: null, tailscaleAuthKey: null });
    expect(minted).toBe(0);
    const ts = await call("POST", `/grants/${asked.data.id}/mint/tailscale`, { headers: { "x-cloud-grant-token": got.data.token } });
    expect(ts.data).toEqual({ tailscaleAuthKey: "tskey-auth-test" });
    const cf = await call("POST", `/grants/${asked.data.id}/mint/cloudflare`, { headers: { "x-cloud-grant-token": got.data.token } });
    expect(cf.data.cloudflareToken).toBe("cf-value-1");
    const row = db.sqlite.query("SELECT parts, cf_token_id, ts_key_id FROM grants WHERE id = ?").get(asked.data.id) as any;
    expect(JSON.parse(row.parts)).toMatchObject({ cloudflare: { tokenId: "cf-token-1" }, tailscale: { keyId: "ts-key-1" } });
    // A changed manifest mints nothing for grants issued before it.
    const second = await approved("second-env");
    const other = await call("GET", `/grants/${second.asked.data.id}`, { headers: { "x-grant-claim": second.asked.data.claim }, env: { MINT_ON_DEMAND: "true" } });
    manifest = { ...MANIFEST, tokenHours: 6 };
    expect((await call("POST", `/grants/${second.asked.data.id}/mint/cloudflare`, { headers: { "x-cloud-grant-token": other.data.token } })).status).toBe(409);
  });

  test("a token minted for a claim whose record was lost is found by its name and deleted", async () => {
    const { asked } = await approved();
    await collect(asked);
    const old = new Date(now - 3600_000).toISOString();
    listed = [
      { id: "cf-token-1", name: `grant dev-env ${asked.data.id}`, issued_on: old },             // recorded
      { id: "cf-lost", name: `grant dev-env ${asked.data.id}`, issued_on: old },                // same grant, no record
      { id: "cf-fresh", name: `grant dev-env ${asked.data.id}`, issued_on: new Date(now).toISOString() },   // may still be writing
      { id: "cf-other-issuer", name: "grant dev-env cg-0000000000000000ffff", issued_on: old }, // not our grant
      { id: "cf-unrelated", name: "deploy token", issued_on: old }
    ];
    await worker.scheduled({}, env());
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.url.split("/").pop())).toEqual(["cf-lost"]);
  });

  test("cleanup that keeps failing is mailed, not only logged", async () => {
    const { asked } = await approved();
    await collect(asked);
    deleteDown = true;
    await revoke(asked.data.id);
    calls.length = 0;
    await worker.scheduled({}, env());
    await worker.scheduled({}, env());
    expect(mails()).toEqual(["Minted credentials could not be deleted: sweep"]);
    // Alerts can be switched off by kind.
    now += 7 * 3600_000;
    calls.length = 0;
    await worker.scheduled({}, env({ ALERT_EVENTS: "renewal_refused" }));
    expect(mails()).toEqual([]);
  });
});

const approve = async (asked: { data: any }) => {
  const options = await call("POST", `/grants/${asked.data.id}/approve/options`, { body: { code: asked.data.code } });
  return call("POST", `/grants/${asked.data.id}/approve`, { body: { code: asked.data.code, credential: await owner.sign(options.data.publicKey.challenge) } });
};

describe("manifest profiles", () => {
  const BROWSER = { tokenHours: 2, renewDays: 1, seal: { names: ["browser-profile"] } };
  const withProfiles = (browser: unknown = BROWSER) => ({ ...MANIFEST, seal: undefined, profiles: { browser } });

  test("a request for a profile is granted that profile's manifest, and renews into it", async () => {
    manifest = withProfiles();
    const asked = await call("POST", "/grants", { body: { env: "browser-env", profile: "browser" } });
    expect(asked.status).toBe(201);
    const found = await call("POST", "/approvals/find", { body: { code: asked.data.code } });
    expect(found.data).toMatchObject({ profile: "browser", manifest: { tokenHours: 2, cloudflare: [] } });
    expect(found.data.manifest.gateway).toBeUndefined();
    const done = await approve(asked);
    const got = await collect(asked);
    expect(got.data).toMatchObject({ status: "issued", profile: "browser" });
    expect(got.data.gatewayToken).toBeFalsy();
    expect(got.data.cloudflareToken).toBeFalsy();
    expect(Object.keys(got.data.sealKeys)).toEqual(["browser-profile"]);
    // The environment key remembers the profile: a renewal that names none stays in it.
    const again = await ask("browser-env", { "x-cloud-env-key": done.data.envKeyValue });
    expect(again.data).toMatchObject({ status: "approved", profile: "browser" });
    expect((await collect(again)).data.gatewayToken).toBeFalsy();
  });

  test("an approval for one profile is not one for another, and changing one leaves the others' approvals alone", async () => {
    manifest = withProfiles();
    const { envKey } = await approved("plain-env");
    const browser = await call("POST", "/grants", { body: { env: "browser-env", profile: "browser" } });
    const browserKey = (await approve(browser)).data.envKeyValue;
    // The plain environment cannot move itself to the profile without an approval.
    const moved = await call("POST", "/grants", { body: { env: "plain-env", profile: "browser" }, headers: { "x-cloud-env-key": envKey } });
    expect(moved.data).toMatchObject({ status: "pending", profile: "browser" });
    // The profile changes: its environment asks again, the plain one renews as before.
    manifest = withProfiles({ ...BROWSER, tokenHours: 3 });
    expect((await ask("plain-env", { "x-cloud-env-key": envKey })).data.status).toBe("approved");
    expect((await ask("browser-env", { "x-cloud-env-key": browserKey })).data.status).toBe("pending");
  });

  test("a profile the manifest does not have is refused; one that is removed ends its renewals", async () => {
    manifest = withProfiles();
    expect((await call("POST", "/grants", { body: { env: "x-env", profile: "nope" } })).status).toBe(400);
    expect((await call("POST", "/grants", { body: { env: "x-env", profile: "../x" } })).status).toBe(400);
    const browser = await call("POST", "/grants", { body: { env: "browser-env", profile: "browser" } });
    const key = (await approve(browser)).data.envKeyValue;
    manifest = MANIFEST;
    const gone = await ask("browser-env", { "x-cloud-env-key": key });
    expect(gone.status).toBe(409);
    expect((await collect(browser)).status).toBe(409);
  });
});

describe("capabilities", () => {
  const SEND = { mode: "standing", description: "Send mail from the product domains", tokenHours: 12, renewDays: 7,
    cloudflare: [{ scope: "account", permissions: ["Workers Scripts Read"] }] };
  const ZONE = { mode: "once", tokenHours: 2, renewDays: 1, cloudflare: [{ scope: "zones", permissions: ["Workers Scripts Read"] }] };
  const withCaps = (send: unknown = SEND) => ({ ...MANIFEST, capabilities: { "email-send": send, "zone.write": ZONE } });
  const askCap = (name: string, capability: string, headers: Record<string, string>) =>
    call("POST", "/grants", { body: { env: name, capability }, headers });

  test("only a known environment asks; a stranger, an unknown name or a profile with it is refused", async () => {
    manifest = withCaps();
    expect((await askCap("new-env", "email-send", {})).data.error).toBe("capability_needs_grant");
    const { envKey } = await approved("dev-env");
    expect((await askCap("dev-env", "nope", { "x-cloud-env-key": envKey })).status).toBe(400);
    const both = await call("POST", "/grants", { body: { env: "dev-env", capability: "email-send", profile: "x" }, headers: { "x-cloud-env-key": envKey } });
    expect(both.status).toBe(400);
  });

  test("a standing capability waits for one approval, then the environment's other containers get it by themselves", async () => {
    manifest = withCaps();
    const { envKey } = await approved("dev-env");
    calls.length = 0;
    const asked = await askCap("dev-env", "email-send", { "x-cloud-env-key": envKey });
    expect(asked.data).toMatchObject({ status: "pending", profile: "cap:email-send" });
    expect(mails().length).toBe(1);
    const found = await call("POST", "/approvals/find", { body: { code: asked.data.code } });
    expect(found.data.capability).toMatchObject({ name: "email-send", mode: "standing", description: "Send mail from the product domains" });
    const done = await approve(asked);
    expect(done.status).toBe(200);
    expect(done.data.envKeyValue).toBeUndefined();
    const got = await collect(asked);
    expect(got.data).toMatchObject({ status: "issued", profile: "cap:email-send" });
    expect(got.data.cloudflareToken).toBeTruthy();
    expect(got.data.gatewayToken).toBeFalsy();
    // Another container: approved at once with the environment key.
    const next = await askCap("dev-env", "email-send", { "x-cloud-env-key": envKey });
    expect(next.data.status).toBe("approved");
    // The environment's own grant still renews with its key, in the plain manifest.
    const plain = await ask("dev-env", { "x-cloud-env-key": envKey });
    expect(plain.data).toMatchObject({ status: "approved", profile: null });
  });

  test("changing a capability makes only that capability ask again; the grant and the other capabilities stay", async () => {
    manifest = withCaps();
    const { envKey } = await approved("dev-env");
    await approve(await askCap("dev-env", "email-send", { "x-cloud-env-key": envKey }));
    manifest = withCaps({ ...SEND, cloudflare: [{ scope: "account", permissions: ["Workers Scripts Read", "Renamed Group"] }] });
    expect((await askCap("dev-env", "email-send", { "x-cloud-env-key": envKey })).data.status).toBe("pending");
    expect((await ask("dev-env", { "x-cloud-env-key": envKey })).data.status).toBe("approved");
  });

  test("a once capability is never approved by itself and is not renewed with its token", async () => {
    manifest = withCaps();
    const { envKey } = await approved("dev-env");
    const asked = await askCap("dev-env", "zone.write", { "x-cloud-env-key": envKey });
    await approve(asked);
    const got = await collect(asked);
    expect(got.data.status).toBe("issued");
    expect((await askCap("dev-env", "zone.write", { "x-cloud-env-key": envKey })).data.status).toBe("pending");
    const renew = await askCap("dev-env", "zone.write", { "x-cloud-grant-token": got.data.token });
    expect(renew.data.status).toBe("pending");
  });

  test("a grant's token gets a standing capability once at a time; the capability's own token renews it once", async () => {
    manifest = withCaps({ ...SEND, tokenHours: 1 });
    const { asked: first, envKey } = await approved("dev-env");
    const grantToken = (await collect(first)).data.token as string;
    await approve(await askCap("dev-env", "email-send", { "x-cloud-env-key": envKey }));
    calls.length = 0;
    const withToken = await askCap("dev-env", "email-send", { "x-cloud-grant-token": grantToken });
    expect(withToken.data.status).toBe("approved");
    // The same token again while that one is live: refused, and the owner hears of it.
    const twice = await askCap("dev-env", "email-send", { "x-cloud-grant-token": grantToken });
    expect(twice.status).toBe(409);
    expect(twice.data.error).toBe("capability_already_given");
    expect(mails().length).toBe(1);
    const capToken = (await collect(withToken)).data.token as string;
    expect((await askCap("dev-env", "email-send", { "x-cloud-grant-token": grantToken })).status).toBe(409);
    // The capability's own token renews it once, like any grant, and gets no other capability by itself.
    expect((await askCap("dev-env", "email-send", { "x-cloud-grant-token": capToken })).data.status).toBe("approved");
    expect((await askCap("dev-env", "email-send", { "x-cloud-grant-token": capToken })).data.error).toBe("already_renewed");
    // The environment key asks as often as its containers need.
    for (let i = 0; i < 3; i++) expect((await askCap("dev-env", "email-send", { "x-cloud-env-key": envKey })).data.status).toBe("approved");
    // Once the capability's grant has expired, the environment's grant may get it again.
    now += 2 * 3600_000;
    expect((await askCap("dev-env", "email-send", { "x-cloud-grant-token": grantToken })).data.status).toBe("approved");
  });

  test("revoking the environment ends its standing capabilities", async () => {
    manifest = withCaps();
    const { asked: first, envKey } = await approved("dev-env");
    await approve(await askCap("dev-env", "email-send", { "x-cloud-env-key": envKey }));
    expect((await revoke(first.data.id)).status).toBe(200);
    const rows = await db.prepare("SELECT COUNT(*) AS n FROM env_caps").first<{ n: number }>();
    expect(rows!.n).toBe(0);
  });
});

describe("standing capabilities chosen on the approval page", () => {
  const HAYA = { mode: "standing", description: "Hayabuild", default: true, effect: "runs iOS builds", tier: "green", jwt: { audiences: ["api.haya.build"] } };
  const ASC = { mode: "standing", description: "App Store Connect", gateway: { providers: ["asc"] } };
  const MAIL = { mode: "standing", description: "Send mail", cloudflare: [{ scope: "account", permissions: ["Workers Scripts Read"] }] };
  const DNS = { mode: "once", cloudflare: [{ scope: "zones", permissions: ["Workers Scripts Read"] }] };
  const withParts = (over: Record<string, unknown> = {}) => ({ ...MANIFEST, capabilities: { "haya": HAYA, "asc.api": ASC, "mail": MAIL, "dns": DNS, ...over } });
  const askWith = (name: string, capabilities: unknown, headers: Record<string, string> = {}) =>
    call("POST", "/grants", { body: { env: name, capabilities }, headers });
  const approveWith = async (asked: { data: any }, capabilities?: unknown, signed = capabilities) => {
    const options = await call("POST", `/grants/${asked.data.id}/approve/options`, { body: { code: asked.data.code, capabilities: signed } });
    if (options.status !== 200) return options;
    return call("POST", `/grants/${asked.data.id}/approve`, { body: { code: asked.data.code, capabilities, credential: await owner.sign(options.data.publicKey.challenge) } });
  };

  test("the page offers the standing capabilities, ticked as the session asked and by default", async () => {
    manifest = withParts();
    const asked = await askWith("dev-env", ["asc.api", "nope", "dns"]);
    expect(asked.data.wantedCapabilities).toEqual(["asc.api"]);
    const found = await call("POST", "/approvals/find", { body: { code: asked.data.code } });
    expect(found.data.choices.map((c: any) => [c.name, c.checked, c.state])).toEqual([
      ["asc.api", true, "none"], ["haya", true, "none"], ["mail", false, "none"]
    ]);
    expect(found.data.choices[0].manifest.gateway.providers).toEqual(["asc"]);
    // Each choice says what it does and its tier; one the manifest leaves unrated is red.
    expect(found.data.choices.map((c: any) => [c.name, c.effect, c.tier])).toEqual([
      ["asc.api", "", "red"], ["haya", "runs iOS builds", "green"], ["mail", "", "red"]
    ]);
  });

  test("what is ticked is signed, held by the environment and folded into its grant", async () => {
    manifest = withParts();
    const asked = await askWith("dev-env", ["asc.api"]);
    // A list other than the one signed does not verify.
    expect((await approveWith(asked, ["asc.api", "mail"], ["asc.api"])).status).toBe(401);
    const again = await askWith("dev-env", ["asc.api"]);
    const done = await approveWith(again, ["asc.api", "haya"]);
    expect(done.status).toBe(200);
    const got = await collect(again);
    expect(got.data.capabilities).toEqual({ held: ["asc.api", "haya"], changed: [] });
    expect(got.data.gatewayProviders).toEqual(["asc", "openai"]);
    expect(Object.keys(got.data.jwtTokens)).toEqual(["api.haya.build"]);
    // A new container of the environment gets the same by itself.
    const next = await ask("dev-env", { "x-cloud-env-key": done.data.envKeyValue });
    expect(next.data.status).toBe("approved");
    expect((await collect(next)).data.gatewayProviders).toEqual(["asc", "openai"]);
  });

  test("a changed capability drops out alone; the grant renews, and the next approval offers it again", async () => {
    manifest = withParts();
    const asked = await askWith("dev-env", []);
    const done = await approveWith(asked, ["asc.api", "haya"]);
    manifest = withParts({ "asc.api": { ...ASC, gateway: { providers: ["asc", "openrouter"] } } });
    const next = await ask("dev-env", { "x-cloud-env-key": done.data.envKeyValue });
    expect(next.data.status).toBe("approved");
    const got = await collect(next);
    expect(got.data.capabilities).toEqual({ held: ["haya"], changed: ["asc.api"] });
    expect(got.data.gatewayProviders).toEqual(["openai"]);
    // Adding a capability to the manifest stops nobody either.
    manifest = withParts({ "asc.api": { ...ASC, gateway: { providers: ["asc", "openrouter"] } }, "new.one": { mode: "standing", jwt: { audiences: ["x.example"] } } });
    expect((await ask("dev-env", { "x-cloud-env-key": done.data.envKeyValue })).data.status).toBe("approved");
  });

  test("unticking takes a capability away; an approval that sends no list keeps what is held", async () => {
    manifest = withParts();
    const first = await approveWith(await askWith("dev-env", []), ["asc.api", "mail"]);
    const envKey = first.data.envKeyValue;
    const caps = async () => (await db.prepare("SELECT cap FROM env_caps WHERE env = 'dev-env' AND renew_until > ? ORDER BY cap").bind(now).all<{ cap: string }>()).results.map((r) => r.cap);
    expect(await caps()).toEqual(["asc.api", "mail"]);
    // The environment asks to be approved again (its grant manifest changed): an approval without a list (an older
    // approval app) keeps what it holds; one with a list holds exactly that.
    const again = async () => {
      await db.prepare("UPDATE env_keys SET manifest_hash = 'old'").run();
      const pending = await ask("dev-env", { "x-cloud-env-key": envKey });
      expect(pending.data.status).toBe("pending");
      return pending;
    };
    expect((await approve(await again())).status).toBe(200);
    expect(await caps()).toEqual(["asc.api", "mail"]);
    expect((await approveWith(await again(), ["mail"])).status).toBe(200);
    expect(await caps()).toEqual(["mail"]);
    expect((await approveWith(await again(), [])).status).toBe(200);
    expect(await caps()).toEqual([]);
  });

  test("a standing capability's own grant stops renewing once it is unticked", async () => {
    manifest = withParts();
    const first = await approveWith(await askWith("dev-env", []), ["mail"]);
    const envKey = first.data.envKeyValue;
    const cap = await call("POST", "/grants", { body: { env: "dev-env", capability: "mail" }, headers: { "x-cloud-env-key": envKey } });
    expect(cap.data.status).toBe("approved");
    const held = await collect(cap);
    expect(held.data.status).toBe("issued");
    await db.prepare("UPDATE env_keys SET manifest_hash = 'old'").run();
    expect((await approveWith(await ask("dev-env", { "x-cloud-env-key": envKey }), [])).status).toBe(200);
    const renew = await call("POST", "/grants", { body: { env: "dev-env", capability: "mail" }, headers: { "x-cloud-grant-token": held.data.token } });
    expect(renew.data.status).toBe("pending");
  });

  test("a green capability stays held while it is used, up to 90 days after its approval; others keep their window", async () => {
    manifest = withParts();
    const first = await approveWith(await askWith("dev-env", []), ["haya", "mail"]);
    const envKey = first.data.envKeyValue;
    const until = async () => Object.fromEntries((await db.prepare("SELECT cap, renew_until FROM env_caps").all<any>()).results.map((r: any) => [r.cap, r.renew_until]));
    const before = await until();
    const start = now;
    now += 3 * 86_400_000;
    expect((await collect(await ask("dev-env", { "x-cloud-env-key": envKey }))).data.status).toBe("issued");
    const after = await until();
    expect(after.haya).toBeGreaterThan(before.haya);
    expect(after.mail).toBe(before.mail);
    // Collecting the capability's own grant is a use too; asking for it without collecting is not.
    now += 86_400_000;
    const own = await call("POST", "/grants", { body: { env: "dev-env", capability: "haya" }, headers: { "x-cloud-env-key": envKey } });
    expect((await until()).haya).toBe(after.haya);
    expect((await collect(own)).data.status).toBe("issued");
    expect((await until()).haya).toBeGreaterThan(after.haya);
    // Used every few days, it is still capped at 90 days after the approval.
    for (let i = 0; i < 40; i++) {
      now += 3 * 86_400_000;
      if ((await until()).haya <= now) break;
      await db.prepare("UPDATE env_keys SET renew_until = ?").bind(now + 86_400_000).run();
      await collect(await ask("dev-env", { "x-cloud-env-key": envKey }));
    }
    expect((await until()).haya).toBeLessThanOrEqual(start + 90 * 86_400_000);
  });

  test("a capability's own request takes no list, and an unknown or once capability cannot be ticked", async () => {
    manifest = withParts();
    const asked = await askWith("dev-env", []);
    expect((await approveWith(asked, ["dns"])).data.error).toBe("manifest_changed");
    const { envKey } = await approved("other-env");
    const cap = await call("POST", "/grants", { body: { env: "other-env", capability: "mail" }, headers: { "x-cloud-env-key": envKey } });
    expect((await approveWith(cap, ["mail"])).data.error).toBe("capabilities_invalid");
  });
});

describe("what a request costs", () => {
  const paid = () => { manifest = { ...(manifest as any), capabilities: { "spend.paid": { mode: "once", effect: "spends money", tier: "red", gateway: { providers: ["fal"] } } } } as any; };
  const spend = { limitUsd: 8, estimateUsd: 5, services: ["runpod", "fal"] };

  test("the task and the amount go with the request, onto the page and into the mail", async () => {
    paid();
    const { envKey } = await approved("dev-env");
    calls.length = 0;
    const asked = await call("POST", "/grants", { body: { env: "dev-env", capability: "spend.paid", why: "six shots", title: " Render\n test ", spend }, headers: { "x-cloud-env-key": envKey } });
    expect(asked.data).toMatchObject({ status: "pending", title: "Render test", spend });
    const found = await call("POST", "/approvals/find", { body: { code: asked.data.code } });
    expect(found.data).toMatchObject({ title: "Render test", spend });
    const mail = calls.filter((c) => c.url.endsWith("/email/sending/send")).map((c) => c.body)[0];
    expect(mail.subject).toContain("$8 · runpod, fal");
    expect(mail.subject).toContain("Render test");
    // A later reason changes the reason only.
    const later = await call("POST", `/grants/${asked.data.id}/why`, { body: { why: "seven shots", title: "x", spend: { limitUsd: 1 } }, headers: { "x-grant-claim": asked.data.claim } });
    expect(later.data).toMatchObject({ why: "seven shots", title: "Render test", spend });
  });

  test("a malformed amount is refused, and none is null", async () => {
    paid();
    const { envKey } = await approved("dev-env");
    const ask = (value: unknown) => call("POST", "/grants", { body: { env: "dev-env", capability: "spend.paid", spend: value }, headers: { "x-cloud-env-key": envKey } });
    for (const bad of ["$8", [], {}, { limitUsd: "8" }, { limitUsd: -1 }, { limitUsd: 5, estimateUsd: 9 }, { limitUsd: 5, services: "fal" }, { limitUsd: 5, services: ["Not A Name"] }]) {
      expect((await ask(bad)).data.error).toBe("spend_invalid");
    }
    expect((await ask(undefined)).data).toMatchObject({ title: null, spend: null });
  });
});

describe("why an agent asks", () => {
  const sent = () => calls.filter((c) => c.url.endsWith("/email/sending/send")).map((c) => c.body);

  test("the reason and the account go with the request, into the mail and onto the page", async () => {
    const { envKey } = await approved("dev-env");
    await db.prepare("UPDATE env_keys SET manifest_hash = 'old'").run();
    calls.length = 0;
    const asked = await call("POST", "/grants", { body: { env: "dev-env", why: "  new product\n Tuwa: DNS and mail  ", account: "yu@example.com<x>" }, headers: { "x-cloud-env-key": envKey } });
    expect(asked.data).toMatchObject({ status: "pending", why: "new product Tuwa: DNS and mail", account: "yu@example.comx" });
    expect(sent()[0].text).toContain("new product Tuwa: DNS and mail");
    expect(sent()[0].text).toContain("yu@example.comx");
    const found = await call("POST", "/approvals/find", { body: { code: asked.data.code } });
    expect(found.data.why).toBe("new product Tuwa: DNS and mail");
  });

  test("a waiting request is explained with its claim; one mailed without a reason is mailed once more", async () => {
    const { envKey } = await approved("dev-env");
    await db.prepare("UPDATE env_keys SET manifest_hash = 'old'").run();
    calls.length = 0;
    const asked = await call("POST", "/grants", { body: { env: "dev-env" }, headers: { "x-cloud-env-key": envKey } });
    expect(sent().length).toBe(1);
    const why = (claim: string, text: unknown) => call("POST", `/grants/${asked.data.id}/why`, { body: { why: text }, headers: { "x-grant-claim": claim } });
    expect((await why("wrong", "x")).status).toBe(403);
    expect((await why(asked.data.claim, "  ")).status).toBe(400);
    const done = await why(asked.data.claim, "ledger report for the 8am brief");
    expect(done.data.why).toBe("ledger report for the 8am brief");
    expect(sent().length).toBe(2);
    expect(sent()[1].text).toContain("ledger report for the 8am brief");
    // Explaining again changes the page, not the inbox.
    await why(asked.data.claim, "ledger report, and the Tuwa check");
    expect(sent().length).toBe(2);
    await approve(asked);
    expect((await why(asked.data.claim, "late")).status).toBe(409);
  });

  test("two reasons at once mail the owner once", async () => {
    const { envKey } = await approved("dev-env");
    await db.prepare("UPDATE env_keys SET manifest_hash = 'old'").run();
    calls.length = 0;
    const asked = await call("POST", "/grants", { body: { env: "dev-env" }, headers: { "x-cloud-env-key": envKey } });
    const why = (text: string) => call("POST", `/grants/${asked.data.id}/why`, { body: { why: text }, headers: { "x-grant-claim": asked.data.claim } });
    const both = await Promise.all([why("first"), why("second")]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect(sent().length).toBe(2);
  });

  test("an enrolled environment's reason keeps the enrolment wording", async () => {
    const options = await call("POST", "/admin/enroll/options", { body: {} });
    const made = await call("POST", "/admin/enroll", { body: { credential: await owner.sign(options.data.publicKey.challenge) } });
    calls.length = 0;
    const asked = await ask("fresh-env", { "x-cloud-enroll-code": made.data.code });
    expect(sent().length).toBe(1);
    await call("POST", `/grants/${asked.data.id}/why`, { body: { why: "new product" }, headers: { "x-grant-claim": asked.data.claim } });
    expect(sent().length).toBe(2);
    expect(sent()[1].text).toContain(ENROLLED_REASON);
    expect(sent()[1].text).not.toContain("approval window is over");
  });
});

describe("enrolment codes", () => {
  const code = async (body: Record<string, unknown> = {}, signer = owner) => {
    const options = await call("POST", "/admin/enroll/options", { body });
    return call("POST", "/admin/enroll", { body: { ...body, credential: await signer.sign(options.data.publicKey.challenge) } });
  };

  test("only an approver makes one; it puts one new environment's request with the known ones, once", async () => {
    expect((await code({}, stranger)).status).toBe(401);
    const made = await code();
    expect(made.status).toBe(200);
    expect(made.data.code).toMatch(/^ce_/);
    const stored = await db.prepare("SELECT code_hash FROM enroll_codes").all<{ code_hash: string }>();
    expect(stored.results.length).toBe(1);
    expect(stored.results[0].code_hash).not.toBe(made.data.code);
    calls.length = 0;
    const asked = await ask("fresh-env", { "x-cloud-enroll-code": made.data.code });
    expect(asked.status).toBe(201);
    expect(asked.data).toMatchObject({ status: "pending", notified: "sent" });
    expect(mails()).toEqual(["Grant request from fresh-env"]);
    // It still needs the approval, and outlives the strangers' hour.
    now += 2 * 3600_000;
    expect((await collect(asked)).data.status).toBe("pending");
    expect((await approve(asked)).status).toBe(200);
    expect((await collect(asked)).data.status).toBe("issued");
    // Used up.
    expect((await ask("second-env", { "x-cloud-enroll-code": made.data.code })).status).toBe(403);
  });

  test("an expired code is refused; a code made for a profile asks for that profile", async () => {
    manifest = { ...MANIFEST, profiles: { browser: { tokenHours: 2, renewDays: 1 } } };
    const old = await code({ hours: 1 });
    now += 2 * 3600_000;
    expect((await ask("late-env", { "x-cloud-enroll-code": old.data.code })).data.error).toBe("enroll_code_invalid");
    expect((await call("POST", "/admin/enroll/options", { body: { profile: "nope" } })).status).toBe(400);
    const made = await code({ profile: "browser" });
    expect(made.data.profile).toBe("browser");
    const asked = await ask("browser-env", { "x-cloud-enroll-code": made.data.code });
    expect(asked.data.profile).toBe("browser");
    // A challenge for one profile does not make a code for another.
    const options = await call("POST", "/admin/enroll/options", { body: { profile: "browser" } });
    const swapped = await call("POST", "/admin/enroll", { body: { credential: await owner.sign(options.data.publicKey.challenge) } });
    expect(swapped.status).toBe(400);
  });

  test("with ANONYMOUS_REQUESTS=false a new environment needs a code; known ones do not", async () => {
    const { envKey } = await approved("known-env");
    const closed = { env: { ANONYMOUS_REQUESTS: "false" } };
    const refused = await call("POST", "/grants", { body: { env: "new-env" }, ...closed });
    expect(refused.status).toBe(403);
    expect(refused.data.error).toBe("enroll_code_required");
    expect((await call("POST", "/grants", { body: { env: "known-env" }, headers: { "x-cloud-env-key": envKey }, ...closed })).status).toBe(201);
    const made = await code();
    expect((await call("POST", "/grants", { body: { env: "new-env" }, headers: { "x-cloud-enroll-code": made.data.code }, ...closed })).status).toBe(201);
  });
});

describe("weekly digest", () => {
  const MONDAY = Date.UTC(2026, 11, 7, 0, 20);   // 09:20 in Tokyo
  const digests = () => mails().filter((s) => s.startsWith("Grants "));

  test("on Monday morning one mail looks back over the week; a second run, or another day, sends nothing", async () => {
    now = MONDAY - 2 * 86_400_000;
    const { envKey } = await approved("dev-env");
    await call("POST", "/grants", { body: { env: "dev-env" }, headers: { "x-cloud-env-key": envKey } });
    await call("POST", "/grants", { body: { env: "other-env" } });
    now = MONDAY - 3_600_000;   // Sunday night in UTC, Monday morning has not come yet
    await worker.scheduled({}, env());
    expect(digests()).toEqual([]);
    now = MONDAY;
    await worker.scheduled({}, env());
    await worker.scheduled({}, env());
    expect(digests()).toEqual(["Grants 2026-11-30 – 2026-12-07: 1 approved (0 red)"]);
    const mail = calls.find((c) => String(c.body?.subject).startsWith("Grants "))!.body;
    expect(mail.text).toContain("Renewed by themselves");
    expect(mail.text).toContain("2: rejected 0, lapsed unanswered 1, still waiting 0");
    expect(mail.text).toContain("Usage");
    now = MONDAY + 86_400_000;
    await worker.scheduled({}, env());
    expect(digests()).toHaveLength(1);
  });

  test("an approval is counted in the week it was given, whenever it was asked", async () => {
    now = MONDAY - 86_400_000;
    const { asked } = await approved("late-env");
    // Asked nine days ago, approved yesterday.
    await db.prepare("UPDATE grants SET created_at = ? WHERE id = ?").bind(MONDAY - 9 * 86_400_000, asked.data.id).run();
    now = MONDAY;
    await worker.scheduled({}, env());
    expect(digests()).toEqual(["Grants 2026-11-30 – 2026-12-07: 1 approved (0 red)"]);
  });

  test("a failed send is tried again by the next run", async () => {
    now = MONDAY;
    const fetchBefore = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith("/email/sending/send") ? new Response("down", { status: 500 }) : fetchBefore(input, init)) as typeof fetch;
    await worker.scheduled({}, env());
    globalThis.fetch = fetchBefore;
    calls.length = 0;
    await worker.scheduled({}, env());
    expect(digests()).toHaveLength(1);
  });
});
