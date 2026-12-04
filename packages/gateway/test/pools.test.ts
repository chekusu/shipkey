import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import worker, { poolsOf, resetPools, type Env } from "../src/index";
import { parsePools, rankMembers, readVerdict, resetCooldowns, signPoolDocument, verifyPoolDocument, type Pool } from "../src/pools";
import { resetRevocations } from "../src/revocations";
import { b64urlEncode, signGrantToken, verifyGrantToken, type GrantClaims } from "../src/token";

let issuerKey: CryptoKey;
let issuerPublic: string;
let productKey: CryptoKey;
let productPublic: string;
let poolKey: CryptoKey;
let poolPublic: string;
const realFetch = globalThis.fetch;
type Sent = { url: string; key: string | null; body: string | null };
let sent: Sent[] = [];
// What the provider answers for each key, in order; the last answer repeats.
let answers: Record<string, (() => Response)[]> = {};

async function pair(): Promise<[CryptoKey, string]> {
  const keys = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return [keys.privateKey, b64urlEncode(new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey)))];
}

beforeAll(async () => {
  [issuerKey, issuerPublic] = await pair();
  [productKey, productPublic] = await pair();
  [poolKey, poolPublic] = await pair();
});

beforeEach(() => {
  sent = [];
  answers = {};
  resetRevocations();
  resetPools();
  resetCooldowns();
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url === "https://issuer.test/revoked") return new Response(JSON.stringify({ revoked: [] }));
    const headers = new Headers(init.headers);
    const key = headers.get("authorization")?.replace(/^Bearer /, "") ?? headers.get("x-api-key");
    const raw = init.body;
    const body = raw instanceof ArrayBuffer ? new TextDecoder().decode(raw) : typeof raw === "string" ? raw : raw ? "(stream)" : null;
    sent.push({ url, key, body });
    const list = answers[key ?? ""] ?? [];
    const next = list.length > 1 ? list.shift()! : list[0];
    return next ? next() : new Response(`{"ok":"${key}"}`, { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const POOLS = {
  "openai-test": {
    provider: "openai", origin: "test", members: [
      { id: "plan-a", secret: "OPENAI_PLAN_A", kind: "plan" },
      { id: "gift-late", secret: "OPENAI_GIFT_LATE", kind: "credit", creditExpires: "2099-12-31" },
      { id: "gift-soon", secret: "OPENAI_GIFT_SOON", kind: "credit", creditExpires: "2099-01-31" },
      { id: "paid", secret: "OPENAI_PAID_TEST", kind: "paid" }
    ]
  },
  "openai-prod": { provider: "openai", origin: "prod", members: [{ id: "prod", secret: "OPENAI_API_KEY", kind: "paid" }] },
  "anthropic-test": {
    provider: "anthropic", origin: "test", members: [
      { id: "a1", secret: "ANTHROPIC_TEST_1", kind: "credit" },
      { id: "a2", secret: "ANTHROPIC_TEST_2", kind: "credit" }
    ]
  }
};

const SECRETS = {
  OPENAI_PLAN_A: "k-plan-a", OPENAI_GIFT_LATE: "k-gift-late", OPENAI_GIFT_SOON: "k-gift-soon", OPENAI_PAID_TEST: "k-paid-test",
  OPENAI_API_KEY: "k-prod", ANTHROPIC_TEST_1: "k-a1", ANTHROPIC_TEST_2: "k-a2", FISH_AUDIO_KEY: "k-fish"
};

const env = (over: Partial<Env> = {}): Env => ({
  GRANT_PUBLIC_KEYS: JSON.stringify([
    { key: issuerPublic, gidPrefix: "cg-", origin: "test" },
    { key: productPublic, gidPrefix: "pg-", origin: "prod" }
  ]),
  REVOCATION_URL: "https://issuer.test/revoked",
  POOLS: JSON.stringify(POOLS),
  ...SECRETS,
  ...over
});

const claims = (over: Partial<GrantClaims> = {}): GrantClaims => ({
  v: 1, gid: "cg-session0000001", env: "dev", exp: Math.floor(Date.now() / 1000) + 3600, p: ["openai", "anthropic", "fish"], ...over
});

const session = (over: Partial<GrantClaims> = {}) => signGrantToken(claims(over), issuerKey);
const product = (over: Partial<GrantClaims> = {}) => signGrantToken(claims({ gid: "pg-product000001", ...over }), productKey);

async function call(path: string, token: string, init: RequestInit = {}, over: Partial<Env> = {}) {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  return worker.fetch(new Request(`https://gw.test${path}`, { ...init, headers }), env(over));
}

const tooMany = (seconds = "30") => () => new Response('{"error":{"type":"rate_limit"}}', { status: 429, headers: { "retry-after": seconds } });

describe("key pools", () => {
  test("a session token uses the test pool, a product token the production pool; neither reaches the other's keys", async () => {
    const res = await call("/openai/v1/models", await session());
    expect(res.status).toBe(200);
    expect(res.headers.get("x-shipkey-pool")).toBe("openai-test");
    expect(sent[0].key).toBe("k-plan-a");
    const prod = await call("/openai/v1/models", await product());
    expect(prod.headers.get("x-shipkey-pool")).toBe("openai-prod");
    expect(sent[1].key).toBe("k-prod");
  });

  test("the order is plan, then the credit that expires first, then paid; expired credits are skipped", async () => {
    const pool = parsePools(POOLS)["openai-test"];
    const has = () => true;
    expect((await rankMembers("openai-test", pool, "cg-x", has, Date.parse("2050-01-01"))).map((m) => m.id)).toEqual(["plan-a", "gift-soon", "gift-late", "paid"]);
    expect((await rankMembers("openai-test", pool, "cg-x", has, Date.parse("2099-06-01"))).map((m) => m.id)).toEqual(["plan-a", "gift-late", "paid"]);
    expect((await rankMembers("openai-test", { ...pool, members: pool.members.map((m) => m.id === "plan-a" ? { ...m, paused: true } : m) }, "cg-x", has)).map((m) => m.id)[0]).toBe("gift-soon");
    expect((await rankMembers("openai-test", pool, "cg-x", (secret) => secret !== "OPENAI_PLAN_A")).map((m) => m.id)[0]).toBe("gift-soon");
  });

  test("members of one rank: each grant sticks to one, and grants spread over them", async () => {
    const pool: Pool = parsePools(POOLS)["anthropic-test"];
    const first = async (gid: string) => (await rankMembers("anthropic-test", pool, gid, () => true))[0].id;
    expect(await first("cg-one")).toBe(await first("cg-one"));
    const picks = new Set<string>();
    for (let i = 0; i < 40; i++) picks.add(await first(`cg-${i}`));
    expect([...picks].sort()).toEqual(["a1", "a2"]);
  });

  test("a rate-limited key is tried again on the next member with the same body, and cools down", async () => {
    answers["k-plan-a"] = [tooMany("30")];
    const body = JSON.stringify({ model: "x", messages: [] });
    const res = await call("/openai/v1/chat/completions", await session(), { method: "POST", body, headers: { "content-type": "application/json", "content-length": String(body.length) } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: "k-gift-soon" });
    expect(sent.map((item) => item.key)).toEqual(["k-plan-a", "k-gift-soon"]);
    expect(sent[1].body).toBe(body);
    // The next request skips the cooling member without trying it.
    await call("/openai/v1/models", await session());
    expect(sent[2].key).toBe("k-gift-soon");
  });

  test("an exhausted credit moves on and stays out; a refused key too", async () => {
    answers["k-plan-a"] = [() => new Response('{"error":{"code":"insufficient_quota"}}', { status: 429 })];
    answers["k-gift-soon"] = [() => new Response("unauthorized", { status: 401 })];
    expect((await call("/openai/v1/models", await session())).status).toBe(401);
    expect(sent.map((item) => item.key)).toEqual(["k-plan-a", "k-gift-soon"]);
    const res = await call("/openai/v1/models", await session());
    expect(await res.json()).toEqual({ ok: "k-gift-late" });
  });

  test("Anthropic's low-credit answer counts as exhausted; its reset header sets the cooldown", () => {
    expect(readVerdict(400, new Headers(), '{"error":{"message":"Your credit balance is too low to access the Anthropic API."}}').kind).toBe("exhausted");
    const now = Date.parse("2026-12-05T00:00:00Z");
    expect(readVerdict(429, new Headers({ "anthropic-ratelimit-tokens-reset": "2026-12-05T00:02:00Z" }), "{}", now)).toEqual({ kind: "rate_limited", seconds: 120 });
    expect(readVerdict(400, new Headers(), '{"error":"bad model"}').kind).toBe("ok");
    expect(readVerdict(402, new Headers(), "").kind).toBe("exhausted");
    expect(readVerdict(500, new Headers(), "").kind).toBe("ok");
  });

  test("a body the gateway cannot replay is sent once; the member still cools down", async () => {
    answers["k-plan-a"] = [tooMany()];
    const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("{}")); c.close(); } });
    const res = await call("/openai/v1/chat/completions", await session(), { method: "POST", body: stream, duplex: "half" } as RequestInit);
    expect(res.status).toBe(429);
    expect(sent).toHaveLength(1);
    await call("/openai/v1/models", await session());
    expect(sent[1].key).toBe("k-gift-soon");
  });

  test("when every member is cooling the pool answers 429 with retry-after, and never falls back to another key", async () => {
    answers["k-a1"] = [tooMany("50")];
    answers["k-a2"] = [tooMany("20")];
    const res = await call("/anthropic/v1/models", await session(), { headers: { "x-api-key": "ignored" } });
    expect(res.status).toBe(429);
    const again = await call("/anthropic/v1/models", await session());
    expect(again.status).toBe(429);
    expect(await again.json()).toEqual({ error: "pool_exhausted", provider: "anthropic", pool: "anthropic-test" });
    expect(Number(again.headers.get("retry-after"))).toBeGreaterThan(10);
    expect(Number(again.headers.get("retry-after"))).toBeLessThanOrEqual(20);
    expect(sent).toHaveLength(2);
  });

  test("a provider with no pool for the origin keeps its single key", async () => {
    const res = await call("/fish/v1/tts", await session(), { method: "POST", body: "{}", headers: { "content-length": "2" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-shipkey-pool")).toBeNull();
    expect(sent[0].key).toBe("k-fish");
  });

  test("a token cannot choose its origin: the signing key's rule decides", async () => {
    const forged = await verifyGrantToken(await session({ origin: "prod" } as Partial<GrantClaims>), [{ key: issuerPublic, origin: "test" }]);
    expect(forged?.origin).toBe("test");
    const none = await verifyGrantToken(await session({ origin: "prod" } as Partial<GrantClaims>), [issuerPublic]);
    expect(none?.origin).toBeUndefined();
  });

  test("Anthropic: the token in x-api-key is swapped for the member's key; admin endpoints are refused", async () => {
    const token = await session();
    const res = await worker.fetch(new Request("https://gw.test/anthropic/v1/messages", {
      method: "POST", body: "{}", headers: { "x-api-key": token, "anthropic-version": "2023-06-01", "content-length": "2" }
    }), env());
    expect(res.status).toBe(200);
    expect(sent[0].url).toBe("https://api.anthropic.com/v1/messages");
    expect(["k-a1", "k-a2"]).toContain(sent[0].key!);
    expect((await call("/anthropic/v1/organizations/api_keys", token)).status).toBe(403);
  });

  test("a production key can never sit in a test pool, nor one pool per origin twice", () => {
    expect(() => parsePools({
      a: { provider: "openai", origin: "prod", members: [{ id: "x", secret: "OPENAI_API_KEY", kind: "paid" }] },
      b: { provider: "gemini", origin: "test", members: [{ id: "y", secret: "OPENAI_API_KEY", kind: "paid" }] }
    })).toThrow("already in a prod pool");
    expect(() => parsePools({
      a: { provider: "openai", origin: "test", members: [{ id: "x", secret: "A", kind: "paid" }] },
      b: { provider: "openai", origin: "test", members: [{ id: "y", secret: "B", kind: "paid" }] }
    })).toThrow("second test pool");
    expect(() => parsePools({ a: { provider: "openai", origin: "staging", members: [] } })).toThrow("origin");
    expect(() => parsePools({ a: { provider: "openai", origin: "test", members: [{ id: "x", secret: "A", kind: "free" }] } })).toThrow("kind");
  });

  test("POOLS that cannot be read stops pool traffic with 503, never a guess", async () => {
    const res = await call("/openai/v1/models", await session(), {}, { POOLS: "{not json" });
    expect(res.status).toBe(503);
    expect(sent).toHaveLength(0);
  });
});

describe("signed pools from a store", () => {
  const store = (value: string | null, fail = false) => ({ get: async () => { if (fail) throw new Error("kv down"); return value; } });

  test("a document signed by a listed key is used; POOLS is ignored when a store is set", async () => {
    const doc = await signPoolDocument({ "openai-test": { provider: "openai", origin: "test", members: [{ id: "paid", secret: "OPENAI_PAID_TEST", kind: "paid" }] } }, poolKey);
    const res = await call("/openai/v1/models", await session(), {}, { POOL_STORE: store(doc), POOL_PUBLIC_KEYS: JSON.stringify([poolPublic]) });
    expect(res.status).toBe(200);
    expect(sent[0].key).toBe("k-paid-test");
  });

  test("an unsigned, wrongly signed or tampered document is refused; pool traffic stops with 503", async () => {
    const [otherKey] = await pair();
    const wrong = await signPoolDocument(POOLS, otherKey);
    expect(await verifyPoolDocument(wrong, [poolPublic])).toBeNull();
    const good = JSON.parse(await signPoolDocument(POOLS, poolKey));
    const tampered = JSON.stringify({ ...good, doc: good.doc.slice(0, -2) + "AA" });
    expect(await verifyPoolDocument(tampered, [poolPublic])).toBeNull();
    expect(await verifyPoolDocument(null, [poolPublic])).toBeNull();
    const res = await call("/openai/v1/models", await session(), {}, { POOL_STORE: store(wrong), POOL_PUBLIC_KEYS: poolPublic });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "pool_unavailable", provider: "openai" });
    expect(sent).toHaveLength(0);
  });

  test("a signed document that breaks the rules (a production key in a test pool) is refused whole", async () => {
    const doc = await signPoolDocument({
      p: { provider: "openai", origin: "prod", members: [{ id: "x", secret: "OPENAI_API_KEY", kind: "paid" }] },
      t: { provider: "anthropic", origin: "test", members: [{ id: "y", secret: "OPENAI_API_KEY", kind: "paid" }] }
    }, poolKey);
    expect(await verifyPoolDocument(doc, [poolPublic])).toBeNull();
  });

  test("when the store cannot be read the last good document holds", async () => {
    const doc = await signPoolDocument(POOLS, poolKey);
    expect((await call("/openai/v1/models", await session(), {}, { POOL_STORE: store(doc), POOL_PUBLIC_KEYS: poolPublic })).status).toBe(200);
    expect((await call("/openai/v1/models", await session(), {}, { POOL_STORE: store(null, true), POOL_PUBLIC_KEYS: poolPublic })).status).toBe(200);
  });

  test("the store is read at most once a minute, and a failing one at most every 10 seconds", async () => {
    const routes = { providers: { openai: {}, anthropic: {} } } as any;
    let reads = 0;
    let fail = true;
    let doc = await signPoolDocument(POOLS, poolKey, 1000);
    const counted = { get: async () => { reads++; if (fail) throw new Error("kv down"); return doc; } };
    const e = env({ POOL_STORE: counted, POOL_PUBLIC_KEYS: poolPublic });
    const t = 1_000_000_000_000;
    for (let i = 0; i < 5; i++) expect(await poolsOf(e, routes, t + i)).toBeNull();
    expect(reads).toBe(1);
    fail = false;
    expect(await poolsOf(e, routes, t + 9_000)).toBeNull();
    expect(reads).toBe(1);
    expect(await poolsOf(e, routes, t + 10_000)).not.toBeNull();
    expect(reads).toBe(2);
    expect(await poolsOf(e, routes, t + 50_000)).not.toBeNull();
    expect(reads).toBe(2);
    // A refresh with a document in hand answers at once and hands its read to the Worker's waitUntil.
    doc = await signPoolDocument({}, poolKey, 2000);
    const kept: Promise<unknown>[] = [];
    expect(Object.keys((await poolsOf(e, routes, t + 70_001, (work) => kept.push(work)))!)).not.toHaveLength(0);
    expect(kept).toHaveLength(1);
    await Promise.all(kept);
    expect(await poolsOf(e, routes, t + 70_002)).toEqual({});
  });

  test("tokens whose key has no origin never touch pools, even when the store is down", async () => {
    const res = await worker.fetch(new Request("https://gw.test/openai/v1/models", { headers: { authorization: `Bearer ${await session()}` } }),
      env({ GRANT_PUBLIC_KEYS: JSON.stringify([issuerPublic]), POOL_STORE: store(null, true), POOL_PUBLIC_KEYS: poolPublic }));
    expect(res.status).toBe(200);
    expect(sent[0].key).toBe("k-prod");
  });
});
