import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { parseCiRules, signedMessage } from "../src/ci";
import { b64urlDecode, b64urlEncode } from "../src/crypto";
import worker, { type Env } from "../src/index";
import { GITHUB_ISSUER, resetJwksCache } from "../src/oidc";
import { ed25519Pkcs8, sqliteD1 } from "./helpers";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const AUD = "https://keys.test";
const WORKER = "07b64b3260f54ad8a64a3ad3dbd9161f";
const RULES = [{
  name: "gateway-deploy",
  repository: "acme/infra",
  repositoryId: "1234",
  ref: "refs/heads/main",
  workflow: ".github/workflows/gateway.yml",
  minutes: 30,
  cloudflare: [{ scope: "worker", workers: [WORKER], permissions: ["Individual Workers Editor"] }],
  sign: ["setup/*"]
}];

let rsa: CryptoKeyPair;
let other: CryptoKeyPair;
let signing: { pem: string; x: string };
let db: ReturnType<typeof sqliteD1>;
let calls: { method: string; url: string; body: any }[];
let now: number;
const realFetch = globalThis.fetch;
const realNow = Date.now;

beforeAll(async () => {
  const params = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
  rsa = (await crypto.subtle.generateKey(params, true, ["sign", "verify"])) as CryptoKeyPair;
  other = (await crypto.subtle.generateKey(params, true, ["sign", "verify"])) as CryptoKeyPair;
  signing = await ed25519Pkcs8();
});

beforeEach(async () => {
  db = sqliteD1();
  calls = [];
  now = realNow();
  Date.now = () => now;
  resetJwksCache();
  const jwk = await crypto.subtle.exportKey("jwk", rsa.publicKey);
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    let body: any = init.body;
    try { body = JSON.parse(String(init.body)); } catch { /* none */ }
    calls.push({ method, url, body });
    const ok = (result: unknown) => new Response(JSON.stringify({ success: true, result }));
    if (url === `${GITHUB_ISSUER}/.well-known/jwks`) return new Response(JSON.stringify({ keys: [{ ...jwk, kid: "gh1", alg: "RS256", use: "sig" }] }));
    if (url.endsWith("/tokens/permission_groups")) return ok([{ id: "pg-we", name: "Individual Workers Editor" }, { id: "pg-ws", name: "Workers Scripts Write" }]);
    if (url.endsWith(`/accounts/${ACCOUNT}/tokens`) && method === "POST") return ok({ id: "ci-token-1", value: "ci-value-1" });
    if (url.includes("/tokens/ci-token-1") && method === "DELETE") return ok({});
    return new Response("unexpected", { status: 599 });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  Date.now = realNow;
});

const env = (over: Partial<Env> = {}): Env => ({
  DB: db,
  GRANT_MANIFEST: { gateway: { providers: ["openai"] } },
  RP_ID: "keys.test",
  ISSUER_URL: AUD,
  GRANT_SIGNING_KEY: signing.pem,
  CLOUDFLARE_API: "https://cf.test/client/v4",
  CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
  CLOUDFLARE_ISSUER_TOKEN: "test-issuer-token",
  CI_RULES: JSON.stringify(RULES),
  ...over
});

let jtis = 0;
async function oidc(over: Record<string, unknown> = {}, opts: { key?: CryptoKey; kid?: string } = {}) {
  const part = (v: unknown) => b64urlEncode(new TextEncoder().encode(JSON.stringify(v)));
  const head = part({ alg: "RS256", typ: "JWT", kid: opts.kid ?? "gh1" });
  const wf = "acme/infra/.github/workflows/gateway.yml@refs/heads/main";
  const body = part({
    iss: GITHUB_ISSUER, aud: AUD, exp: Math.floor(now / 1000) + 300, iat: Math.floor(now / 1000),
    repository: "acme/infra", repository_id: "1234", repository_owner: "acme", ref: "refs/heads/main",
    event_name: "push", workflow_ref: wf, job_workflow_ref: wf, run_id: "987", jti: `jti-${++jtis}`, ...over
  });
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", opts.key ?? rsa.privateKey, new TextEncoder().encode(`${head}.${body}`)));
  return `${head}.${body}.${b64urlEncode(sig)}`;
}

