import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { parseCiRules, signedMessage } from "../src/ci";
import { b64urlDecode, b64urlEncode } from "../src/crypto";
import worker, { type Env } from "../src/index";
import { GITHUB_ISSUER, resetHayabuildJwksCache, resetJwksCache } from "../src/oidc";
import { DEPLOY_SIGNING_CONTEXT, provisionedRule, resetProvisionedCache } from "../src/provisioned";
import { ed25519Pkcs8, type Passkey, passkey, sqliteD1 } from "./helpers";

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
let hb: CryptoKeyPair;
let hbJwk: JsonWebKey;
const HB = "https://api.haya.test";
let other: CryptoKeyPair;
let signing: { pem: string; x: string };
let approver: Passkey;
let stranger: Passkey;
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
  hb = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  hbJwk = await crypto.subtle.exportKey("jwk", hb.publicKey);
  approver = await passkey("ES256", "keys.test", AUD);
  stranger = await passkey("ES256", "keys.test", AUD);
});

beforeEach(async () => {
  db = sqliteD1();
  calls = [];
  now = realNow();
  Date.now = () => now;
  resetJwksCache();
  resetHayabuildJwksCache();
  resetProvisionedCache();
  const jwk = await crypto.subtle.exportKey("jwk", rsa.publicKey);
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    let body: any = init.body;
    try { body = JSON.parse(String(init.body)); } catch { /* none */ }
    calls.push({ method, url, body });
    const ok = (result: unknown) => new Response(JSON.stringify({ success: true, result }));
    if (url === `${HB}/.well-known/jwks`) return new Response(JSON.stringify({ keys: [{ kty: "OKP", crv: "Ed25519", x: hbJwk.x, kid: "hb1", alg: "EdDSA", use: "sig" }] }));
    if (url === `${GITHUB_ISSUER}/.well-known/jwks`) return new Response(JSON.stringify({ keys: [{ ...jwk, kid: "gh1", alg: "RS256", use: "sig" }] }));
    if (url.endsWith("/tokens/permission_groups")) return ok([{ id: "pg-we", name: "Individual Workers Editor" }, { id: "pg-ws", name: "Workers Scripts Write" }, { id: "pg-rw", name: "Workers Routes Write" }, { id: "pg-zr", name: "Zone Read" }, { id: "pg-d1", name: "D1 Write" }]);
    if (url.endsWith(`/accounts/${ACCOUNT}/tokens`) && method === "POST") return ok({ id: "ci-token-1", value: "ci-value-1" });
    if (url.includes("/tokens/ci-token-1") && method === "DELETE") return ok({});
    if (url.endsWith("/email/sending/send")) return ok({});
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

describe("deploy approvals", () => {
  const SHA = "a".repeat(40);
  const SHA2 = "b".repeat(40);
  const gated = (over: Record<string, unknown> = {}): Partial<Env> => ({
    CI_RULES: JSON.stringify([{ ...RULES[0], sign: [], approval: "passkey", ...over }]),
    APPROVERS: JSON.stringify([{ id: approver.id, name: "owner", publicKey: approver.publicKey }]),
    NOTIFY_EMAIL_TOKEN: "mail-token", NOTIFY_FROM: "keys@keys.test", NOTIFY_TO: "owner@keys.test"
  });
  const ask = async (claims: Record<string, unknown> = {}, over: Partial<Env> = gated()) => {
    db.sqlite.run("DELETE FROM ci_tokens");   // the Cloudflare stand-in answers the same token id every time
    return call("/ci/token", await oidc({ sha: SHA, actor: "some-agent", ...claims }), undefined, over);
  };
  const decide = async (id: string, action: "approve" | "reject", key: Passkey = approver, over: Partial<Env> = gated()) => {
    const options = await call(`/ci/approvals/${id}/${action}/options`, null, {}, over);
    if (options.status !== 200) return options;
    return call(`/ci/approvals/${id}/${action}`, null, { credential: await key.sign(options.data.publicKey.challenge) }, over);
  };
  const mails = () => calls.filter((c) => c.url.endsWith("/email/sending/send"));
  const minted = () => calls.filter((c) => c.method === "POST" && c.url.endsWith("/tokens"));

  test("a gated rule's token waits for a passkey approval of the commit, then is handed out once", async () => {
    const first = await ask();
    expect(first.status).toBe(202);
    expect(first.data).toMatchObject({ status: "approval_pending", rule: "gateway-deploy", sha: SHA, retryAfterSeconds: 15 });
    expect(first.data.approveUrl).toBe(`${AUD}/deploy#${first.data.approval}`);
    expect(minted()).toHaveLength(0);
    // The owner is mailed once, with the link and the commit; asking again (another run, a retry) is the same ask.
    expect(mails()).toHaveLength(1);
    expect(mails()[0].body.text).toContain(first.data.approveUrl);
    expect(mails()[0].body.text).toContain(`https://github.com/acme/infra/commit/${SHA}`);
    const again = await ask({ run_id: "988" });
    expect(again.status).toBe(202);
    expect(again.data.approval).toBe(first.data.approval);
    expect(mails()).toHaveLength(1);

    const view = await call(`/ci/approvals/${first.data.approval}`, null, {}, gated());
    expect(view.data).toMatchObject({ status: "pending", rule: "gateway-deploy", ruleCurrent: true, repository: "acme/infra", sha: SHA, previousSha: null, actor: "some-agent", runId: "987", minutes: 30 });
    expect(view.data.cloudflare[0]).toMatchObject({ scope: "worker", workers: [WORKER] });
    expect(view.data.permissions).toEqual([{ kind: "cloudflare", detail: "worker", count: 1, items: [{ icon: "cf.workers", label: "Workers", sub: "Script", write: true }] }]);

    const approved = await decide(first.data.approval, "approve");
    expect(approved.status).toBe(200);
    expect(approved.data).toMatchObject({ status: "approved", decidedBy: "passkey:owner" });
    const token = await ask({ run_id: "988" });
    expect(token.status).toBe(200);
    expect(token.data).toMatchObject({ status: "issued", cloudflareToken: "ci-value-1" });
    expect(minted()).toHaveLength(1);
    expect(db.sqlite.query("SELECT status, used_run FROM ci_approvals").all()).toEqual([{ status: "used", used_run: "988" }]);

    // The approval bought one token: deploying the same commit again asks again, and names what was deployed last.
    const redeploy = await ask();
    expect(redeploy.status).toBe(202);
    expect(redeploy.data.approval).not.toBe(first.data.approval);
    expect(minted()).toHaveLength(1);
    const next = await ask({ sha: SHA2 });
    expect((await call(`/ci/approvals/${next.data.approval}`, null, {}, gated())).data.previousSha).toBe(SHA);
  });

  test("an approval is for its own commit, rule and repository, and only from an approver's passkey", async () => {
    const a = await ask();
    const b = await ask({ sha: SHA2 });
    expect(a.data.approval).not.toBe(b.data.approval);
    // A stranger's passkey uses the challenge up and approves nothing.
    expect((await decide(a.data.approval, "approve", stranger)).status).toBe(401);
    // A challenge made for one ask or action does not work for another, nor twice.
    const options = await call(`/ci/approvals/${a.data.approval}/approve/options`, null, {}, gated());
    const credential = await approver.sign(options.data.publicKey.challenge);
    expect((await call(`/ci/approvals/${b.data.approval}/approve`, null, { credential }, gated())).status).toBe(400);
    expect((await call(`/ci/approvals/${a.data.approval}/reject`, null, { credential }, gated())).status).toBe(400);
    expect((await call(`/ci/approvals/${a.data.approval}/approve`, null, { credential }, gated())).status).toBe(200);
    expect((await call(`/ci/approvals/${a.data.approval}/approve`, null, { credential }, gated())).status).toBe(409);
    // The other commit still waits.
    expect((await ask({ sha: SHA2 })).status).toBe(202);
    expect((await ask()).status).toBe(200);
    expect(minted()).toHaveLength(1);
    // A grant challenge is not a deploy challenge: the grant endpoints do not know the ask.
    expect((await call(`/grants/${a.data.approval}/approve/options`, null, {}, gated())).status).not.toBe(200);
    expect((await call("/ci/approvals/ca-nope", null, {}, gated())).status).toBe(404);
  });

  test("a rejected commit never gets a token; an unanswered ask and an uncollected approval lapse", async () => {
    const asked = await ask();
    expect((await decide(asked.data.approval, "reject")).data).toMatchObject({ status: "rejected", decidedBy: "passkey:owner" });
    const refused = await ask();
    expect(refused.status).toBe(403);
    expect(refused.data.error).toBe("approval_rejected");
    expect((await decide(asked.data.approval, "approve")).status).toBe(409);
    // Cleanup never forgets a rejection.
    now += 120 * 86_400_000;
    await worker.scheduled({}, env(gated()));
    expect((await ask()).data.error).toBe("approval_rejected");

    const other = await ask({ sha: SHA2 });
    now += 25 * 3_600_000;
    expect((await call(`/ci/approvals/${other.data.approval}`, null, {}, gated())).data.status).toBe("lapsed");
    const fresh = await ask({ sha: SHA2 });
    expect(fresh.status).toBe(202);
    expect(fresh.data.approval).not.toBe(other.data.approval);
    expect((await decide(fresh.data.approval, "approve")).status).toBe(200);
    now += 61 * 60_000;
    expect((await ask({ sha: SHA2 })).status).toBe(202);
    expect(minted()).toHaveLength(0);
  });

  test("a changed rule needs a new approval; two runs cannot both use one", async () => {
    const asked = await ask();
    expect((await decide(asked.data.approval, "approve")).status).toBe(200);
    // The rule now reaches another Worker: what was approved is not what would be handed out.
    const wider = gated({ cloudflare: [{ scope: "worker", workers: [WORKER, "f".repeat(32)], permissions: ["Individual Workers Editor"] }] });
    const changed = await ask({}, wider);
    expect(changed.status).toBe(202);
    expect(changed.data.approval).not.toBe(asked.data.approval);
    expect(minted()).toHaveLength(0);
    expect((await decide(changed.data.approval, "approve", approver, wider)).status).toBe(200);
    const [one, two] = await Promise.all([ask({ run_id: "1" }, wider), ask({ run_id: "2" }, wider)]);
    expect([one.status, two.status].sort()).toEqual([200, 202]);
    expect(minted()).toHaveLength(1);
  });

  test("the ask is bounded and needs a commit, approvers and a token-only rule", async () => {
    expect((await ask({ sha: undefined })).status).toBe(401);
    expect((await ask({}, { ...gated(), APPROVERS: "[]" })).status).toBe(503);
    for (let i = 0; i < 5; i++) expect((await ask({ sha: String(i).repeat(40) })).status).toBe(202);
    expect((await ask({ sha: "9".repeat(40) })).status).toBe(429);
    expect(mails()).toHaveLength(5);
    expect(() => parseCiRules([{ ...RULES[0], approval: "passkey" }])).toThrow("approval covers");
    expect(() => parseCiRules([{ ...RULES[0], sign: [], approval: "email" }])).toThrow("approval");
    // Rules without an approval are untouched: no ask, no wait.
    expect((await call("/ci/token", await oidc({ sha: SHA }))).status).toBe(200);
    expect(db.sqlite.query("SELECT COUNT(*) AS n FROM ci_approvals WHERE rule = 'gateway-deploy' AND status = 'pending'").get()).toEqual({ n: 5 });
  });

  test("the deploy page is served and holds no data", async () => {
    const res = await worker.fetch(new Request("https://keys.test/deploy"), env());
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    const html = await res.text();
    expect(html).toContain("/ci/approvals/");
    // Deployed tree against asked tree (two dots), not from their merge base.
    expect(html).toContain('d.previousSha + ".." + d.sha');
    expect(html).toContain("function permissionGroups(");
  });
});

describe("Hayabuild jobs", () => {
  const SHA = "c".repeat(40);
  const REPO = "forgejo:acme/app";
  const rule = (over: Record<string, unknown> = {}) => ({
    name: "app-stage", source: "hayabuild", issuer: HB, repository: REPO, gitServer: "https://git.acme.test",
    ref: "refs/heads/stage", check: "deploy", minutes: 30,
    cloudflare: [{ scope: "worker", workers: [WORKER], permissions: ["Individual Workers Editor"] }], ...over
  });
  const hbEnv = (...rules: Record<string, unknown>[]): Partial<Env> => ({
    CI_RULES: JSON.stringify(rules.length ? rules : [rule()]),
    APPROVERS: JSON.stringify([{ id: approver.id, name: "owner", publicKey: approver.publicKey }]),
    NOTIFY_EMAIL_TOKEN: "mail-token", NOTIFY_FROM: "keys@keys.test", NOTIFY_TO: "owner@keys.test"
  });
  let n = 0;
  async function job(over: Record<string, unknown> = {}, opts: { key?: CryptoKey; alg?: string } = {}) {
    const part = (v: unknown) => b64urlEncode(new TextEncoder().encode(JSON.stringify(v)));
    const head = part({ alg: opts.alg ?? "EdDSA", typ: "JWT", kid: "hb1" });
    const body = part({
      iss: HB, sub: `repo:${REPO}:ref:refs/heads/stage`, aud: AUD, iat: Math.floor(now / 1000), nbf: Math.floor(now / 1000) - 5, exp: Math.floor(now / 1000) + 300,
      jti: `hb-${++n}`, repository: REPO, repository_owner: "forgejo:acme", owner: "forgejo:acme", ref: "refs/heads/stage", sha: SHA, event: "push",
      job_id: `job_${n}`, git_server: "https://git.acme.test", check: "deploy", runner_isolation: "slot-user", ...over
    });
    const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, opts.key ?? hb.privateKey, new TextEncoder().encode(`${head}.${body}`)));
    return `${head}.${body}.${b64urlEncode(sig)}`;
  }
  const minted = () => calls.filter((c) => c.method === "POST" && c.url.endsWith("/tokens"));

  test("a push job of the rule's check, repository, server and ref on an isolated runner gets the token", async () => {
    const res = await call("/ci/token", await job(), undefined, hbEnv());
    expect(res.status).toBe(200);
    expect(res.data).toMatchObject({ rule: "app-stage", cloudflareToken: "ci-value-1" });
    expect(minted()[0].body.name).toBe("ci app-stage job_1");
    expect(db.sqlite.query("SELECT rule, repository, run_id FROM ci_tokens").all()).toEqual([{ rule: "app-stage", repository: REPO, run_id: "job_1" }]);
  });

  test("anything else is refused", async () => {
    const other = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const cases: [string, number][] = [
      // Started by a person or an agent (any ref they like), or a pull request.
      [await job({ event: "manual" }), 403],
      [await job({ event: "pull_request", ref: "refs/pull/1/merge" }), 403],
      [await job({ ref: "refs/heads/feature" }), 403],
      [await job({ check: "test" }), 403],
      [await job({ repository: "forgejo:acme/other" }), 403],
      [await job({ git_server: "https://git.evil.test" }), 403],
      [await job({ runner_isolation: "none" }), 403],
      [await job({ runner_isolation: undefined }), 403],
      [await job({ aud: "https://elsewhere.test" }), 401],
      [await job({ exp: Math.floor(now / 1000) - 1 }), 401],
      [await job({}, { key: other.privateKey }), 401],
      // An issuer no rule names is GitHub's to judge (and it is not GitHub).
      [await job({ iss: "https://evil.test" }), 401],
    ];
    for (const [token, status] of cases) {
      db.sqlite.run("DELETE FROM ci_tokens");
      expect((await call("/ci/token", token, undefined, hbEnv())).status).toBe(status);
    }
    expect(minted()).toHaveLength(0);
    // A GitHub rule never matches a Hayabuild token, nor the other way round.
    const gh = await call("/ci/token", await oidc(), undefined, hbEnv());
    expect(gh.status).toBe(403);
  });

  test("rules: push only; no workflow; isolation none only with a passkey approval", () => {
    expect(() => parseCiRules([rule({ events: ["push", "manual"] })])).toThrow(/push events only/);
    expect(() => parseCiRules([rule({ workflow: ".github/workflows/x.yml" })])).toThrow(/no workflow/);
    expect(() => parseCiRules([rule({ check: undefined })])).toThrow(/check/);
    expect(() => parseCiRules([rule({ isolation: ["none"] })])).toThrow(/approval/);
    expect(() => parseCiRules([rule({ isolation: ["root"] })])).toThrow(/isolation/);
    expect(parseCiRules([rule({ isolation: ["none", "slot-user"], approval: "passkey" })])[0]).toMatchObject({ source: "hayabuild", isolation: ["none", "slot-user"], workflow: "hayabuild.json#deploy", repositoryId: "" });
    expect(parseCiRules([rule({ issuer: undefined })])[0].issuer).toBe("https://api.haya.build");
  });

  test("production on any runner waits for the owner's passkey, with the commit on its own git server", async () => {
    const prod = rule({ name: "app-prod", ref: "refs/heads/main", isolation: ["vm", "slot-user", "none"], approval: "passkey" });
    const over = hbEnv(rule(), prod);
    const first = await call("/ci/token", await job({ ref: "refs/heads/main", runner_isolation: "none" }), undefined, over);
    expect(first.status).toBe(202);
    expect(first.data).toMatchObject({ status: "approval_pending", rule: "app-prod", sha: SHA });
    const mail = calls.filter((c) => c.url.endsWith("/email/sending/send"));
    expect(mail).toHaveLength(1);
    expect(mail[0].body.text).toContain(`https://git.acme.test/acme/app/commit/${SHA}`);
    const view = await call(`/ci/approvals/${first.data.approval}`, null, {}, over);
    expect(view.data).toMatchObject({ repository: REPO, repoUrl: "https://git.acme.test/acme/app", workflow: "hayabuild.json#deploy" });
    const options = await call(`/ci/approvals/${first.data.approval}/approve/options`, null, {}, over);
    expect((await call(`/ci/approvals/${first.data.approval}/approve`, null, { credential: await approver.sign(options.data.publicKey.challenge) }, over)).status).toBe(200);
    const token = await call("/ci/token", await job({ ref: "refs/heads/main", runner_isolation: "none" }), undefined, over);
    expect(token.status).toBe(200);
    expect(token.data).toMatchObject({ rule: "app-prod", cloudflareToken: "ci-value-1" });
    // Stage needs no approval, but still an isolated runner.
    db.sqlite.run("DELETE FROM ci_tokens");
    expect((await call("/ci/token", await job(), undefined, over)).status).toBe(200);
    expect((await call("/ci/token", await job({ runner_isolation: "none" }), undefined, over)).status).toBe(403);
  });
});

