import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import worker, { type Env, upstreamUrl } from "../src/index";
import { configuredRoutes, PRESETS, ruleAllows } from "../src/providers";
import { resetRevocations } from "../src/revocations";
import { b64urlEncode, signGrantToken, verifyGrantToken, type GrantClaims } from "../src/token";

let privateKey: CryptoKey;
let publicKey: string;
let otherKey: CryptoKey;
const realFetch = globalThis.fetch;
let calls: { url: string; init: RequestInit }[] = [];
let revoked: string[] = [];
let revocationUp = true;

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  privateKey = pair.privateKey;
  publicKey = b64urlEncode(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  otherKey = ((await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair).privateKey;
});

beforeEach(() => {
  calls = [];
  revoked = [];
  revocationUp = true;
  resetRevocations();
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url === "https://issuer.test/revoked") {
      if (!revocationUp) throw new Error("down");
      return new Response(JSON.stringify({ revoked }), { headers: { "content-type": "application/json" } });
    }
    calls.push({ url, init });
    return new Response("data: hello\n\n", { status: 200, headers: { "content-type": "text/event-stream", "set-cookie": "a=b" } });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const env = (): Env => ({
  GRANT_PUBLIC_KEYS: JSON.stringify([publicKey]),
  REVOCATION_URL: "https://issuer.test/revoked",
  OPENAI_API_KEY: "sk-real-openai",
  GEMINI_API_KEY: "real-gemini",
  FAL_KEY: "real-fal",
  RUNPOD_KEY: "real-runpod",
  ELEVENLABS_API_KEY: "real-eleven",
  ARK_API_KEY: "real-ark"
});

const claims = (over: Partial<GrantClaims> = {}): GrantClaims => ({
  v: 1, gid: "cg-test0000000001", env: "my-agent", exp: Math.floor(Date.now() / 1000) + 3600,
  p: ["openai", "gemini", "fal", "elevenlabs"], ...over
});

const token = (over: Partial<GrantClaims> = {}, key = privateKey) => signGrantToken(claims(over), key);

const call = (path: string, init: RequestInit = {}, over: Partial<Env> = {}) => worker.fetch(new Request(`https://gw.test${path}`, init), { ...env(), ...over });

describe("gateway", () => {
  test("swaps the grant token for the real key and streams the answer back", async () => {
    const res = await call("/openai/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${await token()}`, "content-type": "application/json", cookie: "x=y", "x-forwarded-for": "1.2.3.4", "cf-connecting-ip": "1.2.3.4" },
      body: JSON.stringify({ model: "x", stream: true })
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("data: hello\n\n");
    expect(res.headers.get("x-shipkey-grant")).toBe("cg-test0000000001");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.openai.com/v1/chat/completions");
    const sent = new Headers(calls[0].init.headers);
    expect(sent.get("authorization")).toBe("Bearer sk-real-openai");
    expect(sent.get("content-type")).toBe("application/json");
    expect(sent.get("cookie")).toBeNull();
    expect(sent.get("x-forwarded-for")).toBeNull();
    expect(sent.get("cf-connecting-ip")).toBeNull();
    expect(calls[0].init.redirect).toBe("manual");
  });

  test("finds the token in each provider's own key header and injects the provider's format", async () => {
    const t = await token();
    await call("/gemini/v1beta/models", { headers: { "x-goog-api-key": t } });
    await call("/gemini/v1beta/models?key=" + t);
    await call("/fal/fal-ai/flux", { method: "POST", headers: { authorization: `Key ${t}` }, body: "{}" });
    await call("/elevenlabs/v1/voices", { headers: { "xi-api-key": t } });
    expect(new Headers(calls[0].init.headers).get("x-goog-api-key")).toBe("real-gemini");
    expect(calls[1].url).toBe("https://generativelanguage.googleapis.com/v1beta/models");
    expect(new Headers(calls[1].init.headers).get("x-goog-api-key")).toBe("real-gemini");
    expect(new Headers(calls[2].init.headers).get("authorization")).toBe("Key real-fal");
    expect(new Headers(calls[3].init.headers).get("xi-api-key")).toBe("real-eleven");
    for (const c of calls) expect(c.url).not.toContain("sk1.");
  });

  test("TrustedRouter and OpenRouter each get their own key, never the other's", async () => {
    const keys = { OPENROUTER_API_KEY: "real-openrouter", TRUSTEDROUTER_API_KEY: "real-trustedrouter" };
    const t = await token({ p: ["openrouter", "trustedrouter"] });
    const ask = (name: string, over: Partial<Env> = keys) =>
      call(`/${name}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${t}`, "x-title": "my-agent" }, body: "{}" }, over);
    await ask("trustedrouter");
    await ask("openrouter");
    expect(calls.map((c) => c.url)).toEqual(["https://api.trustedrouter.com/v1/chat/completions", "https://openrouter.ai/api/v1/chat/completions"]);
    expect(calls.map((c) => new Headers(c.init.headers).get("authorization"))).toEqual(["Bearer real-trustedrouter", "Bearer real-openrouter"]);
    expect(new Headers(calls[0].init.headers).get("x-title")).toBe("my-agent");
    const missing = await ask("trustedrouter", { OPENROUTER_API_KEY: "real-openrouter" });
    expect(missing.status).toBe(503);
    expect(await missing.json()).toEqual({ error: "key_not_configured", provider: "trustedrouter" });
    expect(calls.length).toBe(2);
  });

  test("RunPod GraphQL gets the key in the query too; REST goes to api.runpod.io/v2", async () => {
    const t = await token({ p: ["runpod-graphql", "runpod-rest"] });
    await call("/runpod-graphql/graphql?api_key=" + t, { method: "POST", body: "{}" });
    await call("/runpod-rest/v2/pods", { headers: { authorization: `Bearer ${t}` } });
    expect(calls[0].url).toBe("https://api.runpod.io/graphql?api_key=real-runpod");
    expect(new Headers(calls[0].init.headers).get("authorization")).toBe("Bearer real-runpod");
    expect(calls[1].url).toBe("https://api.runpod.io/v2/pods");
  });

  test("a deployment chooses its routes: presets as they are, changed, switched off, or its own", async () => {
    const PROVIDERS = JSON.stringify({
      openai: true,
      ark: { base: "https://ark.example-region.test" },
      mine: { base: "https://api.mine.test/v2", key: "MINE_KEY", inject: [{ type: "header", name: "x-mine-key" }] },
      gemini: false
    });
    const t = await token({ p: ["ark", "mine", "gemini", "xai", "openai"] });
    await call("/ark/api/v3/models", { headers: { authorization: `Bearer ${t}` } }, { PROVIDERS });
    expect(calls[0].url).toBe("https://ark.example-region.test/api/v3/models");
    expect(new Headers(calls[0].init.headers).get("authorization")).toBe("Bearer real-ark");
    // The deployment's own provider: its header carries the token in, and the real key out.
    await call("/mine/things", { headers: { "x-mine-key": t } }, { PROVIDERS, MINE_KEY: "real-mine" });
    expect(calls[1].url).toBe("https://api.mine.test/v2/things");
    expect(new Headers(calls[1].init.headers).get("x-mine-key")).toBe("real-mine");
    // Not listed, or switched off: no such route, whatever the token says.
    expect((await call("/xai/v1/models", { headers: { authorization: `Bearer ${t}` } }, { PROVIDERS })).status).toBe(404);
    expect((await call("/gemini/v1beta/models", { headers: { "x-goog-api-key": t } }, { PROVIDERS })).status).toBe(404);
    expect(calls).toHaveLength(2);
    // A JSON variable (an object, as wrangler passes one) reads the same as JSON text.
    await call("/ark/api/v3/models", { headers: { authorization: `Bearer ${t}` } }, { PROVIDERS: JSON.parse(PROVIDERS) });
    expect(calls[2].url).toBe("https://ark.example-region.test/api/v3/models");
    // Without PROVIDERS every preset is served, at its preset address.
    expect(Object.keys(configuredRoutes("").providers)).toEqual(Object.keys(PRESETS));
  });

  test("a configuration it does not understand stops the gateway instead of guessing", async () => {
    for (const bad of ["{not json", "[]", '{"x":{"base":"http://plain.test","key":"K","inject":[{"type":"bearer"}]}}', '{"nope":true}', '{"openai":{"key":"lower"}}', '{"openai":{"inject":[{"type":"cookie"}]}}', '{"openai":{"allow":[{"path":"v1"}]}}']) {
      expect(() => configuredRoutes(bad)).toThrow();
    }
    const res = await call("/openai/v1/models", { headers: { authorization: `Bearer ${await token()}` } }, { PROVIDERS: "{not json" });
    expect(res.status).toBe(503);
    expect(calls).toHaveLength(0);
  });

  test("allow and deny rules decide which requests of a provider go through", async () => {
    const PROVIDERS = JSON.stringify({
      openai: { allow: [{ path: "/v1/" }], deny: [{ path: "/v1/organization" }, { methods: ["DELETE"], path: "/v1/files" }] }
    });
    const t = await token();
    const go = (path: string, method = "GET") => call(path, { method, headers: { authorization: `Bearer ${t}` } }, { PROVIDERS });
    expect((await go("/openai/v1/models")).status).toBe(200);
    expect((await go("/openai/v1/files")).status).toBe(200);
    expect((await go("/openai/v1/files/f1", "DELETE")).status).toBe(403);
    expect((await go("/openai/v1/organization/admin_api_keys")).status).toBe(403);
    expect((await go("/openai/v1/Organization/admin_api_keys")).status).toBe(403);
    expect((await go("/openai/v1/%6frganization/admin_api_keys")).status).toBe(403);
    expect((await go("/openai/dashboard/billing")).status).toBe(403);
    // Extra slashes are refused outright: they would reach the provider as the denied path.
    expect((await go("/openai//v1/organization/admin_api_keys")).status).toBe(400);
    expect((await go("/openai/v1//organization/admin_api_keys")).status).toBe(400);
    expect(calls).toHaveLength(2);
    expect(ruleAllows(PRESETS.openai, "DELETE", "/anything")).toBe(true);
  });

  test("a deny rule can name origins and a scope that lifts it (paid endpoints for dev grants)", async () => {
    const { providers } = configuredRoutes(JSON.stringify({
      openai: { deny: [{ path: "/v1/organization" }, { path: "/v1/images", origins: ["test"], unless: "openai-media" }] }
    }));
    const route = providers.openai;
    expect(route.deny).toEqual([{ path: "/v1/organization" }, { path: "/v1/images", origins: ["test"], unless: "openai-media" }]);
    // A dev grant (origin test) without the scope: refused; with it: forwarded.
    expect(ruleAllows(route, "POST", "/v1/images/generations", { origin: "test", p: ["openai"] })).toBe(false);
    expect(ruleAllows(route, "POST", "/v1/Images/generations", { origin: "test", p: ["openai"] })).toBe(false);
    expect(ruleAllows(route, "POST", "/v1/images/generations", { origin: "test", p: ["openai", "openai-media"] })).toBe(true);
    // A product grant (origin prod) and a grant without an origin: the rule does not apply.
    expect(ruleAllows(route, "POST", "/v1/images/generations", { origin: "prod", p: ["openai"] })).toBe(true);
    expect(ruleAllows(route, "POST", "/v1/images/generations", { p: ["openai"] })).toBe(true);
    // Other paths and the plain rules are unchanged; the scope never lifts a rule without unless.
    expect(ruleAllows(route, "POST", "/v1/chat/completions", { origin: "test", p: ["openai"] })).toBe(true);
    expect(ruleAllows(route, "GET", "/v1/organization/users", { origin: "prod", p: ["openai", "openai-media"] })).toBe(false);
    // unless without origins: lifted only by the scope, and never without a grant.
    const { providers: only } = configuredRoutes(JSON.stringify({ xai: { deny: [{ path: "/v1/videos", unless: "xai-media" }] } }));
    expect(ruleAllows(only.xai, "POST", "/v1/videos/generations")).toBe(false);
    expect(ruleAllows(only.xai, "POST", "/v1/videos/generations", { origin: "prod", p: ["xai"] })).toBe(false);
    expect(ruleAllows(only.xai, "POST", "/v1/videos/generations", { p: ["xai", "xai-media"] })).toBe(true);
    // A malformed rule stops the gateway.
    expect(() => configuredRoutes(JSON.stringify({ xai: { deny: [{ path: "/v1/videos", origins: [] }] } }))).toThrow();
    expect(() => configuredRoutes(JSON.stringify({ xai: { deny: [{ path: "/v1/videos", unless: "Bad Name" }] } }))).toThrow();
  });

  test("the token is read from the query only where the provider's SDKs need it", async () => {
    const t = await token({ p: ["openai", "gemini"] });
    expect((await call("/openai/v1/models?api_key=" + t)).status).toBe(401);
    expect((await call("/gemini/v1beta/models?key=" + t)).status).toBe(200);
    expect(calls).toHaveLength(1);
  });

  test("with an audience set, only tokens issued for this gateway pass", async () => {
    const go = async (over: Partial<GrantClaims>) => (await call("/openai/v1/models", { headers: { authorization: `Bearer ${await token(over)}` } }, { GRANT_AUDIENCE: "gw.test" })).status;
    expect(await go({})).toBe(401);
    expect(await go({ aud: "other.test" })).toBe(401);
    expect(await go({ aud: "gw.test" })).toBe(200);
    expect(await go({ aud: ["npm.test", "gw.test"] })).toBe(200);
    // No audience configured: tokens with or without one pass, so an issuer can start sending it first.
    expect((await call("/openai/v1/models", { headers: { authorization: `Bearer ${await token({ aud: "other.test" })}` } })).status).toBe(200);
  });

  test("a key rule limits what its key may sign: grant ids, lifetime, providers, audience", async () => {
    const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const productKey = b64urlEncode(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
    const GRANT_PUBLIC_KEYS = JSON.stringify([
      { key: publicKey, gidPrefix: "cg-", maxSeconds: 12 * 3600, providers: ["openai", "gemini"], audience: "gw.test" },
      { key: productKey, gidPrefix: "pg-", maxSeconds: 365 * 86400 }
    ]);
    const now = Math.floor(Date.now() / 1000);
    const go = async (path: string, over: Partial<GrantClaims>, key = privateKey) =>
      (await call(path, { headers: { authorization: `Bearer ${await token(over, key)}` } }, { GRANT_PUBLIC_KEYS })).status;
    expect(await go("/openai/v1/models", { aud: "gw.test" })).toBe(200);
    // The environments' key cannot sign a product's grant id, a token that outlives its limit, or one for elsewhere.
    expect(await go("/openai/v1/models", { aud: "gw.test", gid: "pg-00000000000000000001" })).toBe(401);
    expect(await go("/openai/v1/models", { aud: "gw.test", exp: now + 30 * 86400 })).toBe(401);
    expect(await go("/openai/v1/models", { aud: "gw.test", iat: now - 86400, exp: now + 3600 })).toBe(401);
    expect(await go("/openai/v1/models", { aud: "gw.test", iat: now + 3600, exp: now + 7200 })).toBe(401);
    expect(await go("/openai/v1/models", { aud: "gw.test", iat: now - 60, exp: now + 3600 })).toBe(200);
    expect(await go("/openai/v1/models", {})).toBe(401);
    // A provider the key may not grant is dropped from the token.
    expect(await go("/fal/x", { aud: "gw.test" })).toBe(403);
    // The products' key signs long-lived pg- tokens, and nothing that looks like an environment's.
    expect(await go("/fal/x", { gid: "pg-00000000000000000001", exp: now + 300 * 86400 }, pair.privateKey)).toBe(200);
    expect(await go("/fal/x", { gid: "cg-test0000000001" }, pair.privateKey)).toBe(401);
    expect(await go("/fal/x", { gid: "pg-00000000000000000001", exp: now + 400 * 86400 }, pair.privateKey)).toBe(401);
  });

  test("a key list it does not understand stops the gateway", async () => {
    const t = await token();
    for (const GRANT_PUBLIC_KEYS of ["[oops", JSON.stringify([{ key: publicKey, maxSecond: 60 }]), JSON.stringify([{ gidPrefix: "cg-" }]), JSON.stringify([{ key: publicKey, maxSeconds: "60" }])]) {
      const res = await call("/openai/v1/models", { headers: { authorization: `Bearer ${t}` } }, { GRANT_PUBLIC_KEYS });
      expect(res.status).toBe(503);
    }
    expect(calls).toHaveLength(0);
    // Comma separated keys and a JSON variable still work.
    expect((await call("/openai/v1/models", { headers: { authorization: `Bearer ${t}` } }, { GRANT_PUBLIC_KEYS: `x, ${publicKey}` })).status).toBe(200);
    expect((await call("/openai/v1/models", { headers: { authorization: `Bearer ${t}` } }, { GRANT_PUBLIC_KEYS: [publicKey] })).status).toBe(200);
  });

  test("an optional usage dataset gets one data point per forwarded call, by grant", async () => {
    const points: any[] = [];
    const USAGE = { writeDataPoint: (point: any) => { points.push(point); } };
    const t = await token();
    expect((await call("/openai/v1/models", { headers: { authorization: `Bearer ${t}` } }, { USAGE })).status).toBe(200);
    expect((await call("/openai/v1/models", {}, { USAGE })).status).toBe(401);
    expect(points).toHaveLength(1);
    expect(points[0].indexes).toEqual(["cg-test0000000001"]);
    expect(points[0].blobs).toEqual(["my-agent", "openai", "GET", "200", ""]);
    expect(points[0].doubles[0]).toBe(1);
    // A dataset that throws does not fail the call.
    expect((await call("/openai/v1/models", { headers: { authorization: `Bearer ${t}` } }, { USAGE: { writeDataPoint: () => { throw new Error("full"); } } })).status).toBe(200);
  });

  test("an optional rate limiter counts per grant and provider", async () => {
    const seen: string[] = [];
    const RATE_LIMITER = { limit: async ({ key }: { key: string }) => { seen.push(key); return { success: seen.length < 2 }; } };
    const t = await token();
    expect((await call("/openai/v1/models", { headers: { authorization: `Bearer ${t}` } }, { RATE_LIMITER })).status).toBe(200);
    expect((await call("/openai/v1/models", { headers: { authorization: `Bearer ${t}` } }, { RATE_LIMITER })).status).toBe(429);
    expect(seen).toEqual(["cg-test0000000001:openai", "cg-test0000000001:openai"]);
    expect(calls).toHaveLength(1);
  });

  test("refuses missing, forged, expired and ungranted tokens without calling the provider", async () => {
    expect((await call("/openai/v1/models")).status).toBe(401);
    expect((await call("/openai/v1/models", { headers: { authorization: "Bearer sk-not-a-grant" } })).status).toBe(401);
    expect((await call("/openai/v1/models", { headers: { authorization: `Bearer ${await token({}, otherKey)}` } })).status).toBe(401);
    expect((await call("/openai/v1/models", { headers: { authorization: `Bearer ${await token({ exp: 1 })}` } })).status).toBe(401);
    const ungranted = await call("/openai/v1/models", { headers: { authorization: `Bearer ${await token({ p: ["gemini"] })}` } });
    expect(ungranted.status).toBe(403);
    const unknown = await call("/nope/x", { headers: { authorization: `Bearer ${await token()}` } });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: "provider_not_found" });
    const invalid = await call("/openai/v1/models", { headers: { authorization: "Bearer sk1.a.b" } }, { RENEW_HINT: "run renew-my-token" });
    expect((await invalid.json()).message).toContain("(run renew-my-token)");
    expect(calls).toHaveLength(0);
  });

  test("a tampered payload fails the signature", async () => {
    const [prefix, , sig] = (await token()).split(".");
    const forged = `${prefix}.${b64urlEncode(new TextEncoder().encode(JSON.stringify(claims({ p: ["openai", "xai"] }))))}.${sig}`;
    expect(await verifyGrantToken(forged, [publicKey])).toBeNull();
  });

  test("revoked grants stop at once; with no list and an unreachable issuer every request is refused", async () => {
    revoked = ["cg-test0000000001"];
    const res = await call("/openai/v1/models", { headers: { authorization: `Bearer ${await token()}` } });
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe("grant_revoked");
    resetRevocations();
    revocationUp = false;
    expect((await call("/openai/v1/models", { headers: { authorization: `Bearer ${await token()}` } })).status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  test("a stale list answers at once and refreshes in the background", async () => {
    const { isRevoked } = await import("../src/revocations");
    const t0 = 1_000_000;
    expect(await isRevoked("cg-a", "https://issuer.test/revoked", t0)).toBe(false);
    revoked = ["cg-a"];
    revocationUp = false;
    const pending: Promise<unknown>[] = [];
    // Two minutes later the issuer is down: the old list answers without waiting, and the refresh runs behind it.
    expect(await isRevoked("cg-a", "https://issuer.test/revoked", t0 + 120_000, (p) => pending.push(p))).toBe(false);
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    revocationUp = true;
    pending.length = 0;
    // Older than two minutes, the list may predate a revocation: the request waits for the refresh.
    expect(await isRevoked("cg-a", "https://issuer.test/revoked", t0 + 180_000, (p) => pending.push(p))).toBe(true);
    await Promise.all(pending);
  });

  test("an isolate that sat idle reads the list again before it answers", async () => {
    const { isRevoked } = await import("../src/revocations");
    const t0 = 2_000_000;
    expect(await isRevoked("cg-a", "https://issuer.test/revoked", t0)).toBe(false);
    revoked = ["cg-a"];
    // Ten minutes without a request: inside the 15 minutes the old list may be used, but not without asking first.
    expect(await isRevoked("cg-a", "https://issuer.test/revoked", t0 + 600_000)).toBe(true);
    // The issuer down at that moment: the old list still answers until it is too old to trust.
    resetRevocations();
    revoked = [];
    expect(await isRevoked("cg-a", "https://issuer.test/revoked", t0)).toBe(false);
    revocationUp = false;
    expect(await isRevoked("cg-a", "https://issuer.test/revoked", t0 + 600_000)).toBe(false);
    expect(await isRevoked("cg-a", "https://issuer.test/revoked", t0 + 901_000)).toBe(true);
  });

  test("a failed refresh backs off, and a list too old to trust refuses everything", async () => {
    const { isRevoked } = await import("../src/revocations");
    let reads = 0;
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => { if (String(input) === "https://issuer.test/revoked") reads += 1; return inner(input, init); }) as typeof fetch;
    const t0 = 5_000_000;
    const check = async (at: number, limit?: number) => {
      const pending: Promise<unknown>[] = [];
      const answer = await isRevoked("cg-a", "https://issuer.test/revoked", at, (p) => pending.push(p), limit);
      await Promise.all(pending);
      return answer;
    };
    expect(await check(t0)).toBe(false);
    revocationUp = false;
    expect(await check(t0 + 61_000)).toBe(false);      // tries, fails: next try no sooner than 5 s later
    expect(await check(t0 + 62_000)).toBe(false);
    expect(await check(t0 + 65_000)).toBe(false);
    expect(reads).toBe(2);
    expect(await check(t0 + 66_500)).toBe(false);      // tries again, fails: now 10 s
    expect(await check(t0 + 70_000)).toBe(false);
    expect(reads).toBe(3);
    // Fifteen minutes without a list read: refused. A deployment may set its own limit.
    expect(await check(t0 + 901_000)).toBe(true);
    expect(await check(t0 + 200_000, 100_000)).toBe(true);
  });

  test("a limit under a minute refreshes in time instead of refusing a healthy issuer's grants", async () => {
    const { isRevoked } = await import("../src/revocations");
    const t0 = 9_000_000;
    expect(await isRevoked("cg-a", "https://issuer.test/revoked", t0, undefined, 30_000)).toBe(false);
    expect(await isRevoked("cg-a", "https://issuer.test/revoked", t0 + 31_000, undefined, 30_000)).toBe(false);
  });

  // A store the signers write to (Workers KV): a second place to read revoked ids, with no HTTP and no issuer.
  const kv = (entries: Record<string, unknown>, up = () => true) => ({
    reads: 0,
    async get(key: string) {
      this.reads += 1;
      if (!up()) throw new Error("kv down");
      return key in entries ? (typeof entries[key] === "string" ? entries[key] as string : JSON.stringify(entries[key])) : null;
    }
  });

  test("with a store, an unreachable issuer no longer stops the gateway, and a revocation in the store still does", async () => {
    revocationUp = false;
    const store = kv({ issuer: { revoked: ["cg-gone000000000001"], at: Date.now() }, products: { revoked: ["pg-gone"], at: Date.now() } });
    const over = { REVOCATIONS: store, REVOCATION_STORE_KEYS: '["issuer", "products"]' };
    const ok = await call("/openai/v1/models", { headers: { authorization: `Bearer ${await token()}` } }, over);
    expect(ok.status).toBe(200);
    for (const gid of ["cg-gone000000000001", "pg-gone"]) {
      const res = await call("/openai/v1/models", { headers: { authorization: `Bearer ${await token({ gid })}` } }, over);
      expect(res.status).toBe(401);
      expect((await res.json()).error).toBe("grant_revoked");
    }
    // The store alone is a deployment too: no REVOCATION_URL at all.
    resetRevocations();
    expect((await call("/openai/v1/models", { headers: { authorization: `Bearer ${await token()}` } }, { ...over, REVOCATION_URL: undefined })).status).toBe(200);
  });

  test("a grant is refused when either the issuer's list or the store names it", async () => {
    const { isRevoked } = await import("../src/revocations");
    revoked = ["cg-http"];
    const sources = { url: "https://issuer.test/revoked", store: kv({ revoked: { revoked: ["cg-kv"], at: 1_000_000 } }), storeKeys: ["revoked"] };
    expect(await isRevoked("cg-http", sources, 1_000_000)).toBe(true);
    expect(await isRevoked("cg-kv", sources, 1_000_000)).toBe(true);
    expect(await isRevoked("cg-fine", sources, 1_000_000)).toBe(false);
  });

  test("a store entry that is missing, malformed or long unwritten does not count as a list", async () => {
    const { isRevoked } = await import("../src/revocations");
    revocationUp = false;
    const t0 = 200_000_000;
    const cases: Record<string, unknown>[] = [
      { issuer: { revoked: [], at: t0 } },                                               // "products" was never written
      { issuer: { revoked: [], at: t0 }, products: "not json" },
      { issuer: { revoked: [], at: t0 }, products: { at: t0 } },
      { issuer: { revoked: [], at: t0 }, products: { revoked: [] } },                    // no sign of life
      { issuer: { revoked: [], at: t0 }, products: { revoked: [], at: t0 - 86_400_001 } } // its signer stopped publishing
    ];
    for (const entries of cases) {
      resetRevocations();
      expect(await isRevoked("cg-a", { url: "https://issuer.test/revoked", store: kv(entries), storeKeys: ["issuer", "products"] }, t0)).toBe(true);
    }
    // While the issuer answers, the same broken store changes nothing.
    revocationUp = true;
    resetRevocations();
    expect(await isRevoked("cg-a", { url: "https://issuer.test/revoked", store: kv(cases[0]), storeKeys: ["issuer", "products"] }, t0)).toBe(false);
    // A deployment may set how long an entry is relied on.
    revocationUp = false;
    resetRevocations();
    expect(await isRevoked("cg-a", { store: kv({ revoked: { revoked: [], at: t0 - 3_600_000 } }), storeKeys: ["revoked"], storeMaxAgeMs: 1_800_000 }, t0)).toBe(true);
  });

  test("when the issuer and the store are both unreadable the last lists hold for the limit, then everything is refused", async () => {
    const { isRevoked } = await import("../src/revocations");
    let storeUp = true;
    const t0 = 300_000_000;
    const sources = { url: "https://issuer.test/revoked", store: kv({ revoked: { revoked: [], at: t0 } }, () => storeUp), storeKeys: ["revoked"] };
    const check = async (at: number) => {
      const pending: Promise<unknown>[] = [];
      const answer = await isRevoked("cg-a", sources, at, (p) => pending.push(p));
      await Promise.all(pending);
      return answer;
    };
    expect(await check(t0)).toBe(false);
    revocationUp = false;
    // The issuer alone is down for an hour: the store is read every minute and the gateway keeps answering.
    for (let minute = 1; minute <= 60; minute += 1) expect(await check(t0 + minute * 61_000)).toBe(false);
    storeUp = false;
    const lost = t0 + 60 * 61_000;
    expect(await check(lost + 890_000)).toBe(false);
    expect(await check(lost + 901_000)).toBe(true);
    // Either one coming back is enough.
    storeUp = true;
    expect(await check(lost + 970_000)).toBe(false);
  });

  test("the first list to arrive answers a waiting request: a hanging issuer does not hold it up", async () => {
    const { isRevoked } = await import("../src/revocations");
    let release = () => {};
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "https://issuer.test/revoked") await new Promise<void>((resolve) => { release = resolve; });
      return inner(input, init);
    }) as typeof fetch;
    const pending: Promise<unknown>[] = [];
    const sources = { url: "https://issuer.test/revoked", store: kv({ revoked: { revoked: ["cg-kv"], at: 400_000_000 } }), storeKeys: ["revoked"] };
    expect(await isRevoked("cg-kv", sources, 400_000_000, (p) => pending.push(p))).toBe(true);
    expect(await isRevoked("cg-a", sources, 400_000_000, (p) => pending.push(p))).toBe(false);
    release();
    await Promise.all(pending);
  });

  test("no source at all, or a store whose keys cannot be read from the configuration, refuses everything", async () => {
    const auth = { headers: { authorization: `Bearer ${await token()}` } };
    expect((await call("/openai/v1/models", auth, { REVOCATION_URL: undefined })).status).toBe(401);
    resetRevocations();
    const store = kv({ revoked: { revoked: [], at: Date.now() } });
    expect((await call("/openai/v1/models", auth, { REVOCATION_URL: undefined, REVOCATIONS: store, REVOCATION_STORE_KEYS: "[broken" })).status).toBe(401);
    expect(store.reads).toBe(0);
    // Unset, the key is "revoked", the signers' default.
    resetRevocations();
    expect((await call("/openai/v1/models", auth, { REVOCATION_URL: undefined, REVOCATIONS: store })).status).toBe(200);
    expect(calls).toHaveLength(1);
  });

  test("paths cannot climb out of the provider's base", () => {
    const q = new URLSearchParams();
    expect(upstreamUrl(PRESETS.openrouter, "/v1/../../x", q)).toBeNull();
    expect(upstreamUrl(PRESETS.openrouter, "/v1/%2e%2e/x", q)).toBeNull();
    expect(upstreamUrl(PRESETS.openrouter, "/v1/a%2fb", q)).toBeNull();
    expect(upstreamUrl(PRESETS.openrouter, "/v1/chat/completions", q)?.toString()).toBe("https://openrouter.ai/api/v1/chat/completions");
  });

  test("a provider whose key is not set answers 503", async () => {
    const res = await worker.fetch(new Request("https://gw.test/openai/v1/models", { headers: { authorization: `Bearer ${await token()}` } }), { ...env(), OPENAI_API_KEY: undefined });
    expect(res.status).toBe(503);
  });

  test("healthz needs no token and says nothing about the deployment's providers", async () => {
    const res = await call("/healthz");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, service: "shipkey-gateway" });
  });

  test("the provider's cookies are not passed back", async () => {
    const res = await call("/openai/v1/models", { headers: { authorization: `Bearer ${await token()}` } });
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("x-shipkey-grant")).toBe("cg-test0000000001");
  });

  test("a provider answer that echoes the real key in a header does not hand it to the agent", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://issuer.test/revoked") return new Response(JSON.stringify({ revoked: [] }));
      // A redirect that repeats the request's URL, key and all (trailing slash, another host, ...).
      return new Response(null, { status: 307, headers: { location: `${url.replace("/graphql", "/graphql/")}`, link: `<https://x.test/?k=${encodeURIComponent("real/run pod")}>; rel=next`, "x-request-id": "r1" } });
    }) as typeof fetch;
    const res = await call("/runpod-graphql/graphql", { method: "POST", headers: { authorization: `Bearer ${await token({ p: ["runpod-graphql"] })}` }, body: "{}" }, { RUNPOD_KEY: "real/run pod" });
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("link")).toBeNull();
    expect(res.headers.get("x-request-id")).toBe("r1");
  });

  test("headers that would change the method at the provider are not passed on", async () => {
    const providers = JSON.stringify({ gemini: { deny: [{ methods: ["DELETE"], path: "/v1beta/files" }] } });
    const res = await call("/gemini/v1beta/files/abc", {
      method: "POST",
      headers: { "x-goog-api-key": await token(), "x-http-method-override": "DELETE", "x-http-method": "DELETE", "x-method-override": "DELETE", "x-keep": "1" }
    }, { PROVIDERS: providers });
    expect(res.status).toBe(200);
    const sent = new Headers(calls[0].init.headers);
    expect(sent.get("x-http-method-override")).toBeNull();
    expect(sent.get("x-http-method")).toBeNull();
    expect(sent.get("x-method-override")).toBeNull();
    expect(sent.get("x-keep")).toBe("1");
  });

  test("a provider that cannot be reached answers 502, and the log line never quotes the error", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://issuer.test/revoked") return new Response(JSON.stringify({ revoked: [] }));
      throw new TypeError(`fetch failed: ${url}`);
    }) as typeof fetch;
    const lines: string[] = [];
    const realLog = console.log;
    console.log = (line: string) => { lines.push(String(line)); };
    try {
      const res = await call("/runpod-graphql/graphql", { method: "POST", headers: { authorization: `Bearer ${await token({ p: ["runpod-graphql"] })}` }, body: "{}" });
      expect(res.status).toBe(502);
      expect((await res.json() as any).error).toBe("provider_unreachable");
    } finally {
      console.log = realLog;
    }
    expect(lines.length).toBe(1);
    expect(lines[0]).not.toContain("real-runpod");
    expect(JSON.parse(lines[0]).error).toBe("TypeError");
  });
});

