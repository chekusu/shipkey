import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import worker, { type Env, upstreamUrl } from "../src/index";
import { PROVIDERS } from "../src/providers";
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

const call = (path: string, init: RequestInit = {}) => worker.fetch(new Request(`https://gw.test${path}`, init), env());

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

  test("RunPod GraphQL gets the key in the query too; REST goes to api.runpod.io/v2", async () => {
    const t = await token({ p: ["runpod-graphql", "runpod-rest"] });
    await call("/runpod-graphql/graphql?api_key=" + t, { method: "POST", body: "{}" });
    await call("/runpod-rest/v2/pods", { headers: { authorization: `Bearer ${t}` } });
    expect(calls[0].url).toBe("https://api.runpod.io/graphql?api_key=real-runpod");
    expect(new Headers(calls[0].init.headers).get("authorization")).toBe("Bearer real-runpod");
    expect(calls[1].url).toBe("https://api.runpod.io/v2/pods");
  });

  test("ARK goes to BytePlus ModelArk with the key as Bearer", async () => {
    const t = await token({ p: ["ark"] });
    await call("/ark/api/v3/models", { headers: { authorization: `Bearer ${t}` } });
    expect(calls[0].url).toBe("https://ark.ap-southeast.bytepluses.com/api/v3/models");
    expect(new Headers(calls[0].init.headers).get("authorization")).toBe("Bearer real-ark");
  });

  test("refuses missing, forged, expired and ungranted tokens without calling the provider", async () => {
    expect((await call("/openai/v1/models")).status).toBe(401);
    expect((await call("/openai/v1/models", { headers: { authorization: "Bearer sk-not-a-grant" } })).status).toBe(401);
    expect((await call("/openai/v1/models", { headers: { authorization: `Bearer ${await token({}, otherKey)}` } })).status).toBe(401);
    expect((await call("/openai/v1/models", { headers: { authorization: `Bearer ${await token({ exp: 1 })}` } })).status).toBe(401);
    const ungranted = await call("/openai/v1/models", { headers: { authorization: `Bearer ${await token({ p: ["gemini"] })}` } });
    expect(ungranted.status).toBe(403);
    expect((await call("/nope/x", { headers: { authorization: `Bearer ${await token()}` } })).status).toBe(404);
    expect(calls).toHaveLength(0);
  });

  test("a tampered payload fails the signature", async () => {
    const [prefix, , sig] = (await token()).split(".");
    const forged = `${prefix}.${b64urlEncode(new TextEncoder().encode(JSON.stringify(claims({ p: ["openai", "xai"] }))))}.${sig}`;
    expect(await verifyGrantToken(forged, [publicKey])).toBeNull();
  });

  test("revoked grants stop at once; an unreachable issuer fails closed after an hour", async () => {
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
    expect(await isRevoked("cg-a", "https://issuer.test/revoked", t0 + 180_000, (p) => pending.push(p))).toBe(false);
    await Promise.all(pending);
    expect(await isRevoked("cg-a", "https://issuer.test/revoked", t0 + 181_000)).toBe(true);
  });

  test("paths cannot climb out of the provider's base", () => {
    const q = new URLSearchParams();
    expect(upstreamUrl(PROVIDERS.openrouter, "/v1/../../x", q)).toBeNull();
    expect(upstreamUrl(PROVIDERS.openrouter, "/v1/%2e%2e/x", q)).toBeNull();
    expect(upstreamUrl(PROVIDERS.openrouter, "/v1/a%2fb", q)).toBeNull();
    expect(upstreamUrl(PROVIDERS.openrouter, "/v1/chat/completions", q)?.toString()).toBe("https://openrouter.ai/api/v1/chat/completions");
  });

  test("a provider whose key is not set answers 503", async () => {
    const res = await worker.fetch(new Request("https://gw.test/openai/v1/models", { headers: { authorization: `Bearer ${await token()}` } }), { ...env(), OPENAI_API_KEY: undefined });
    expect(res.status).toBe(503);
  });

  test("healthz lists providers and needs no token", async () => {
    const res = await call("/healthz");
    expect(res.status).toBe(200);
    expect((await res.json()).providers).toContain("openai");
  });
});
