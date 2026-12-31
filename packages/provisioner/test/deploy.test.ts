import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import worker, { type Env } from "../src/index";
import { DEPLOY_SIGNING_CONTEXT, deployCanonical, DeploySpecError, parseDeploySpec } from "../src/deploy";
import { planParts } from "../src/provisioner";
import { signGrantToken } from "../../gateway/src/token";
import { b64urlDecode, b64urlEncode } from "../../issuer/src/crypto";
import { ed25519Pkcs8, passkey, type Passkey, sqliteD1 } from "./helpers";

const ORIGIN = "https://keys.test";
const CF = "https://cf.test/client/v4";
let db: ReturnType<typeof sqliteD1>;
let signing: { pem: string; x: string };
let issuerKey: CryptoKey;
let issuerX: string;
let owner: Passkey;
const realFetch = globalThis.fetch;

// A fake Cloudflare: its Workers (name -> tag), their secrets (name -> value) and its zones.
let scripts: Map<string, string>;
let secrets: Map<string, Map<string, string>>;
let zones: Record<string, string>;
let calls: { method: string; path: string; body: any; auth: string | null }[];
let store: Map<string, string>;
let failSecrets: boolean;
let databases: Map<string, string>;
let buckets: Set<string>;
let failCreate: boolean;

const ok = (result: unknown) => new Response(JSON.stringify({ success: true, errors: [], messages: [], result }), { status: 200 });
const bad = (status: number, message: string) => new Response(JSON.stringify({ success: false, errors: [{ code: 1, message }], result: null }), { status });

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
  store = new Map();
  failSecrets = false;
  scripts = new Map([["existing-app", "a".repeat(32)]]);
  secrets = new Map([["existing-app", new Map([["SESSION_SECRET", "kept"]])]]);
  zones = { "acme.app": "zone-acme" };
  databases = new Map([["acme-assistant-stage", "d1-existing"]]);
  buckets = new Set();
  failCreate = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = u.pathname.replace("/client/v4", "");
    let body: any = null;
    if (typeof init?.body === "string") body = JSON.parse(init.body);
    else if (init?.body instanceof FormData) body = { form: [...init.body.keys()] };
    calls.push({ method, path, body, auth: new Headers(init?.headers).get("authorization") });
    if (path === "/accounts/acct/workers/scripts" && method === "GET") return ok([...scripts].map(([id, tag]) => ({ id, tag })));
    const script = path.match(/^\/accounts\/acct\/workers\/scripts\/([a-z0-9-]+)$/);
    if (script && method === "PUT" && failCreate) return bad(500, "internal error");
    if (script && method === "PUT") {
      scripts.set(script[1], (scripts.size + 1).toString(16).padStart(32, "b"));
      return ok({ id: script[1] });
    }
    const sec = path.match(/^\/accounts\/acct\/workers\/scripts\/([a-z0-9-]+)\/secrets$/);
    if (sec) {
      if (!scripts.has(sec[1])) return bad(404, "This Worker does not exist on your account.");
      if (failSecrets) return bad(403, "Authentication error");
      const mine = secrets.get(sec[1]) ?? new Map();
      secrets.set(sec[1], mine);
      if (method === "GET") return ok([...mine.keys()].map((name) => ({ name, type: "secret_text" })));
      const added = !mine.has(body.name);
      mine.set(body.name, body.text);
      // As Cloudflare does: 201 for a new secret.
      return new Response(JSON.stringify({ success: true, errors: [], messages: [], result: { name: body.name } }), { status: added ? 201 : 200 });
    }
    const settings = path.match(/^\/accounts\/acct\/workers\/scripts\/([a-z0-9-]+)\/settings$/);
    if (settings && method === "GET") return scripts.has(settings[1]) ? ok({ bindings: [] }) : bad(404, "This Worker does not exist on your account.");
    if (path === "/accounts/acct/d1/database" && method === "GET") return ok([...databases].map(([name, uuid]) => ({ name, uuid })));
    if (path === "/accounts/acct/d1/database" && method === "POST") {
      const uuid = `d1-${databases.size + 1}`;
      databases.set(body.name, uuid);
      return ok({ name: body.name, uuid });
    }
    const bucket = path.match(/^\/accounts\/acct\/r2\/buckets\/([a-z0-9-]+)$/);
    if (bucket && method === "GET") return buckets.has(bucket[1]) ? ok({ name: bucket[1] }) : bad(404, "The specified bucket does not exist.");
    if (path === "/accounts/acct/r2/buckets" && method === "POST") { buckets.add(body.name); return ok({ name: body.name }); }
    if (path === "/zones" && method === "GET") {
      const id = zones[u.searchParams.get("name") ?? ""];
      return ok(id ? [{ id, name: u.searchParams.get("name") }] : []);
    }
    return ok({});
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });

