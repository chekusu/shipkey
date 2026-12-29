import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { b64urlDecode, b64urlEncode } from "../src/crypto";
import worker, { type Env } from "../src/index";
import { parseWakeTarget, rsaPkcs8 } from "../src/wake";
import { ed25519Pkcs8, type Passkey, passkey, sqliteD1 } from "./helpers";

const ORIGIN = "https://keys.test";
const GH = "https://api.github.com";
let rsa: CryptoKeyPair;
let pem: string;          // PKCS#1, as GitHub hands it out
let signing: { pem: string; x: string };
let owner: Passkey;
let member: Passkey;
let db: ReturnType<typeof sqliteD1>;
let calls: { method: string; url: string; auth: string | null; body: any }[];
let installed: boolean;
let ownerType: string;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  rsa = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  // The PKCS#1 key is what the PKCS#8 envelope of a 2048-bit key holds after its first 26 bytes.
  const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", rsa.privateKey)).slice(26);
  pem = `-----BEGIN RSA PRIVATE KEY-----\n${btoa(String.fromCharCode(...der)).replace(/(.{64})/g, "$1\n")}\n-----END RSA PRIVATE KEY-----\n`;
  signing = await ed25519Pkcs8();
  owner = await passkey("ES256", "keys.test", ORIGIN);
  member = await passkey("ES256", "keys.test", ORIGIN);
});

beforeEach(() => {
  db = sqliteD1();
  calls = [];
  installed = true;
  ownerType = "Organization";
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    calls.push({ method, url, auth: new Headers(init.headers).get("authorization"), body: init.body ? JSON.parse(String(init.body)) : undefined });
    const ok = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
    if (url === `${GH}/users/acme`) return ok({ type: ownerType });
    if (url === `${GH}/app-manifests/code-12345678/conversions`) return ok({ id: 77, slug: "shipkey-wake-abc", pem }, 201);
    if (url === `${GH}/repos/acme/mailbox/installation`) return installed ? ok({ id: 5 }) : ok({ message: "Not Found" }, 404);
    if (url === `${GH}/app/installations/5/access_tokens`) return ok({ token: "ghs_test" }, 201);
    if (url === `${GH}/repos/acme/mailbox/issues/1/comments`) return ok({ id: 9 }, 201);
    return new Response("unexpected", { status: 599 });
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });

const env = (over: Partial<Env> = {}): Env => ({
  DB: db,
  GRANT_MANIFEST: { gateway: { providers: ["openai"] } },
  RP_ID: "keys.test",
  ISSUER_URL: ORIGIN,
  GRANT_SIGNING_KEY: signing.pem,
  SEAL_ROOT_KEY: "a-test-root-of-at-least-32-characters",
  APPROVERS: [
    { id: owner.id, publicKey: owner.publicKey, name: "Ada" },
    { id: member.id, publicKey: member.publicKey, name: "Max", role: "member", person: "max" }
  ],
  WAKE_PR: "acme/mailbox#1",
  ...over
});

