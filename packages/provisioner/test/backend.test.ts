import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import worker, { type Env } from "../src/index";
import { backendCanonical, BackendSpecError, parseBackendSpec } from "../src/backend";
import { signGrantToken } from "../../gateway/src/token";
import { b64urlDecode, b64urlEncode, sha256b64 } from "../../issuer/src/crypto";
import { ed25519Pkcs8, passkey, type Passkey, sqliteD1 } from "./helpers";

// The shared case: chekusu/cloud.sandbank.dev scripts/tyo-shipkey-backend.test.mjs holds the same input and expects
// the same canonical string. Change both together.
export const SHARED_INPUT = {
  product: "probe-ios", repo: "chekusu/probe-ios", zones: ["probe.example"], stage: true,
  copy: ["DEEPSEEK_API_KEY", "GEMINI_API_KEY=workspace", "DEEPSEEK_API_KEY"], generate: ["MEDIA_LINK_SECRET"],
  oauthRedirects: ["https://api.probe.example/oauth/chekusu/callback"], oauthName: "Probe", sandbankCredit: 10, reason: "  new product  "
};
export const SHARED_CANONICAL =
  '{"product":"probe-ios","repo":"chekusu/probe-ios","zones":["probe.example"],"containers":false,"stage":true,"runner":"gha-deploy",' +
  '"sandbankCredit":10,"copy":["DEEPSEEK_API_KEY","GEMINI_API_KEY"],"generate":["MEDIA_LINK_SECRET"],' +
  '"oauthRedirects":["https://api.probe.example/oauth/chekusu/callback"],"oauthName":"Probe","stream":false,"streamWorkers":[],"reason":"new product"}';

describe("backend spec", () => {
  test("normalizes exactly as the TYO runner does", () => {
    const spec = parseBackendSpec(SHARED_INPUT, { product: "x", reason: "" })!;
    expect(backendCanonical(spec)).toBe(SHARED_CANONICAL);
    // workers: in the canonical form only when given, last (chekusu/cloud.sandbank.dev scripts/tyo-shipkey-backend.test.mjs).
    const withWorkers = parseBackendSpec({ ...SHARED_INPUT, workers: ["probe-api", "probe-api-stage", "probe-api"] }, { product: "x", reason: "" })!;
    expect(backendCanonical(withWorkers)).toBe(SHARED_CANONICAL.replace(/}$/, ',"workers":["probe-api","probe-api-stage"]}'));
    expect(() => parseBackendSpec({ ...SHARED_INPUT, workers: ["Bad_Name"] }, { product: "x", reason: "" })).toThrow(/workers/);
  });

  test("product and reason default to the request's", () => {
    const spec = parseBackendSpec({ stage: true }, { product: "acme-app", reason: "launch" })!;
    expect(spec).toMatchObject({ product: "acme-app", reason: "launch", runner: "gha-deploy", stage: true });
    expect(parseBackendSpec(undefined, { product: "a", reason: "b" })).toBeNull();
  });

  test("refuses what the runner refuses", () => {
    const bad = [
      { secret: "x" }, { repo: "other/repo" }, { runner: "root" }, { sandbankCredit: 1000 }, { copy: ["CLOUDFLARE_API_TOKEN"] },
      { oauthRedirects: ["http://insecure.example/cb"] }, { streamWorkers: ["w"] }, { product: "a..b" }
    ];
    for (const input of bad) expect(() => parseBackendSpec(input, { product: "acme-app", reason: "r" })).toThrow(BackendSpecError);
    expect(() => parseBackendSpec({}, { product: "acme-app", reason: "" })).toThrow(/reason/);
  });
});

const ORIGIN = "https://keys.test";
const RUNNER_TOKEN = "runner-token-for-tests";
let db: ReturnType<typeof sqliteD1>;
let signing: { pem: string; x: string };
let issuerKey: CryptoKey;
let issuerX: string;
let owner: Passkey;
let runnerHash: string;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  signing = await ed25519Pkcs8();
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  issuerKey = pair.privateKey;
  issuerX = b64urlEncode(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  owner = await passkey("ES256", "keys.test", ORIGIN);
  runnerHash = await sha256b64(RUNNER_TOKEN);
});

beforeEach(() => {
  db = sqliteD1();
  globalThis.fetch = (async () => new Response(JSON.stringify({ success: true }), { status: 200 })) as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });

const env = (over: Partial<Env> = {}): Env => ({
  DB: db, RP_ID: "keys.test", APPROVERS: [{ id: owner.id, name: "owner", publicKey: owner.publicKey }],
  PROVISION_SIGNING_KEY: signing.pem, REQUESTER_PUBLIC_KEYS: JSON.stringify([issuerX]), GATEWAY_AUDIENCE: "gw.test",
  PROVIDERS: "openai,deepseek", PROTECTED_WORKERS: "shipkey-provisioner", CLOUDFLARE_ACCOUNT_ID: "acct",
  CLOUDFLARE_API: "https://cf.test/client/v4", CLOUDFLARE_PROVISION_TOKEN: "cf-test", BACKEND_RUNNER_TOKEN_SHA256: runnerHash, ...over
});

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}, over: Partial<Env> = {}) {
  const res = await worker.fetch(new Request(`${ORIGIN}/provision${path}`, {
    method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body)
  }), env(over));
  return { status: res.status, data: await res.json() as any };
}

const asker = async () => ({
  authorization: `Bearer ${await signGrantToken({ v: 1, gid: "cg-asker000000001", env: "cloud-env", exp: Math.floor(Date.now() / 1000) + 600, p: ["openai"] } as any, issuerKey)}`
});
const runner = { authorization: `Bearer ${RUNNER_TOKEN}` };

