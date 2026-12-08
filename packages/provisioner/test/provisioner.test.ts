import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import worker, { type Env } from "../src/index";
import { verifyGrantToken, signGrantToken } from "../../gateway/src/token";
import { b64urlEncode } from "../../issuer/src/crypto";
import { ed25519Pkcs8, passkey, type Passkey, sqliteD1 } from "./helpers";
import { sha256b64 } from "../../issuer/src/crypto";
import { deviceId } from "../../issuer/src/devices";
import { rawToDer, sqliteD1 as issuerD1 } from "../../issuer/test/helpers";

const ORIGIN = "https://keys.test";
let db: ReturnType<typeof sqliteD1>;
let signing: { pem: string; x: string };
let issuerKey: CryptoKey;
let issuerX: string;
let owner: Passkey;
let calls: { url: string; method: string; body: any }[];
let secretStatus: number;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  signing = await ed25519Pkcs8();
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  issuerKey = pair.privateKey;
  issuerX = b64urlEncode(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  owner = await passkey("ES256", "keys.test", ORIGIN);
});

beforeEach(() => {
  db = sqliteD1();
  calls = [];
  secretStatus = 200;
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, method: init.method ?? "GET", body });
    if (url.includes("/secrets")) return new Response(JSON.stringify({ success: secretStatus === 200 }), { status: secretStatus });
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  }) as typeof fetch;
});

afterEach(() => { globalThis.fetch = realFetch; });

const env = (over: Partial<Env> = {}): Env => ({
  DB: db, RP_ID: "keys.test", APPROVERS: [{ id: owner.id, name: "owner", publicKey: owner.publicKey }],
  PROVISION_SIGNING_KEY: signing.pem, REQUESTER_PUBLIC_KEYS: JSON.stringify([issuerX]), GATEWAY_AUDIENCE: "gw.test",
  PROVIDERS: "openai,deepseek,gemini", PROTECTED_WORKERS: "shipkey-issuer,shipkey-gateway,shipkey-provisioner",
  CLOUDFLARE_ACCOUNT_ID: "acct", CLOUDFLARE_API: "https://cf.test/client/v4", CLOUDFLARE_PROVISION_TOKEN: "cf-test",
  NOTIFY_EMAIL_TOKEN: "mail-test", NOTIFY_FROM: "keys@test", NOTIFY_TO: "owner@test", ...over
});

const askerToken = (over: Record<string, unknown> = {}) =>
  signGrantToken({ v: 1, gid: "cg-asker000000001", env: "cloud-env", exp: Math.floor(Date.now() / 1000) + 600, p: ["openai"], ...over } as any, issuerKey);

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}, over: Partial<Env> = {}) {
  const res = await worker.fetch(new Request(`${ORIGIN}/provision${path}`, {
    method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body)
  }), env(over));
  const text = await res.text();
  let data: any = text;
  try { data = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, data };
}

const ask = async (body: Record<string, unknown> = {}) =>
  call("POST", "/requests", { product: "acme-app", providers: ["openai", "deepseek"], ...body }, { authorization: `Bearer ${await askerToken()}` });

async function decide(action: string, fields: Record<string, unknown>) {
  const options = await call("POST", "/actions/options", { action, ...fields });
  if (options.status !== 200) return options;
  const credential = await owner.sign(options.data.publicKey.challenge);
  return call("POST", "/actions/act", { action, ...fields, credential });
}