async function send(method: string, path: string, body?: unknown, over: Partial<Env> = {}) {
  const work: Promise<unknown>[] = [];
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`, {
    method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) })
  }), env(over), { waitUntil: (p) => { work.push(p); } });
  const results = await Promise.all(work);
  const text = await res.text();
  let data: any = text;
  try { data = JSON.parse(text); } catch { /* a page or nothing */ }
  return { status: res.status, headers: res.headers, data, woke: results };
}

async function start(key = owner) {
  const options = await send("POST", "/wake/setup/options");
  return send("POST", "/wake/setup", { credential: await key.sign(options.data.publicKey.challenge) });
}
async function setUp() {
  const state = new URL((await start()).data.action).searchParams.get("state")!;
  const res = await send("GET", `/wake/created?code=code-12345678&state=${encodeURIComponent(state)}`);
  expect(res.status).toBe(303);
  calls = [];
  return res;
}
async function ask() {
  return (await send("POST", "/grants", { env: "claude-a", note: "n" })).data as { id: string; code: string; claim: string };
}
async function decide(grant: { id: string; code: string }, action: "approve" | "reject", over: Partial<Env> = {}) {
  const options = await send("POST", `/grants/${grant.id}/${action}/options`, { code: grant.code });
  return send("POST", `/grants/${grant.id}/${action}`, { code: grant.code, credential: await owner.sign(options.data.publicKey.challenge) }, over);
}
const comments = () => calls.filter((c) => c.url.endsWith("/comments"));

describe("the pull request to comment on", () => {
  test("is owner/repo#number and nothing else", () => {
    expect(parseWakeTarget("acme/mail.box#12")).toEqual({ owner: "acme", repo: "mail.box", number: 12 });
    for (const bad of [undefined, "", "acme/mailbox", "acme/mailbox#0", "acme/..#1", "acme/a/b#1", "acme/mailbox#1?x", "../x#1"]) expect(parseWakeTarget(bad)).toBeNull();
  });
});

describe("setup", () => {
  test("an owner's passkey gets a manifest that may only write issues; the key is stored sealed", async () => {
    const begun = await start();
    expect(begun.status).toBe(200);
    expect(begun.data.action).toStartWith("https://github.com/organizations/acme/settings/apps/new?state=");
    expect(begun.data.manifest).toMatchObject({ public: false, default_permissions: { issues: "write" }, redirect_url: `${ORIGIN}/wake/created`, hook_attributes: { active: false } });
    const res = await setUp();
    expect(res.headers.get("location")).toBe("https://github.com/apps/shipkey-wake-abc/installations/new");
    const row = db.sqlite.query("SELECT * FROM wake_app").get() as any;
    expect(row).toMatchObject({ app_id: 77, slug: "shipkey-wake-abc", created_by: "passkey:Ada" });
    expect(row.key_sealed).toStartWith("sealed1.");
    expect((await send("POST", "/wake/status")).data).toEqual({ configured: true, app: "shipkey-wake-abc", installed: true });
    installed = false;
    expect((await send("POST", "/wake/status")).data.installed).toBe(false);
  });

  test("a person's repository gets the app under their own settings", async () => {
    ownerType = "User";
    expect((await start()).data.action).toStartWith("https://github.com/settings/apps/new?state=");
  });

  test("a member, a used challenge, and a redirect nobody started here are refused", async () => {
    expect((await start(member)).status).toBe(401);
    const options = await send("POST", "/wake/setup/options");
    const credential = await owner.sign(options.data.publicKey.challenge);
    const state = new URL((await send("POST", "/wake/setup", { credential })).data.action).searchParams.get("state")!;
    expect((await send("POST", "/wake/setup", { credential })).data.error).toBe("challenge_invalid");
    expect((await send("GET", "/wake/created?code=code-12345678&state=made-up")).data.error).toBe("state_invalid");
    expect((await send("GET", `/wake/created?code=../../x&state=${state}`)).data.error).toBe("code_invalid");
    expect((await send("GET", `/wake/created?code=code-12345678&state=${state}`)).status).toBe(303);
    expect((await send("GET", `/wake/created?code=code-12345678&state=${state}`)).data.error).toBe("state_invalid");
  });

  test("the page may post its form to GitHub only, and says so when nothing is configured", async () => {
    const page = await send("GET", "/wake");
    expect(page.headers.get("content-security-policy")).toContain("form-action https://github.com");
    expect((await send("POST", "/wake/status", undefined, { WAKE_PR: undefined })).data).toEqual({ configured: false, app: null, installed: false });
    expect((await send("POST", "/wake/setup/options", undefined, { WAKE_PR: undefined })).data.error).toBe("wake_not_configured");
  });
});

describe("a decided request", () => {
  test("is noted on the pull request, signed in as the app and narrowed to that repository", async () => {
    await setUp();
    for (const action of ["approve", "reject"] as const) {
      const grant = await ask();
      calls = [];
      const res = await decide(grant, action);
      expect(res.status).toBe(200);
      expect(res.woke).toEqual(["sent"]);
      expect(comments()).toHaveLength(1);
      expect(comments()[0].auth).toBe("Bearer ghs_test");
      expect(comments()[0].body.body).toContain(`\`${grant.id}\``);
      // An id, no outcome, no check code and no environment.
      for (const secret of [grant.code, grant.claim, "claude-a", "approved", "rejected"]) expect(comments()[0].body.body).not.toContain(secret);
      expect(calls.find((c) => c.url.endsWith("/access_tokens"))!.body).toEqual({ repositories: ["mailbox"], permissions: { issues: "write" } });
      const [head, payload, sig] = calls.find((c) => c.url.endsWith("/installation"))!.auth!.slice(7).split(".");
      expect(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", rsa.publicKey, b64urlDecode(sig), new TextEncoder().encode(`${head}.${payload}`))).toBe(true);
      expect(JSON.parse(new TextDecoder().decode(b64urlDecode(payload))).iss).toBe("77");
    }
  });

  test("a deploy approval counts too", async () => {
    await setUp();
    const id = `ca-${"0".repeat(24)}`;
    db.sqlite.query("INSERT INTO ci_approvals (id, rule, rule_hash, repository, ref, sha, workflow, status, created_at, expires_at) VALUES (?, 'site', 'h', 'acme/infra', 'refs/heads/main', ?, 'w', 'pending', ?, ?)")
      .run(id, "a".repeat(40), Date.now(), Date.now() + 60_000);
    const options = await send("POST", `/ci/approvals/${id}/reject/options`);
    const res = await send("POST", `/ci/approvals/${id}/reject`, { credential: await owner.sign(options.data.publicKey.challenge) });
    expect([res.status, res.data.status, res.woke]).toEqual([200, "rejected", ["sent"]]);
    expect(comments()[0].body.body).toContain(id);
  });

  test("is decided all the same when nothing is set up or GitHub fails", async () => {
    const first = await decide(await ask(), "approve");
    expect([first.status, first.woke]).toEqual([200, ["off"]]);
    expect(comments()).toHaveLength(0);
    await setUp();
    installed = false;
    const second = await decide(await ask(), "reject");
    expect([second.status, second.data.status, second.woke]).toEqual([200, "rejected", ["failed"]]);
  });

  test("a refused decision wakes nobody", async () => {
    await setUp();
    const grant = await ask();
    const options = await send("POST", `/grants/${grant.id}/approve/options`, { code: grant.code });
    const res = await send("POST", `/grants/${grant.id}/approve`, { code: grant.code, credential: await (await passkey("ES256", "keys.test", ORIGIN)).sign(options.data.publicKey.challenge) });
    expect(res.status).toBe(401);
    expect(res.woke).toEqual([]);
  });
});

test("a PKCS#8 key is read as it is", async () => {
  const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", rsa.privateKey));
  expect(b64urlEncode(rsaPkcs8(pem))).toBe(b64urlEncode(der));
  expect(b64urlEncode(rsaPkcs8(`-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----`))).toBe(b64urlEncode(der));
});