async function approve(code: string) {
  const options = await call("POST", "/actions/options", { action: "approve", code });
  const credential = await owner.sign(options.data.publicKey.challenge);
  return call("POST", "/actions/act", { action: "approve", code, credential });
}

describe("backend plans", () => {
  test("asked from the cloud, approved with the passkey, pulled by the runner with what it needs to check that passkey itself", async () => {
    const asked = await call("POST", "/requests", { product: "probe-ios", note: "new product", backend: SHARED_INPUT }, await asker());
    expect(asked.status).toBe(200);
    expect(asked.data.request.backend).toEqual(JSON.parse(SHARED_CANONICAL));
    expect((await call("GET", "/backend/approved", undefined, runner)).data.plans).toEqual([]);

    const done = await approve(asked.data.code);
    expect(done.status).toBe(200);
    expect(done.data.request).toMatchObject({ status: "approved", backendRun: { state: "approved" } });

    expect((await call("GET", "/backend/approved")).status).toBe(401);
    expect((await call("GET", "/backend/approved", undefined, { authorization: "Bearer wrong" })).status).toBe(401);
    const pulled = await call("GET", "/backend/approved", undefined, runner);
    expect(pulled.status).toBe(200);
    expect(pulled.data.challenge).toEqual({ prefix: "shipkey-provisioner:v1", action: "approve", rpId: "keys.test", origin: ORIGIN });
    const [plan] = pulled.data.plans;
    expect(plan.backend).toBe(SHARED_CANONICAL);
    // What the runner does: rebuild the plan hash from the parts (the backend slot being its own canonical form), then
    // the challenge, and compare it with the one the passkey signed.
    expect(plan.parts.at(-1)).toBe(SHARED_CANONICAL);
    const hash = await sha256b64(JSON.stringify(plan.parts));
    expect(hash).toBe(plan.planHash);
    const challenge = await sha256b64(`shipkey-provisioner:v1\napprove\n${plan.id}\n${hash}\n${plan.approval.nonce}`);
    const clientData = JSON.parse(new TextDecoder().decode(b64urlDecode(plan.approval.credential.response.clientDataJSON)));
    expect(clientData.challenge).toBe(challenge);
    expect(plan.approval.credential.id).toBe(owner.id);

    expect((await call("POST", `/backend/${plan.id}/result`, { state: "provisioned", message: "deploy.probe-ios is set up" })).status).toBe(401);
    expect((await call("POST", `/backend/${plan.id}/result`, { state: "maybe" }, runner)).status).toBe(400);
    const reported = await call("POST", `/backend/${plan.id}/result`, { state: "provisioned", message: "deploy.probe-ios is set up" }, runner);
    expect(reported.data.backend).toMatchObject({ state: "provisioned", message: "deploy.probe-ios is set up" });
    // Run once: no longer handed out, and a second report changes nothing.
    expect((await call("GET", "/backend/approved", undefined, runner)).data.plans).toEqual([]);
    expect((await call("POST", `/backend/${plan.id}/result`, { state: "failed" }, runner)).data.backend.state).toBe("provisioned");
    expect((await call("GET", `/requests/${plan.id}`)).data.backend).toMatchObject({ state: "provisioned" });
  });

  test("a backend plan with an apple block and a token: the hash covers all three", async () => {
    const asked = await call("POST", "/requests", {
      product: "probe-ios", providers: ["openai"], note: "launch", backend: { stage: true },
      apple: { bundleId: "com.chekusu.probe", name: "Probe" }
    }, await asker(), { ASC_KEY_ID: "k", ASC_ISSUER_ID: "i", ASC_PRIVATE_KEY: "p" });
    expect(asked.status).toBe(200);
    const row = db.sqlite.query("SELECT plan_hash FROM requests").get() as { plan_hash: string };
    const parts = ["probe-ios", "probe-ios", "GATEWAY_TOKEN", ["openai"], 365, "gw.test",
      ["com.chekusu.probe", "Probe", "com.chekusu.probe", "en-US", "Internal", null], backendCanonical(asked.data.request.backend)];
    expect(await sha256b64(JSON.stringify(parts))).toBe(row.plan_hash);
  });

  test("without a runner, no backend block is taken; old plans hash as before", async () => {
    const refused = await call("POST", "/requests", { product: "probe-ios", backend: { stage: true }, note: "x" }, await asker(), { BACKEND_RUNNER_TOKEN_SHA256: "" });
    expect(refused).toMatchObject({ status: 503, data: { error: "backend_not_configured" } });
    const bad = await call("POST", "/requests", { product: "probe-ios", backend: { runner: "root" }, note: "x" }, await asker());
    expect(bad).toMatchObject({ status: 400, data: { error: "bad_backend" } });
    const plain = await call("POST", "/requests", { product: "acme-app", providers: ["openai"] }, await asker());
    const row = db.sqlite.query("SELECT plan_hash FROM requests WHERE id = ?").get(plain.data.request.id) as { plan_hash: string };
    expect(await sha256b64(JSON.stringify(["acme-app", "acme-app", "GATEWAY_TOKEN", ["openai"], 365, "gw.test"]))).toBe(row.plan_hash);
  });
});

describe("what the owner sees", () => {
  test("the mail names every option that changes the TYO run, containers and the runner included", async () => {
    const sent: any[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init: RequestInit = {}) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const asked = await call("POST", "/requests", { product: "probe-ios", note: "x", backend: { containers: true, runner: "gha-image" } }, await asker(),
      { NOTIFY_EMAIL_TOKEN: "m", NOTIFY_FROM: "keys@test", NOTIFY_TO: "owner@test" });
    expect(asked.status).toBe(200);
    expect(sent[0].text).toContain("Workers Containers");
    expect(sent[0].text).toContain("gha-image");
  });
});