describe("provisioner", () => {
  test("the global fetch is never called as a method (Workers would throw Illegal invocation)", async () => {
    const src = await Bun.file(new URL("../src/provisioner.ts", import.meta.url)).text();
    expect(src).not.toMatch(/fetchImpl \?\? fetch;/);
  });

  test("an approved environment asks, the owner gets a link, approves with a passkey; the token lands in the Worker only", async () => {
    const asked = await ask({ worker: "acme-app-prod", note: "launch" });
    expect(asked.status).toBe(200);
    expect(asked.data.request).toMatchObject({ status: "pending", product: "acme-app", worker: "acme-app-prod", secretName: "GATEWAY_TOKEN", providers: ["deepseek", "openai"], days: 365, requestedBy: "cloud-env" });
    expect(asked.data.notified).toBe("sent");
    const mail = calls.find((c) => c.url.endsWith("/email/sending/send"))!;
    expect(mail.body.text).toContain(`https://keys.test/provision/#${asked.data.code}`);
    expect(mail.body.html).toContain(`href="https://keys.test/provision/#${asked.data.code}"`);
    expect(mail.body.html).toContain("acme-app-prod → GATEWAY_TOKEN");

    const done = await decide("approve", { code: asked.data.code });
    expect(done.status).toBe(200);
    expect(done.data.request.status).toBe("approved");
    const put = calls.find((c) => c.url.endsWith("/workers/scripts/acme-app-prod/secrets"))!;
    expect(put.method).toBe("PUT");
    expect(put.body.name).toBe("GATEWAY_TOKEN");
    const claims = await verifyGrantToken(put.body.text, [signing.x], Date.now(), "gw.test");
    expect(claims).toMatchObject({ gid: done.data.request.token, env: "product:acme-app", p: ["deepseek", "openai"] });
    expect(claims!.exp * 1000 - Date.now()).toBeGreaterThan(364 * 86_400_000);
    // Nothing kept or answered holds the token.
    expect(JSON.stringify(done.data)).not.toContain(put.body.text);
    expect(JSON.stringify(db.sqlite.query("SELECT * FROM tokens").all())).not.toContain("sk1.");
    expect(JSON.stringify(db.sqlite.query("SELECT * FROM audit").all())).not.toContain("sk1.");
    expect((await call("GET", `/requests/${asked.data.request.id}`)).data).toMatchObject({ status: "approved", token: done.data.request.token });
    // A second approval of the same request does nothing.
    expect((await decide("approve", { code: asked.data.code })).status).toBe(409);
  });

  test("notices and pages in Chinese", async () => {
    const res = await worker.fetch(new Request(`${ORIGIN}/provision/requests`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${await askerToken()}` },
      body: JSON.stringify({ product: "acme-app", providers: ["openai"] })
    }), env({ NOTIFY_LOCALE: "zh" }));
    expect(res.status).toBe(200);
    const mail = calls.find((c) => c.url.endsWith("/email/sending/send"))!;
    expect(mail.body.subject).toBe("产品 token 申请：acme-app");
    expect(mail.body.text).toContain("核对码");
    expect(mail.body.html).toContain("查看并批准");
    const page = await call("GET", "/");
    expect(page.data).toContain("批准产品 token");
    expect(page.data).toContain('data-i18n="approve_title"');
  });

  test("a new token for the same Worker and secret revokes the one it replaces; revoking needs a passkey", async () => {
    const first = await decide("approve", { code: (await ask()).data.code });
    const second = await decide("approve", { code: (await ask()).data.code });
    expect((await call("GET", "/revoked")).data.revoked).toEqual([first.data.request.token]);
    expect((await call("POST", "/actions/act", { action: "revoke", token: second.data.request.token, credential: {} })).status).toBe(400);
    expect((await decide("revoke", { token: second.data.request.token })).status).toBe(200);
    expect((await call("GET", "/revoked")).data.revoked.sort()).toEqual([first.data.request.token, second.data.request.token].sort());
  });

  test("with a store, revoked token ids are written there: on a replacement, a revocation, a failed write and every scheduled run", async () => {
    const puts: Record<string, string> = {};
    let up = true;
    const store = { async put(key: string, value: string) { if (!up) throw new Error("kv down"); puts[key] = value; } };
    const over = { REVOCATIONS: store, REVOCATION_STORE_KEY: "products" };
    const act = async (action: string, fields: Record<string, unknown>) => {
      const options = await call("POST", "/actions/options", { action, ...fields }, {}, over);
      return call("POST", "/actions/act", { action, ...fields, credential: await owner.sign(options.data.publicKey.challenge) }, {}, over);
    };
    const stored = () => (JSON.parse(puts.products).revoked as string[]).sort();
    const first = await act("approve", { code: (await ask()).data.code });
    expect(puts.products).toBeUndefined();
    const second = await act("approve", { code: (await ask()).data.code });
    expect(stored()).toEqual([first.data.request.token]);
    const revoked = await act("revoke", { token: second.data.request.token });
    expect(revoked.data).toEqual({ revoked: second.data.request.token });
    expect(stored()).toEqual([first.data.request.token, second.data.request.token].sort());

    secretStatus = 404;
    const failed = await act("approve", { code: (await ask({ worker: "other-worker" })).data.code });
    expect(failed.data.request.status).toBe("failed");
    expect(stored()).toContain(failed.data.request.token);

    // The store being down does not undo or refuse a revocation; the next scheduled run writes it.
    secretStatus = 200;
    const third = await act("approve", { code: (await ask({ worker: "third-worker" })).data.code });
    up = false;
    const late = await act("revoke", { token: third.data.request.token });
    expect(late.data).toEqual({ revoked: third.data.request.token, storePending: true });
    expect(stored()).not.toContain(third.data.request.token);
    up = true;
    await worker.scheduled({}, env(over));
    expect(stored()).toContain(third.data.request.token);
    expect(typeof JSON.parse(puts.products).at).toBe("number");
  });

  test("a failed write leaves no usable token behind", async () => {
    secretStatus = 404;
    const asked = await ask();
    const done = await decide("approve", { code: asked.data.code });
    expect(done.data.request.status).toBe("failed");
    expect(done.data.request.error).toContain("HTTP 404");
    expect((await call("GET", "/revoked")).data.revoked).toEqual([done.data.request.token]);
  });

  test("who may ask, and what", async () => {
    const t = await askerToken();
    const auth = { authorization: `Bearer ${t}` };
    expect((await call("POST", "/requests", { product: "x", providers: ["openai"] })).status).toBe(401);
    // Behind a proxy that drops Authorization, the token comes in x-shipkey-token.
    expect((await call("POST", "/requests", { product: "x", providers: ["openai"] }, { "x-shipkey-token": t })).status).toBe(200);
    expect((await call("POST", "/requests", { product: "x", providers: ["openai"] }, { authorization: `Bearer ${await askerToken({ exp: 1 })}` })).status).toBe(401);
    expect((await call("POST", "/requests", { product: "x", worker: "shipkey-issuer", providers: ["openai"] }, auth)).status).toBe(403);
    expect((await call("POST", "/requests", { product: "x", secretName: "GRANT_SIGNING_KEY", providers: ["openai"] }, auth)).status).toBe(400);
    expect((await call("POST", "/requests", { product: "x", secretName: "APP_GATEWAY_TOKEN", providers: ["openai"] }, auth)).status).toBe(200);
    expect((await call("POST", "/requests", { product: "x", providers: ["anthropic"] }, auth)).status).toBe(400);
    expect((await call("POST", "/requests", { product: "x", providers: [] }, auth)).status).toBe(400);
    expect((await call("POST", "/requests", { product: "X Y", providers: ["openai"] }, auth)).status).toBe(400);
    expect((await call("POST", "/requests", { product: "x", providers: ["openai"], days: 400 }, auth)).status).toBe(400);
    expect(calls.some((c) => c.url.includes("/secrets"))).toBe(false);
  });

  test("a passkey signature is good for one action on one request only", async () => {
    const a = (await ask()).data;
    const b = (await ask({ product: "other" })).data;
    const options = await call("POST", "/actions/options", { action: "approve", code: a.code });
    const credential = await owner.sign(options.data.publicKey.challenge);
    // Not for another request, not for another action; once for its own, and not twice.
    expect((await call("POST", "/actions/act", { action: "approve", code: b.code, credential })).status).toBe(400);
    expect((await call("POST", "/actions/act", { action: "reject", code: a.code, credential })).status).toBe(400);
    expect((await call("POST", "/actions/act", { action: "reject", code: a.code, credential: await owner.sign((await call("POST", "/actions/options", { action: "reject", code: b.code })).data.publicKey.challenge) })).status).toBe(400);
    expect((await call("POST", "/actions/act", { action: "approve", code: a.code, credential })).status).toBe(200);
    expect((await call("POST", "/actions/act", { action: "approve", code: a.code, credential })).status).toBe(400);
    const writes = calls.filter((c) => c.url.includes("/secrets")).length;
    expect(writes).toBe(1);
    calls = [];
    // A stranger's passkey is refused.
    const stranger = await passkey("ES256", "keys.test", ORIGIN);
    const fresh = await call("POST", "/actions/options", { action: "approve", code: b.code });
    expect((await call("POST", "/actions/act", { action: "approve", code: b.code, credential: await stranger.sign(fresh.data.publicKey.challenge) })).status).toBe(401);
    expect(calls.some((c) => c.url.includes("/secrets"))).toBe(false);
  });

  test("the approved plan is what runs: configuration changed since the request cannot widen or redirect it", async () => {
    const a = (await ask({ worker: "acme-app" })).data;
    // The audience changes: the token still carries the one that was asked for and approved.
    const options = await call("POST", "/actions/options", { action: "approve", code: a.code });
    const credential = await owner.sign(options.data.publicKey.challenge);
    const done = await call("POST", "/actions/act", { action: "approve", code: a.code, credential }, {}, { GATEWAY_AUDIENCE: "other.test" });
    expect(done.data.request.status).toBe("approved");
    const put = calls.find((c) => c.url.includes("/secrets"))!;
    expect(await verifyGrantToken(put.body.text, [signing.x], Date.now(), "gw.test")).not.toBeNull();
    // The Worker became protected: no approval, no write.
    const b = (await ask({ worker: "acme-app" })).data;
    expect((await call("POST", "/actions/options", { action: "approve", code: b.code }, {}, { PROTECTED_WORKERS: "acme-app" })).status).toBe(403);
    const opts = await call("POST", "/actions/options", { action: "approve", code: b.code });
    const signed = await owner.sign(opts.data.publicKey.challenge);
    expect((await call("POST", "/actions/act", { action: "approve", code: b.code, credential: signed }, {}, { PROTECTED_WORKERS: "acme-app" })).status).toBe(403);
    expect(calls.filter((c) => c.url.includes("/secrets"))).toHaveLength(1);
  });

  test("one approval at a time per Worker and secret", async () => {
    const a = (await ask()).data;
    db.sqlite.query("INSERT INTO locks (target, request_id, expires_at) VALUES ('acme-app/GATEWAY_TOKEN', 'pr-other', ?)").run(Date.now() + 60_000);
    const busy = await decide("approve", { code: a.code });
    expect(busy.status).toBe(409);
    expect(busy.data.error).toBe("busy");
    expect(calls.some((c) => c.url.includes("/secrets"))).toBe(false);
    // A stale lock does not block for ever; the request stays pending until then.
    db.sqlite.query("UPDATE locks SET expires_at = 0").run();
    expect((await call("GET", `/requests/${a.request.id}`)).data.status).toBe("pending");
    expect((await decide("approve", { code: a.code })).data.request.status).toBe("approved");
    expect(db.sqlite.query("SELECT COUNT(*) AS n FROM locks").get()).toEqual({ n: 0 });
  });

  test("reject, list, lapse, and the public endpoints", async () => {
    const a = (await ask()).data;
    expect((await decide("reject", { code: a.code })).data.request.status).toBe("rejected");
    const listed = await decide("list", {});
    expect(listed.data.requests[0]).toMatchObject({ id: a.request.id, status: "rejected" });
    const b = (await ask()).data;
    const later = Date.now() + 25 * 3600_000;
    const realNow = Date.now;
    Date.now = () => later;
    try {
      await worker.scheduled({}, env());
      expect((await call("GET", `/requests/${b.request.id}`)).data.status).toBe("lapsed");
    } finally { Date.now = realNow; }
    expect((await call("GET", "/healthz")).data).toEqual({ ok: true, service: "shipkey-provisioner" });
    expect((await call("GET", "/jwks.json")).data.keys[0].x).toBe(signing.x);
    const page = await call("GET", "/");
    expect(page.status).toBe(200);
    expect(page.data).toContain("Product tokens");
    expect((await worker.fetch(new Request(`${ORIGIN}/grants`), env())).status).toBe(404);
  });
});

describe("a paired device's inbox", () => {
  // A device the issuer paired, and its signature over a request (the app's request signing, as in vault.test.ts).
  async function pairedDevice(issuerDb: ReturnType<typeof issuerD1>) {
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const publicKey = b64urlEncode(new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey)));
    const id = await deviceId(publicKey);
    issuerDb.sqlite.query("INSERT INTO devices (id, name, public_key, paired_by, created_at) VALUES (?, 'Test iPhone', ?, 'owner', 1)").run(id, publicKey);
    return async (path: string, text: string) => {
      const time = String(Date.now());
      const message = `shipkey-app:v1\nPOST\n/provision${path}\n${time}\n${await sha256b64(text)}`;
      const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(message)));
      return { "x-shipkey-device": id, "x-shipkey-time": time, "x-shipkey-signature": b64urlEncode(rawToDer(raw)) };
    };
  }
  const inbox = async (issuerDb: ReturnType<typeof issuerD1>, headers: Record<string, string>) => {
    const res = await worker.fetch(new Request(`${ORIGIN}/provision/app/requests`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}" }),
      env({ ISSUER_DB: issuerDb }));
    return { status: res.status, data: (await res.json()) as any };
  };

  test("lists the waiting requests, with their check codes, for a paired device only", async () => {
    const issuerDb = issuerD1();
    const sign = await pairedDevice(issuerDb);
    const first = await ask({ worker: "acme-app-one" });
    const second = await ask({ worker: "acme-app-two" });
    await decide("reject", { code: first.data.code });
    const res = await inbox(issuerDb, await sign("/app/requests", "{}"));
    expect(res.status).toBe(200);
    expect(res.data.requests.map((r: any) => r.code)).toEqual([second.data.code]);
    expect(res.data.requests[0]).toMatchObject({ approveUrl: second.data.approveUrl, request: { product: "acme-app", worker: "acme-app-two", status: "pending" } });
    expect((await inbox(issuerDb, {})).data.error).toBe("device_unauthorized");
    expect((await inbox(issuerDb, await sign("/app/vault", "{}"))).data.error).toBe("device_unauthorized");
  });
});