describe("providers that take a signed JWT", () => {
  let pem = "";
  let verifyKey: CryptoKey;
  beforeAll(async () => {
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
    pem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der)).replace(/(.{64})/g, "$1\n")}\n-----END PRIVATE KEY-----\n`;
    verifyKey = pair.publicKey;
  });
  const decode = (part: string) => JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/")));
  const sentJwt = (index: number) => new Headers(calls[index].init.headers).get("authorization")!.replace(/^Bearer /, "");

  test("App Store Connect: the gateway signs Apple's ES256 JWT with the key, and reuses it", async () => {
    const t = await token({ p: ["asc"] });
    const secret = JSON.stringify({ kid: "KEYID12345", iss: "issuer-uuid", key: pem });
    expect((await call("/asc/v1/apps", { headers: { authorization: `Bearer ${t}` } }, { ASC_PRIVATE_KEY: secret })).status).toBe(200);
    await call("/asc/v1/apps?limit=1", { headers: { authorization: `Bearer ${t}` } }, { ASC_PRIVATE_KEY: secret });
    expect(calls[0].url).toBe("https://api.appstoreconnect.apple.com/v1/apps");
    const jwt = sentJwt(0);
    const [head, body, sig] = jwt.split(".");
    expect(decode(head)).toEqual({ alg: "ES256", kid: "KEYID12345", typ: "JWT" });
    const claims = decode(body);
    expect(claims.iss).toBe("issuer-uuid");
    expect(claims.aud).toBe("appstoreconnect-v1");
    expect(claims.exp - claims.iat).toBe(1200);
    const raw = Uint8Array.from(atob(sig.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
    expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, verifyKey, raw, new TextEncoder().encode(`${head}.${body}`))).toBe(true);
    expect(sentJwt(1)).toBe(jwt);
    expect(jwt).not.toContain(t);
  });

  test("the key id and issuer can come from the configuration with a bare PEM; users and invitations stay closed", async () => {
    const t = await token({ p: ["asc"] });
    const PROVIDERS = JSON.stringify({ asc: { jwt: { alg: "ES256", aud: "appstoreconnect-v1", kid: "CFGKID", iss: "cfg-issuer" } } });
    await call("/asc/v1/apps", { headers: { authorization: `Bearer ${t}` } }, { PROVIDERS, ASC_PRIVATE_KEY: pem });
    expect(decode(sentJwt(0).split(".")[0]).kid).toBe("CFGKID");
    expect((await call("/asc/v1/users", { headers: { authorization: `Bearer ${t}` } }, { PROVIDERS, ASC_PRIVATE_KEY: pem })).status).toBe(403);
    expect(calls).toHaveLength(1);
  });

  test("a key it cannot read answers 503 without calling the provider; a bad jwt setting stops the gateway", async () => {
    const t = await token({ p: ["asc"] });
    const res = await call("/asc/v1/apps", { headers: { authorization: `Bearer ${t}` } }, { ASC_PRIVATE_KEY: "not a key" });
    expect(res.status).toBe(503);
    expect(calls).toHaveLength(0);
    expect(() => configuredRoutes(JSON.stringify({ asc: { jwt: { alg: "HS256", aud: "x" } } }))).toThrow();
    expect(() => configuredRoutes(JSON.stringify({ asc: { jwt: { alg: "ES256", aud: "x", ttlSeconds: 99999 } } }))).toThrow();
  });
});

describe("federated credential binding", () => {
  const providers = JSON.stringify({ openai: { binding: "OPENAI_FEDERATED" } });
  const binding = () => {
    const seen: { url: string; init: RequestInit }[] = [];
    return {
      seen,
      fetch: async (input: RequestInfo | URL, init: RequestInit = {}) => {
        seen.push({ url: String(input), init });
        return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
    };
  };

  test("goes out through the binding, with no key and no grant token", async () => {
    const fed = binding();
    const res = await call("/openai/v1/models?limit=2", { headers: { authorization: `Bearer ${await token()}`, "openai-project": "p" } }, {
      PROVIDERS: providers, OPENAI_API_KEY: undefined, OPENAI_FEDERATED: fed
    });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(0);
    expect(fed.seen).toHaveLength(1);
    expect(fed.seen[0].url).toBe("https://api.openai.com/v1/models?limit=2");
    const headers = new Headers(fed.seen[0].init.headers);
    expect(headers.get("authorization")).toBeNull();
  });

  test("a POST body reaches the binding", async () => {
    const fed = binding();
    const res = await call("/openai/v1/responses", {
      method: "POST", body: JSON.stringify({ model: "m", input: "hi" }),
      headers: { authorization: `Bearer ${await token()}`, "content-type": "application/json" }
    }, { PROVIDERS: providers, OPENAI_FEDERATED: fed });
    expect(res.status).toBe(200);
    expect(fed.seen[0].init.method).toBe("POST");
    expect(await new Response(fed.seen[0].init.body as BodyInit).text()).toBe(JSON.stringify({ model: "m", input: "hi" }));
  });

  test("path rules still apply before the binding", async () => {
    const fed = binding();
    const res = await call("/openai/v1/organization/admin_api_keys", { headers: { authorization: `Bearer ${await token()}` } }, {
      PROVIDERS: JSON.stringify({ openai: { binding: "OPENAI_FEDERATED", deny: [{ path: "/v1/organization" }] } }), OPENAI_FEDERATED: fed
    });
    expect(res.status).toBe(403);
    expect(fed.seen).toHaveLength(0);
  });

  test("without the binding deployed, the key serves as before", async () => {
    const res = await call("/openai/v1/models", { headers: { authorization: `Bearer ${await token()}` } }, { PROVIDERS: providers });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(new Headers(calls[0].init.headers).get("authorization")).toBe("Bearer sk-real-openai");
  });

  test("a WebSocket upgrade uses the key, not the binding", async () => {
    const fed = binding();
    await call("/openai/v1/realtime?model=m", { headers: { authorization: `Bearer ${await token()}`, upgrade: "websocket" } }, {
      PROVIDERS: providers, OPENAI_FEDERATED: fed
    });
    expect(fed.seen).toHaveLength(0);
    expect(calls).toHaveLength(1);
    expect(new Headers(calls[0].init.headers).get("authorization")).toBe("Bearer sk-real-openai");
  });

  test("neither binding nor key: key_not_configured", async () => {
    const res = await call("/openai/v1/models", { headers: { authorization: `Bearer ${await token()}` } }, { PROVIDERS: providers, OPENAI_API_KEY: undefined });
    expect(res.status).toBe(503);
    expect((await res.json() as { error: string }).error).toBe("key_not_configured");
  });

  test("configuration is checked", () => {
    expect(configuredRoutes(providers).providers.openai.binding).toBe("OPENAI_FEDERATED");
    expect(() => configuredRoutes(JSON.stringify({ openai: { binding: "lower-case" } }))).toThrow();
    expect(() => configuredRoutes(JSON.stringify({ openai: { binding: 42 } }))).toThrow();
    expect(() => configuredRoutes(JSON.stringify({ asc: { binding: "ASC_FEDERATED" } }))).toThrow();
  });
});