const kv = () => ({ put: async (k: string, v: string) => void store.set(k, v), get: async (k: string) => store.get(k) ?? null });

const env = (over: Partial<Env> = {}): Env => ({
  DB: db, RP_ID: "keys.test", APPROVERS: [{ id: owner.id, name: "owner", publicKey: owner.publicKey }],
  PROVISION_SIGNING_KEY: signing.pem, REQUESTER_PUBLIC_KEYS: JSON.stringify([issuerX]), GATEWAY_AUDIENCE: "gw.test",
  PROVIDERS: "openai,deepseek", PROTECTED_WORKERS: "shipkey-provisioner,shipkey-issuer", CLOUDFLARE_ACCOUNT_ID: "acct",
  CLOUDFLARE_API: CF, CLOUDFLARE_PROVISION_TOKEN: "cf-test", DEPLOY_RULES_STORE: kv(),
  NOTIFY_EMAIL_TOKEN: "mail", NOTIFY_FROM: "keys@test", NOTIFY_TO: "owner@test", NOTIFY_LOCALE: "zh", ...over
});

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}, over: Partial<Env> = {}) {
  const res = await worker.fetch(new Request(`${ORIGIN}/provision${path}`, {
    method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body)
  }), env(over));
  const text = await res.text();
  let data: any = text;
  try { data = JSON.parse(text); } catch { /* the page */ }
  return { status: res.status, data };
}

const asker = async () => ({
  authorization: `Bearer ${await signGrantToken({ v: 1, gid: "cg-asker000000001", env: "cloud-env", exp: Math.floor(Date.now() / 1000) + 600, p: ["openai"] } as any, issuerKey)}`
});

async function approve(code: string, over: Partial<Env> = {}) {
  const options = await call("POST", "/actions/options", { action: "approve", code }, {}, over);
  const credential = await owner.sign(options.data.publicKey.challenge);
  return call("POST", "/actions/act", { action: "approve", code, credential }, {}, over);
}

async function storedRules() {
  const envelope = JSON.parse(store.get("deploy-rules")!);
  const key = await crypto.subtle.importKey("raw", b64urlDecode(signing.x), { name: "Ed25519" }, false, ["verify"]);
  const valid = await crypto.subtle.verify({ name: "Ed25519" }, key, b64urlDecode(envelope.sig), new TextEncoder().encode(`${DEPLOY_SIGNING_CONTEXT}${envelope.doc}`));
  return { valid, doc: JSON.parse(new TextDecoder().decode(b64urlDecode(envelope.doc))) };
}

const deploy = { repo: "https://git.chekusu.com/chekusu/acme", zones: ["acme.app"], d1: true, secrets: ["MEDIA_LINK_SECRET"] };

describe("deploy spec", () => {
  test("normalizes: Hayabuild's name for the repository, stage defaults to <production>-stage", () => {
    expect(parseDeploySpec(undefined, "acme")).toBeNull();
    expect(parseDeploySpec({ repo: "https://git.chekusu.com/chekusu/acme.git", zones: ["Acme.App."] }, "acme-api")).toEqual({
      repo: "https://git.chekusu.com/chekusu/acme", repository: "forgejo:chekusu/acme", gitServer: "https://git.chekusu.com",
      production: "acme-api", stage: "acme-api-stage", zones: ["acme.app"], d1: false, secrets: []
    });
    expect(parseDeploySpec({ repo: "https://github.com/chekusu/acme", stage: null }, "acme")).toMatchObject({ repository: "chekusu/acme", gitServer: "https://github.com", stage: null });
  });

  test("refuses other servers, protected Workers, the gateway token as a generated secret and bad names", () => {
    const bad = (raw: unknown) => expect(() => parseDeploySpec(raw, "acme", { protectedWorkers: ["shipkey-issuer"] })).toThrow(DeploySpecError);
    bad({ repo: "https://evil.example/chekusu/acme" });
    bad({ repo: "http://github.com/chekusu/acme" });
    bad({ repo: "https://github.com/chekusu" });
    bad({ repo: "https://github.com/chekusu/acme", production: "shipkey-issuer" });
    bad({ repo: "https://github.com/chekusu/acme", stage: "shipkey-issuer" });
    bad({ repo: "https://github.com/chekusu/acme", stage: "acme" });
    bad({ repo: "https://github.com/chekusu/acme", secrets: ["GATEWAY_TOKEN"] });
    bad({ repo: "https://github.com/chekusu/acme", secrets: ["lower"] });
    bad({ repo: "https://github.com/chekusu/acme", d1: "yes" });
    bad({ repo: "https://github.com/chekusu/acme", containers: "yes" });
    bad({ repo: "https://github.com/chekusu/acme", production: "a".repeat(62) });
    expect(parseDeploySpec({ repo: "https://github.com/chekusu/acme", production: "a".repeat(61), stage: null }, "acme")!.production).toHaveLength(61);
  });

  test("the plan hash covers it in a slot of its own after the email slot", () => {
    const base = { product: "acme", worker: "acme", secretName: "GATEWAY_TOKEN", providers: [], days: 30, audience: null, apple: null };
    const spec = parseDeploySpec(deploy, "acme")!;
    expect(planParts({ ...base, deploy: spec })).toEqual([...planParts(base), null, null, null, null, deployCanonical(spec)]);
  });
});

