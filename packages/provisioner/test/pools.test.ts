import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import worker, { type Env } from "../src/index";
import { signGrantToken } from "../../gateway/src/token";
import { verifyPoolDocument } from "../../gateway/src/pools";
import { b64urlEncode } from "../../issuer/src/crypto";
import { ed25519Pkcs8, passkey, type Passkey, sqliteD1 } from "./helpers";

const ORIGIN = "https://keys.test";
let db: ReturnType<typeof sqliteD1>;
let signing: { pem: string; x: string };
let issuerKey: CryptoKey;
let issuerX: string;
let owner: Passkey;
let mails: any[];
let kv: Map<string, string>;
let kvDown: boolean;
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
  mails = [];
  kv = new Map();
  kvDown = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    if (String(input).endsWith("/email/sending/send")) mails.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify({ success: true }));
  }) as typeof fetch;
});

afterEach(() => { globalThis.fetch = realFetch; });

const env = (over: Partial<Env> = {}): Env => ({
  DB: db, RP_ID: "keys.test", APPROVERS: [{ id: owner.id, name: "owner", publicKey: owner.publicKey }],
  PROVISION_SIGNING_KEY: signing.pem, REQUESTER_PUBLIC_KEYS: JSON.stringify([issuerX]), GATEWAY_AUDIENCE: "gw.test",
  PROVIDERS: "openai,fish,anthropic", PROTECTED_WORKERS: "shipkey-gateway",
  CLOUDFLARE_ACCOUNT_ID: "acct", CLOUDFLARE_API: "https://cf.test/client/v4",
  NOTIFY_EMAIL_TOKEN: "mail-test", NOTIFY_FROM: "keys@test", NOTIFY_TO: "owner@test", NOTIFY_LOCALE: "zh",
  GATEWAY_KEYS: JSON.stringify(["openai", { id: "openai-gift", secret: "OPENAI_GIFT_1" }]),
  POOL_SECRETS: "FISH_TEST_1,FISH_TEST_2,FISH_PROD",
  POOL_STORE: { put: async (key: string, value: string) => { if (kvDown) throw new Error("kv down"); kv.set(key, value); } },
  ...over
});

const asker = () => signGrantToken({ v: 1, gid: "cg-asker000000001", env: "cloud-env", exp: Math.floor(Date.now() / 1000) + 600, p: ["openai"] }, issuerKey);

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}, over: Partial<Env> = {}) {
  const res = await worker.fetch(new Request(`${ORIGIN}/provision${path}`, {
    method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body)
  }), env(over));
  const text = await res.text();
  let data: any = text;
  try { data = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, data };
}

const propose = async (change: Record<string, unknown>) => call("POST", "/pools/changes", change, { authorization: `Bearer ${await asker()}` });

async function decide(action: string, code: string) {
  const options = await call("POST", "/actions/options", { action, code });
  if (options.status !== 200) return options;
  const credential = await owner.sign(options.data.publicKey.challenge);
  return call("POST", "/actions/act", { action, code, credential });
}

const addFish = (id: string, secret: string, origin = "test", extra: Record<string, unknown> = {}) =>
  propose({ op: "add", pool: origin === "test" ? "fish-test" : "fish-prod", provider: "fish", origin, member: { id, secret, kind: "credit", creditExpires: "2099-01-31", credit: "10 USD", ...extra } });