async function call(path: string, token: string | null, body?: unknown, over: Partial<Env> = {}) {
  const res = await worker.fetch(new Request(`https://keys.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  }), env(over));
  return { status: res.status, data: await res.json() as any };
}

describe("CI tokens", () => {
  test("a matching run gets a short-lived Cloudflare token with the rule's policies, recorded for cleanup", async () => {
    const res = await call("/ci/token", await oidc());
    expect(res.status).toBe(200);
    expect(res.data).toMatchObject({ rule: "gateway-deploy", cloudflareToken: "ci-value-1", cloudflareAccountId: ACCOUNT, missing: [] });
    expect(Date.parse(res.data.expiresAt) - now).toBe(30 * 60_000);
    const create = calls.find((c) => c.method === "POST" && c.url.endsWith("/tokens"))!;
    expect(create.body.name).toBe("ci gateway-deploy 987");
    // Only the rule's Worker, by id, under the account: no other Worker of the account (the issuer's own included).
    expect(create.body.policies).toEqual([{
      effect: "allow",
      permission_groups: [{ id: "pg-we" }],
      resources: { [`com.cloudflare.api.account.${ACCOUNT}`]: { [`com.cloudflare.edge.worker.script.${WORKER}`]: "*" } }
    }]);
    expect(db.sqlite.query("SELECT rule, repository, run_id FROM ci_tokens").all()).toEqual([{ rule: "gateway-deploy", repository: "acme/infra", run_id: "987" }]);

    await worker.scheduled({}, env());
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    now += 31 * 60_000;
    await worker.scheduled({}, env());
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
  });

  test("anything else is refused", async () => {
    const wfOther = "acme/infra/.github/workflows/other.yml@refs/heads/main";
    const cases: [string | null, number][] = [
      [null, 401],
      ["not-a-jwt", 401],
      [await oidc({ aud: "https://elsewhere.test" }), 401],
      [await oidc({ exp: Math.floor(now / 1000) - 1 }), 401],
      [await oidc({ iss: "https://evil.test" }), 401],
      [await oidc({}, { key: other.privateKey }), 401],
      [await oidc({}, { kid: "unknown" }), 401],
      [await oidc({ event_name: "pull_request", ref: "refs/pull/1/merge" }), 403],
      [await oidc({ event_name: "pull_request" }), 403],
      [await oidc({ ref: "refs/heads/feature" }), 403],
      [await oidc({ repository_id: "999" }), 403],
      [await oidc({ workflow_ref: wfOther, job_workflow_ref: wfOther }), 403],
      [await oidc({ job_workflow_ref: "evil/lib/.github/workflows/x.yml@refs/heads/main" }), 403],
      [await oidc({ event_name: "workflow_run" }), 403],
      [await oidc({ jti: undefined }), 401]
    ];
    for (const [token, status] of cases) expect((await call("/ci/token", token)).status).toBe(status);
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/tokens"))).toBe(false);
  });

  test("an OIDC token buys one Cloudflare token; a job without job_workflow_ref still matches", async () => {
    const token = await oidc({ job_workflow_ref: undefined });
    expect((await call("/ci/token", token)).status).toBe(200);
    expect((await call("/ci/token", token)).status).toBe(409);
    expect(calls.filter((c) => c.method === "POST" && c.url.endsWith("/tokens"))).toHaveLength(1);
    now += 31 * 60_000;
    await worker.scheduled({}, env());
    expect(db.sqlite.query("SELECT COUNT(*) AS n FROM ci_used").get()).toEqual({ n: 0 });
  });

  test("no audience answers 503", async () => {
    expect((await call("/ci/token", await oidc(), undefined, { ISSUER_URL: "", CI_AUDIENCE: "" })).status).toBe(503);
  });

  test("broken rules answer 503; a rule may never cover pull requests", async () => {
    expect((await call("/ci/token", await oidc(), undefined, { CI_RULES: "[" })).status).toBe(503);
    expect(() => parseCiRules([{ ...RULES[0], events: ["pull_request"] }])).toThrow("pull request");
    expect(() => parseCiRules([{ ...RULES[0], minutes: 120 }])).toThrow("minutes");
    expect(() => parseCiRules([{ ...RULES[0], cloudflare: [], sign: [] }])).toThrow("grants nothing");
    expect(() => parseCiRules([{ ...RULES[0], cloudflare: [{ scope: "r2-bucket", bucket: "a/b", permissions: ["x"] }] }])).toThrow("bucket");
    expect(() => parseCiRules([{ ...RULES[0], events: ["workflow_run"] }])).toThrow("pull request");
  });

  test("a rule cannot hand out write access to every Worker of the account unless it says so", async () => {
    const withPolicy = (policy: unknown) => [{ ...RULES[0], cloudflare: [policy] }];
    for (const name of ["Workers Scripts Write", "Workers Editor", "Workers Admin", "workers scripts edit"]) {
      expect(() => parseCiRules(withPolicy({ scope: "account", permissions: [name] }))).toThrow("every Worker");
      expect(() => parseCiRules(withPolicy({ permissions: ["D1 Write", name] }))).toThrow("every Worker");
      expect(() => parseCiRules(withPolicy({ scope: "custom", permissions: [name], resources: { [`com.cloudflare.api.account.${ACCOUNT}`]: "*" } }))).toThrow("every Worker");
    }
    expect(parseCiRules(withPolicy({ scope: "account", permissions: ["Workers Scripts Write"], accountWide: true }))[0].cloudflare[0].scope).toBe("account");
    expect(parseCiRules(withPolicy({ scope: "account", permissions: ["D1 Write", "Workers Scripts Read"] }))).toHaveLength(1);
    // A Worker is named by its id: a name would mint a token Cloudflare refuses on the Worker.
    for (const workers of [undefined, [], ["shipkey-gateway"], [WORKER.toUpperCase()], [WORKER, 1]]) {
      expect(() => parseCiRules(withPolicy({ scope: "worker", workers, permissions: ["Individual Workers Editor"] }))).toThrow("ids");
    }
    const res = await call("/ci/token", await oidc(), undefined, { CI_RULES: JSON.stringify(withPolicy({ scope: "account", permissions: ["Workers Scripts Write"] })) });
    expect(res.status).toBe(503);
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/tokens"))).toBe(false);
  });

  test("a rule can require a protected ref and a deployment environment", async () => {
    const rules = (over: Record<string, unknown>) => ({ CI_RULES: JSON.stringify([{ ...RULES[0], ...over }]) });
    const status = async (over: Record<string, unknown>, claims: Record<string, unknown>) => {
      db.sqlite.run("DELETE FROM ci_tokens");   // the Cloudflare stand-in answers the same token id every time
      return (await call("/ci/token", await oidc(claims), undefined, rules(over))).status;
    };
    expect(await status({ protectedRef: true }, {})).toBe(403);
    expect(await status({ protectedRef: true }, { ref_protected: "false" })).toBe(403);
    expect(await status({ protectedRef: true }, { ref_protected: "true" })).toBe(200);
    expect(await status({ environment: "production" }, {})).toBe(403);
    expect(await status({ environment: "production" }, { environment: "staging" })).toBe(403);
    expect(await status({ environment: "production" }, { environment: "production" })).toBe(200);
    expect(await status({ protectedRef: true, environment: "production" }, { environment: "production" })).toBe(403);
    expect(await status({}, { ref_protected: "false" })).toBe(200);
    expect(() => parseCiRules([{ ...RULES[0], protectedRef: "yes" }])).toThrow("protectedRef");
    expect(() => parseCiRules([{ ...RULES[0], environment: "" }])).toThrow("environment");
  });
});

describe("CI signatures", () => {
  test("signs an allowed artifact; the signature verifies with the published key", async () => {
    const sha = "a".repeat(64);
    const res = await call("/ci/sign", await oidc(), { name: "setup/claude", sha256: sha });
    expect(res.status).toBe(200);
    expect(res.data).toMatchObject({ name: "setup/claude", sha256: sha, publicKey: signing.x });
    const key = await crypto.subtle.importKey("raw", b64urlDecode(signing.x), { name: "Ed25519" }, false, ["verify"]);
    const ok = await crypto.subtle.verify({ name: "Ed25519" }, key, b64urlDecode(res.data.signature),
      new TextEncoder().encode(signedMessage("setup/claude", sha, res.data.signedAt)));
    expect(ok).toBe(true);
    expect(signedMessage("x", sha, 1).startsWith("shipkey-sign:v1\n")).toBe(true);
  });

  test("with a CI signing key of its own, signatures are made with it and not with the grant signing key", async () => {
    const ciKey = await ed25519Pkcs8();
    const sha = "b".repeat(64);
    const res = await call("/ci/sign", await oidc(), { name: "setup/claude", sha256: sha }, { CI_SIGNING_KEY: ciKey.pem });
    expect(res.data.publicKey).toBe(ciKey.x);
    const key = await crypto.subtle.importKey("raw", b64urlDecode(ciKey.x), { name: "Ed25519" }, false, ["verify"]);
    expect(await crypto.subtle.verify({ name: "Ed25519" }, key, b64urlDecode(res.data.signature),
      new TextEncoder().encode(signedMessage("setup/claude", sha, res.data.signedAt)))).toBe(true);
    // Set but unusable: no signature at all.
    expect((await call("/ci/sign", await oidc(), { name: "setup/claude", sha256: sha }, { CI_SIGNING_KEY: "not a key" })).status).toBe(503);
  });

  test("refuses names the rule may not sign and malformed input", async () => {
    const token = await oidc();
    expect((await call("/ci/sign", token, { name: "release/app", sha256: "a".repeat(64) })).status).toBe(403);
    expect((await call("/ci/sign", token, { name: "setup/../x", sha256: "a".repeat(64) })).status).toBe(400);
    expect((await call("/ci/sign", token, { name: "setup/claude", sha256: "xyz" })).status).toBe(400);
    expect((await call("/ci/sign", await oidc({ event_name: "pull_request" }), { name: "setup/claude", sha256: "a".repeat(64) })).status).toBe(403);
  });
});