describe("deploy from Hayabuild", () => {
  test("containers reach the plan, its hash, the mail and the signed rules; a plan without them is as before", async () => {
    const plain = parseDeploySpec({ ...deploy, containers: false }, "acme")!;
    expect("containers" in plain).toBe(false);
    expect(deployCanonical(plain)).not.toContain("containers");
    expect(deployCanonical(parseDeploySpec({ ...deploy, containers: true }, "acme")!)).toContain('"containers":true');
    const asked = await call("POST", "/requests", { product: "acme", deploy: { ...deploy, containers: true } }, await asker());
    expect(asked.data.request.deploy).toMatchObject({ containers: true });
    expect(calls.find((c) => c.path.endsWith("/email/sending/send"))!.body.text).toContain("容器（整个账户");
    await approve(asked.data.code);
    expect((await storedRules()).doc.rules.map((r: any) => r.containers)).toEqual([true, true]);
  });

  test("creates the Workers, adds the generated secrets, finds the zone and signs the rules into the store", async () => {
    const asked = await call("POST", "/requests", { product: "acme", providers: ["deepseek"], deploy }, await asker());
    expect(asked.status).toBe(200);
    expect(asked.data.request.deploy).toMatchObject({ repository: "forgejo:chekusu/acme", production: "acme", stage: "acme-stage" });
    const mail = calls.find((c) => c.path.endsWith("/email/sending/send"))!.body.text;
    expect(mail).toContain("从 Hayabuild 部署");
    expect(mail).toContain("每次部署都要你的 passkey 批准");
    // Asking creates nothing.
    expect(calls.some((c) => c.method === "PUT")).toBe(false);

    const done = await approve(asked.data.code);
    expect(done.status).toBe(200);
    expect(done.data.request.status).toBe("approved");
    expect(done.data.request.deployRun).toMatchObject({
      state: "done", steps: { acme: "created", "acme-stage": "created", "acme:secrets": "added 1", "acme-stage:secrets": "added 1", zones: "found", rules: "published" }
    });
    // The Worker exists before the gateway token is written into it.
    const order = calls.filter((c) => c.method === "PUT").map((c) => `${c.path.split("/")[5]}${c.body?.name ? `:${c.body.name}` : ""}`);
    expect(order.indexOf("acme")).toBeLessThan(order.indexOf("acme:GATEWAY_TOKEN"));
    expect(secrets.get("acme")!.get("MEDIA_LINK_SECRET")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(secrets.get("acme")!.get("MEDIA_LINK_SECRET")).not.toBe(secrets.get("acme-stage")!.get("MEDIA_LINK_SECRET"));
    // No generated value is in an answer.
    expect(JSON.stringify(done.data)).not.toContain(secrets.get("acme")!.get("MEDIA_LINK_SECRET")!);

    const { valid, doc } = await storedRules();
    expect(valid).toBe(true);
    expect(doc.rules).toEqual([
      { name: "p-acme", request: asked.data.request.id, product: "acme", repository: "forgejo:chekusu/acme", gitServer: "https://git.chekusu.com", ref: "refs/heads/main", check: "deploy", worker: "acme", workerId: scripts.get("acme"), zones: ["zone-acme"], d1: true },
      { name: "p-acme-stage", request: asked.data.request.id, product: "acme", repository: "forgejo:chekusu/acme", gitServer: "https://git.chekusu.com", ref: "refs/heads/stage", check: "deploy-stage", worker: "acme-stage", workerId: scripts.get("acme-stage"), zones: ["zone-acme"], d1: true }
    ]);

    // Again: nothing is created or overwritten.
    calls = [];
    const again = await call("POST", `/requests/${asked.data.request.id}/retry`, {}, await asker());
    expect(again.data.deploy).toBeTruthy();
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
  });

  test("an existing Worker is kept as it is, and only missing secrets are added", async () => {
    const asked = await call("POST", "/requests", { product: "acme", worker: "existing-app", deploy: { ...deploy, stage: null, secrets: ["SESSION_SECRET", "OTHER_SECRET"] } }, await asker());
    const done = await approve(asked.data.code);
    expect(done.data.request.deployRun.steps).toMatchObject({ "existing-app": "present", "existing-app:secrets": "added 1" });
    expect(calls.some((c) => c.method === "PUT" && c.path.endsWith("/scripts/existing-app"))).toBe(false);
    expect(secrets.get("existing-app")!.get("SESSION_SECRET")).toBe("kept");
    expect((await storedRules()).doc.rules.map((r: any) => r.workerId)).toEqual(["a".repeat(32)]);
  });

  test("a zone that is not on Cloudflare yet waits and has no rule; the cron finishes it", async () => {
    zones = {};
    const asked = await call("POST", "/requests", { product: "acme", deploy }, await asker());
    const done = await approve(asked.data.code);
    expect(done.data.request.deployRun.state).toBe("waiting");
    expect(done.data.request.deployRun.steps.zones).toContain("acme.app");
    expect((await storedRules()).doc.rules).toEqual([]);
    zones = { "acme.app": "zone-acme" };
    db.sqlite.run("UPDATE deploy_setups SET next_at = 0");
    await worker.scheduled({}, env());
    expect((await call("GET", `/requests/${asked.data.request.id}`)).data.deploy.state).toBe("done");
    expect((await storedRules()).doc.rules).toHaveLength(2);
  });

  test("a secret write that fails is retried; the Workers' rules are published meanwhile", async () => {
    failSecrets = true;
    const asked = await call("POST", "/requests", { product: "acme", deploy }, await asker());
    const done = await approve(asked.data.code);
    expect(done.data.request.deployRun.state).toBe("waiting");
    expect(done.data.request.deployRun.steps["acme:secrets"]).toContain("error");
    expect((await storedRules()).doc.rules).toHaveLength(2);
  });

  test("refused without the rule store, for a protected Worker, and for a server Hayabuild deploys are not offered for", async () => {
    expect((await call("POST", "/requests", { product: "acme", deploy }, await asker(), { DEPLOY_RULES_STORE: undefined })).data.error).toBe("deploy_not_configured");
    expect((await call("POST", "/requests", { product: "acme", deploy: { ...deploy, stage: "shipkey-issuer" } }, await asker())).data.error).toBe("bad_deploy");
    expect((await call("POST", "/requests", { product: "acme", deploy: { ...deploy, repo: "https://gitlab.com/x/y" } }, await asker())).data.error).toBe("bad_deploy");
    expect((await call("POST", "/requests", { product: "acme", deploy: { ...deploy, repo: "https://gitlab.com/x/y" } }, await asker(), { DEPLOY_GIT_SOURCES: JSON.stringify({ "https://gitlab.com": "gitlab" }) })).status).toBe(200);
  });

  test("a gateway token write that fails keeps the deploy rules of the approved plan", async () => {
    const realPut = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof init?.body === "string" && init.body.includes("GATEWAY_TOKEN")) return bad(500, "write failed");
      return realPut(input, init);
    }) as typeof fetch;
    const asked = await call("POST", "/requests", { product: "acme", providers: ["deepseek"], deploy }, await asker());
    const done = await approve(asked.data.code);
    expect(done.data.request.status).toBe("failed");
    expect((await storedRules()).doc.rules).toHaveLength(2);
    await worker.scheduled({}, env());
    expect((await storedRules()).doc.rules).toHaveLength(2);
  });

  test("creates the D1 databases and R2 buckets for production and stage, keeps those that exist, and shows the ids", async () => {
    const asked = await call("POST", "/requests", { product: "acme", providers: ["deepseek"], deploy: { ...deploy, d1: false, databases: ["acme-assistant"], buckets: ["acme-media"] } }, await asker());
    expect(asked.status).toBe(200);
    // Naming a database means the deploy applies its migrations.
    expect(asked.data.request.deploy).toMatchObject({ d1: true, databases: ["acme-assistant"], buckets: ["acme-media"] });
    const mail = calls.find((c) => c.path.endsWith("/email/sending/send"))!.body.text;
    expect(mail).toContain("acme-assistant、acme-assistant-stage");
    expect(mail).toContain("acme-media、acme-media-stage");
    const done = await approve(asked.data.code);
    expect(done.data.request.deployRun).toMatchObject({
      state: "done",
      steps: { "d1:acme-assistant": "created", "d1:acme-assistant-stage": "present", "r2:acme-media": "created", "r2:acme-media-stage": "created" },
      databases: { "acme-assistant": "d1-2", "acme-assistant-stage": "d1-existing" }
    });
    expect([...buckets].sort()).toEqual(["acme-media", "acme-media-stage"]);
    expect(calls.find((c) => c.method === "POST" && c.path.endsWith("/d1/database"))!.body).toEqual({ name: "acme-assistant", primary_location_hint: "apac" });
    // Nothing more on the cron: everything is there.
    const posts = calls.filter((c) => c.method === "POST").length;
    await call("POST", `/requests/${asked.data.request.id}/retry`, undefined, await asker());
    expect(calls.filter((c) => c.method === "POST" && /\/(d1\/database|r2\/buckets)$/.test(c.path)).length).toBe(3);
    expect(posts).toBeGreaterThan(0);
  });

  test("databases and buckets only enter the plan hash when there are any", () => {
    const plain = parseDeploySpec(deploy, "acme")!;
    expect(deployCanonical(plain)).not.toContain("databases");
    expect(() => parseDeploySpec({ ...deploy, buckets: ["acme-media-stage"] }, "acme")).toThrow(DeploySpecError);
    expect(() => parseDeploySpec({ ...deploy, databases: ["A"] }, "acme")).toThrow(DeploySpecError);
  });

  test("a gateway token for a Worker that does not exist is refused at asking, unless the deploy block creates it", async () => {
    const missing = await call("POST", "/requests", { product: "acme", providers: ["deepseek"] }, await asker());
    expect(missing.status).toBe(409);
    expect(missing.data.error).toBe("worker_missing");
    expect((await call("POST", "/requests", { product: "acme", providers: ["deepseek"], deploy }, await asker())).status).toBe(200);
    expect((await call("POST", "/requests", { product: "existing-app", providers: ["deepseek"] }, await asker())).status).toBe(200);
  });

  test("the Workers exist before the TYO runner is handed the backend plan", async () => {
    const asked = await call("POST", "/requests", {
      product: "acme", note: "launch", deploy, backend: { copy: ["FAL_KEY"], workers: ["acme", "acme-stage"] }
    }, await asker(), { BACKEND_RUNNER_TOKEN_SHA256: "x" });
    expect(asked.status).toBe(200);
    expect(asked.data.request.backend.workers).toEqual(["acme", "acme-stage"]);
    const mail = calls.find((c) => c.path.endsWith("/email/sending/send"))!.body.text;
    expect(mail).toContain("写进 Worker");
    const done = await approve(asked.data.code, { BACKEND_RUNNER_TOKEN_SHA256: "x" });
    expect(done.data.request.status).toBe("approved");
    expect(done.data.request.deployRun.steps).toMatchObject({ acme: "created", "acme-stage": "created" });
    expect(done.data.request.backendRun.state).toBe("approved");
  });

  test("the runner is not handed a backend plan while the Workers it puts keys on are still missing", async () => {
    const runnerToken = "runner-secret";
    const hash = b64urlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(runnerToken))));
    const over = { BACKEND_RUNNER_TOKEN_SHA256: hash };
    failCreate = true;
    const asked = await call("POST", "/requests", { product: "acme", note: "launch", deploy, backend: { copy: ["FAL_KEY"], workers: ["acme", "acme-stage"] } }, await asker(), over);
    const done = await approve(asked.data.code, over);
    expect(done.data.request.deployRun.state).toBe("waiting");
    const pulled = async () => (await call("GET", "/backend/approved", undefined, { authorization: `Bearer ${runnerToken}` }, over)).data.plans.map((p: any) => p.id);
    expect(await pulled()).toEqual([]);
    // The cron creates them; then the runner gets the plan.
    failCreate = false;
    await call("POST", `/requests/${asked.data.request.id}/retry`, undefined, await asker(), over);
    expect(await pulled()).toEqual([asked.data.request.id]);
  });

  test("the latest approval per Worker wins in the store", async () => {
    for (const repo of ["https://git.chekusu.com/chekusu/acme", "https://github.com/chekusu/acme"]) {
      const asked = await call("POST", "/requests", { product: "acme", deploy: { repo, stage: null } }, await asker());
      await approve(asked.data.code);
    }
    expect((await storedRules()).doc.rules.map((r: any) => `${r.name}:${r.repository}`)).toEqual(["p-acme:chekusu/acme"]);
  });
});