describe("deploy rules the provisioner signed", () => {
  const SHA = "d".repeat(40);
  const REPO = "forgejo:acme/app";
  const ZONE = "aa3d92ef59d2e10961d94d275288e371";
  let prov: CryptoKeyPair;
  let provX: string;
  let store: Map<string, string>;
  beforeAll(async () => {
    prov = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    provX = b64urlEncode(new Uint8Array(await crypto.subtle.exportKey("raw", prov.publicKey)));
  });
  beforeEach(() => { store = new Map(); });
  const entry = (over: Record<string, unknown> = {}) => ({
    name: "p-app", request: "pr-00000000000000000000", product: "app", repository: REPO, gitServer: "https://git.acme.test", ref: "refs/heads/main",
    check: "deploy", worker: "app", workerId: WORKER, zones: [ZONE], d1: true, ...over
  });
  async function sign(rules: unknown[], key = prov.privateKey) {
    const doc = b64urlEncode(new TextEncoder().encode(JSON.stringify({ v: 1, at: now, rules })));
    const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key, new TextEncoder().encode(`${DEPLOY_SIGNING_CONTEXT}${doc}`)));
    store.set("deploy-rules", JSON.stringify({ doc, sig: b64urlEncode(sig) }));
  }
  const pEnv = (over: Partial<Env> = {}): Partial<Env> => ({
    CI_RULES: "[]", DEPLOY_RULES_STORE: { get: async (k: string) => store.get(k) ?? null }, DEPLOY_RULES_KEYS: provX, DEPLOY_RULES_ISSUER: HB,
    APPROVERS: JSON.stringify([{ id: approver.id, name: "owner", publicKey: approver.publicKey }]),
    NOTIFY_EMAIL_TOKEN: "mail-token", NOTIFY_FROM: "keys@keys.test", NOTIFY_TO: "owner@keys.test", ...over
  });
  let n = 0;
  async function job(over: Record<string, unknown> = {}) {
    const part = (v: unknown) => b64urlEncode(new TextEncoder().encode(JSON.stringify(v)));
    const head = part({ alg: "EdDSA", typ: "JWT", kid: "hb1" });
    const body = part({
      iss: HB, sub: `repo:${REPO}:ref:refs/heads/main`, aud: AUD, iat: Math.floor(now / 1000), nbf: Math.floor(now / 1000) - 5, exp: Math.floor(now / 1000) + 300,
      jti: `pj-${++n}`, repository: REPO, ref: "refs/heads/main", sha: SHA, event: "push", job_id: `job_p${n}`, git_server: "https://git.acme.test",
      check: "deploy", runner_isolation: "none", ...over
    });
    const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, hb.privateKey, new TextEncoder().encode(`${head}.${body}`)));
    return `${head}.${body}.${b64urlEncode(sig)}`;
  }
  const minted = () => calls.filter((c) => c.method === "POST" && c.url.endsWith("/tokens"));

  test("an entry becomes a Hayabuild rule that always waits for the passkey, scoped to its Worker, zones and D1", () => {
    expect(provisionedRule(entry(), HB)).toMatchObject({
      name: "p-app", source: "hayabuild", issuer: HB, repository: REPO, gitServer: "https://git.acme.test", ref: "refs/heads/main", check: "deploy",
      events: ["push"], isolation: ["vm", "slot-user", "none"], approval: "passkey", minutes: 30,
      cloudflare: [
        { scope: "worker", workers: [WORKER], permissions: ["Individual Workers Editor"] },
        { scope: "custom", permissions: ["Workers Routes Write", "Zone Read"], resources: { [`com.cloudflare.api.account.zone.${ZONE}`]: "*" } },
        { scope: "account", permissions: ["D1 Write"] }
      ]
    });
    expect(provisionedRule(entry({ d1: false, zones: [] }))!.cloudflare).toEqual([{ scope: "worker", workers: [WORKER], permissions: ["Individual Workers Editor"] }]);
    expect(provisionedRule(entry({ d1: false, zones: [], containers: true }))!.cloudflare).toEqual([
      { scope: "worker", workers: [WORKER], permissions: ["Individual Workers Editor"] },
      { scope: "account", permissions: ["Containers Write", "Cloudchamber Write"] }
    ]);
    expect(provisionedRule(entry({ containers: "yes" }))!.cloudflare).toHaveLength(3);
    // Nothing else can be asked for.
    for (const bad of [{ name: "app" }, { workerId: "app" }, { zones: ["*"] }, { ref: "refs/heads/feature" }, { check: "" }, { repository: "x" }]) {
      expect(provisionedRule(entry(bad))).toBeNull();
    }
  });

  test("a merge to main waits for the owner's passkey, then gets the token", async () => {
    await sign([entry(), entry({ name: "p-app-stage", ref: "refs/heads/stage", check: "deploy-stage", worker: "app-stage" })]);
    const first = await call("/ci/token", await job(), undefined, pEnv());
    expect(first.status).toBe(202);
    expect(first.data).toMatchObject({ status: "approval_pending", rule: "p-app", sha: SHA });
    const options = await call(`/ci/approvals/${first.data.approval}/approve/options`, null, {}, pEnv());
    expect((await call(`/ci/approvals/${first.data.approval}/approve`, null, { credential: await approver.sign(options.data.publicKey.challenge) }, pEnv())).status).toBe(200);
    const token = await call("/ci/token", await job(), undefined, pEnv());
    expect(token.status).toBe(200);
    expect(token.data.rule).toBe("p-app");
    const resources = minted()[0].body.policies.map((p: any) => p.resources);
    expect(resources[0]).toEqual({ [`com.cloudflare.api.account.${ACCOUNT}`]: { [`com.cloudflare.edge.worker.script.${WORKER}`]: "*" } });
    expect(resources[1]).toEqual({ [`com.cloudflare.api.account.zone.${ZONE}`]: "*" });
    // Stage: its own rule, also approved per commit.
    const stage = await call("/ci/token", await job({ ref: "refs/heads/stage", check: "deploy-stage" }), undefined, pEnv());
    expect(stage.status).toBe(202);
    expect(stage.data.rule).toBe("p-app-stage");
  });

  test("an unsigned list, another key's, or none at all gives nothing; CI_RULES wins a name", async () => {
    const other = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    await sign([entry()], other.privateKey);
    // No rule names the Hayabuild issuer then, so its token is not trusted at all.
    expect((await call("/ci/token", await job(), undefined, pEnv())).status).toBe(401);
    resetProvisionedCache();
    await sign([entry()]);
    expect((await call("/ci/token", await job(), undefined, pEnv({ DEPLOY_RULES_KEYS: undefined }))).status).toBe(401);
    resetProvisionedCache();
    expect((await call("/ci/token", await job(), undefined, pEnv({ DEPLOY_RULES_STORE: undefined }))).status).toBe(401);
    resetProvisionedCache();
    // A configured rule of the same name (here: for another check) replaces the provisioned one.
    const configured = [{ name: "p-app", source: "hayabuild", issuer: HB, repository: REPO, gitServer: "https://git.acme.test", ref: "refs/heads/main", check: "other",
      approval: "passkey", isolation: ["none"], cloudflare: [{ scope: "worker", workers: [WORKER], permissions: ["Individual Workers Editor"] }] }];
    expect((await call("/ci/token", await job(), undefined, pEnv({ CI_RULES: JSON.stringify(configured) }))).status).toBe(403);
    expect(minted()).toHaveLength(0);
  });
});