describe("key pools", () => {
  test("an agent proposes, the owner approves with a passkey, the signed pools land in the store for the gateway", async () => {
    const asked = await addFish("fish-1", "FISH_TEST_1", "test", { terms: "https://fish.audio/terms checked 2026-12-05" });
    expect(asked.status).toBe(200);
    expect(asked.data.change).toMatchObject({ kind: "pool", status: "pending", requestedBy: "cloud-env" });
    expect(asked.data.approveUrl).toBe(`https://keys.test/provision/#${asked.data.code}`);
    expect(mails).toHaveLength(1);
    expect(mails[0].subject).toContain("fish-test");
    expect(mails[0].text).toContain("FISH_TEST_1");
    expect(kv.size).toBe(0);

    const found = await call("POST", "/approvals/find", { code: asked.data.code });
    expect(found.data.request).toMatchObject({ kind: "pool", change: { op: "add", pool: "fish-test" } });

    const done = await decide("approve", asked.data.code);
    expect(done.status).toBe(200);
    expect(done.data.request).toMatchObject({ status: "approved", version: 1 });
    const doc = await verifyPoolDocument(kv.get("pools")!, [signing.x], ["openai", "fish", "anthropic"]);
    expect(doc!.pools).toEqual({ "fish-test": { provider: "fish", origin: "test", members: [{ id: "fish-1", secret: "FISH_TEST_1", kind: "credit", creditExpires: "2099-01-31" }] } });
    // The provisioner keeps what the gateway ignores (credit, terms) for the plugin to show.
    const listed = await call("GET", "/pools", undefined, { authorization: `Bearer ${await asker()}` });
    expect(listed.data).toMatchObject({ version: 1 });
    expect(listed.data.pools["fish-test"].members[0]).toMatchObject({ credit: "10 USD", terms: "https://fish.audio/terms checked 2026-12-05" });
    expect((await call("GET", `/pools/changes/${asked.data.change.id}`)).data).toMatchObject({ status: "approved", version: 1 });
    // Approved once only.
    expect((await decide("approve", asked.data.code)).status).toBe(409);
  });

  test("set and remove change one member; removing the last member removes the pool", async () => {
    await decide("approve", (await addFish("fish-1", "FISH_TEST_1")).data.code);
    await decide("approve", (await addFish("fish-2", "FISH_TEST_2")).data.code);
    const paused = await propose({ op: "set", pool: "fish-test", member: "fish-1", fields: { paused: true, kind: "paid", creditExpires: null } });
    await decide("approve", paused.data.code);
    let doc = await verifyPoolDocument(kv.get("pools")!, [signing.x]);
    expect(doc!.pools["fish-test"].members[0]).toEqual({ id: "fish-1", secret: "FISH_TEST_1", kind: "paid", paused: true });
    await decide("approve", (await propose({ op: "remove", pool: "fish-test", member: "fish-1" })).data.code);
    await decide("approve", (await propose({ op: "remove", pool: "fish-test", member: "fish-2" })).data.code);
    doc = await verifyPoolDocument(kv.get("pools")!, [signing.x]);
    expect(doc!.pools).toEqual({});
  });

  test("a production key cannot go into a test pool, and only the gateway's known secrets may be named", async () => {
    await decide("approve", (await addFish("prod", "FISH_PROD", "prod")).data.code);
    const mixed = await addFish("sneaky", "FISH_PROD", "test");
    expect(mixed.status).toBe(409);
    expect(mixed.data.error).toBe("pool_invalid");
    const unknown = await addFish("x", "PROVISION_SIGNING_KEY");
    expect(unknown.status).toBe(409);
    expect(unknown.data.error).toBe("secret_not_offered");
    expect((await propose({ op: "add", pool: "openai-test", provider: "openai", origin: "test", member: { id: "gift", secret: "OPENAI_GIFT_1", kind: "credit" } })).status).toBe(200);
    expect((await propose({ op: "add", pool: "x", provider: "elevenlabs", origin: "test", member: { id: "e", secret: "FISH_TEST_1", kind: "paid" } })).data.error).toBe("pool_invalid");
    expect((await propose({ op: "add", pool: "fish-test", provider: "fish", origin: "staging", member: {} })).data.error).toBe("bad_origin");
    expect((await propose({ op: "set", pool: "fish-prod", member: "prod", fields: { secret: "FISH_TEST_1" } })).data.error).toBe("bad_change");
  });

  test("a change that no longer fits when it is approved is refused then", async () => {
    const a = await addFish("fish-1", "FISH_TEST_1");
    const b = await addFish("fish-1", "FISH_TEST_2");
    expect((await decide("approve", a.data.code)).status).toBe(200);
    const late = await call("POST", "/actions/options", { action: "approve", code: b.data.code });
    expect(late.status).toBe(409);
    expect(late.data.error).toBe("member_exists");
  });

  test("the passkey signs this change only: a challenge for one cannot approve another", async () => {
    const a = await addFish("fish-1", "FISH_TEST_1");
    const b = await addFish("fish-2", "FISH_TEST_2");
    const options = await call("POST", "/actions/options", { action: "approve", code: a.data.code });
    const credential = await owner.sign(options.data.publicKey.challenge);
    const wrong = await call("POST", "/actions/act", { action: "approve", code: b.data.code, credential });
    expect(wrong.status).toBe(400);
    expect(kv.size).toBe(0);
  });

  test("rejecting changes nothing", async () => {
    const asked = await addFish("fish-1", "FISH_TEST_1");
    const done = await decide("reject", asked.data.code);
    expect(done.data.request.status).toBe("rejected");
    expect(kv.size).toBe(0);
  });

  test("without a gateway token nothing can be proposed or read", async () => {
    expect((await call("POST", "/pools/changes", { op: "remove", pool: "a", member: "b" })).status).toBe(401);
    expect((await call("GET", "/pools")).status).toBe(401);
  });

  test("a lost write to the store is made good by the scheduled run", async () => {
    kvDown = true;
    const done = await decide("approve", (await addFish("fish-1", "FISH_TEST_1")).data.code);
    expect(done.data.request).toMatchObject({ status: "approved", error: "store_pending" });
    kvDown = false;
    await worker.scheduled({}, env());
    expect(await verifyPoolDocument(kv.get("pools")!, [signing.x])).not.toBeNull();
  });

  test("product token requests still use the same approval endpoints", async () => {
    const asked = await call("POST", "/requests", { product: "acme", providers: ["openai"] }, { authorization: `Bearer ${await asker()}` });
    const found = await call("POST", "/approvals/find", { code: asked.data.code });
    expect(found.data.request).toMatchObject({ product: "acme", status: "pending" });
    expect(found.data.request.kind).toBeUndefined();
  });

  test("the approval page knows pool changes", async () => {
    const page = await call("GET", "/");
    expect(page.data).toContain("showPool");
    expect(page.data).toContain("key 池变更");
  });
});
