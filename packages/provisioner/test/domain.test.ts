import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import worker, { type Env } from "../src/index";
import { domainCanonical, DomainSpecError, domainSpec, money, outcomeOf, parseDomainAsk, priceDrift } from "../src/domain";
import { planHash } from "../src/provisioner";
import { signGrantToken } from "../../gateway/src/token";
import { b64urlEncode } from "../../issuer/src/crypto";
import { ed25519Pkcs8, passkey, type Passkey, sqliteD1 } from "./helpers";

const ORIGIN = "https://keys.test";
const CF = "https://cf.test/client/v4/accounts/acct";
let db: ReturnType<typeof sqliteD1>;
let signing: { pem: string; x: string };
let issuerKey: CryptoKey;
let issuerX: string;
let owner: Passkey;
const realFetch = globalThis.fetch;

// A fake Cloudflare: domain-check answers from `prices`, registrations follow `register`, statuses follow `status`.
let prices: Record<string, { registrable: boolean; tier?: string; reason?: string; cost?: string; renew?: string; currency?: string }>;
let register: { status: number; body: unknown } | "throw";
let status: { status: number; body: unknown };
let calls: { method: string; url: string; body: any; auth: string | null }[];

beforeAll(async () => {
  signing = await ed25519Pkcs8();
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  issuerKey = pair.privateKey;
  issuerX = b64urlEncode(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  owner = await passkey("ES256", "keys.test", ORIGIN);
});

const ok = (result: unknown, code = 200) => new Response(JSON.stringify({ success: true, errors: [], messages: [], result }), { status: code });

beforeEach(() => {
  db = sqliteD1();
  calls = [];
  prices = { "noisewalk.com": { registrable: true, tier: "standard", cost: "10.44", renew: "10.44", currency: "USD" } };
  register = { status: 201, body: { success: true, result: { domain_name: "noisewalk.com", state: "succeeded", completed: true, context: { registration: { expires_at: "2027-12-04T00:00:00Z" } } } } };
  status = { status: 200, body: { success: true, result: { state: "succeeded", completed: true } } };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method: init?.method ?? "GET", url, body, auth: new Headers(init?.headers).get("authorization") });
    if (url === `${CF}/registrar/domain-check`) {
      return ok({
        domains: body.domains.map((name: string) => {
          const p = prices[name] ?? { registrable: false, reason: "domain_unavailable" };
          return p.registrable
            ? { name, registrable: true, tier: p.tier, pricing: { currency: p.currency, registration_cost: p.cost, renewal_cost: p.renew } }
            : { name, registrable: false, reason: p.reason };
        })
      });
    }
    if (url === `${CF}/registrar/registrations`) {
      if (register === "throw") throw new Error("connection reset");
      return new Response(JSON.stringify(register.body), { status: register.status });
    }
    if (url.startsWith(`${CF}/registrar/registrations/`) && url.endsWith("/registration-status")) return new Response(JSON.stringify(status.body), { status: status.status });
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });

const env = (over: Partial<Env> = {}): Env => ({
  DB: db, RP_ID: "keys.test", APPROVERS: [{ id: owner.id, name: "owner", publicKey: owner.publicKey }],
  PROVISION_SIGNING_KEY: signing.pem, REQUESTER_PUBLIC_KEYS: JSON.stringify([issuerX]), GATEWAY_AUDIENCE: "gw.test",
  PROVIDERS: "openai,deepseek", PROTECTED_WORKERS: "shipkey-provisioner", CLOUDFLARE_ACCOUNT_ID: "acct",
  CLOUDFLARE_API: "https://cf.test/client/v4", CLOUDFLARE_PROVISION_TOKEN: "cf-test", CLOUDFLARE_REGISTRAR_TOKEN: "cf-registrar",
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

async function approve(code: string) {
  const options = await call("POST", "/actions/options", { action: "approve", code });
  const credential = await owner.sign(options.data.publicKey.challenge);
  return call("POST", "/actions/act", { action: "approve", code, credential });
}

const registrations = () => calls.filter((c) => c.method === "POST" && c.url === `${CF}/registrar/registrations`);
const mails = () => calls.filter((c) => c.url.endsWith("/email/sending/send"));

describe("domain spec", () => {
  test("asks are a name, or a name with years and auto-renew", () => {
    expect(parseDomainAsk(undefined)).toBeNull();
    expect(parseDomainAsk(" NoiseWalk.com. ")).toEqual({ name: "noisewalk.com", years: 1, autoRenew: false });
    expect(parseDomainAsk({ name: "noisewalk.app", years: 2, autoRenew: true })).toEqual({ name: "noisewalk.app", years: 2, autoRenew: true });
    for (const bad of ["noisewalk", "-a.com", "a..com", { name: "a.com", years: 0 }, { name: "a.com", years: 11 }, { name: "a.com", autoRenew: "yes" }, { name: "a.com", price: 1 }, [1]]) {
      expect(() => parseDomainAsk(bad)).toThrow(DomainSpecError);
    }
  });

  test("the plan carries the exact price; the limit and premium names are refused", () => {
    const check = { name: "noisewalk.app", registrable: true, tier: "standard", pricing: { currency: "USD", registration_cost: "14.2", renewal_cost: "16.5" } };
    const spec = domainSpec({ name: "noisewalk.app", years: 3, autoRenew: false }, check, 100);
    expect(spec).toMatchObject({ registrationCost: "14.20", renewalCost: "16.50", total: "47.20", currency: "USD", privacy: "redaction" });
    expect(domainCanonical(spec)).toBe('{"name":"noisewalk.app","years":3,"autoRenew":false,"privacy":"redaction","currency":"USD","registrationCost":"14.20","renewalCost":"16.50","total":"47.20"}');
    expect(() => domainSpec({ name: "noisewalk.app", years: 3, autoRenew: false }, check, 40)).toThrow(/over the limit/);
    expect(() => domainSpec({ name: "x.com", years: 1, autoRenew: false }, { name: "x.com", registrable: true, tier: "premium", pricing: check.pricing }, 100)).toThrow(/premium/);
    expect(() => domainSpec({ name: "x.com", years: 1, autoRenew: false }, { name: "x.com", registrable: false, reason: "domain_unavailable" }, 100)).toThrow(/domain_unavailable/);
    expect(() => domainSpec({ name: "x.com", years: 1, autoRenew: false }, undefined, 100)).toThrow(/did not answer/);
    expect(money("10")).toBe(100_000);
    expect(() => money("1e3")).toThrow(DomainSpecError);
  });

  test("a price that went up, or a name that is gone, stops the purchase; a lower price does not", () => {
    const spec = domainSpec({ name: "a.com", years: 1, autoRenew: false }, { name: "a.com", registrable: true, tier: "standard", pricing: { currency: "USD", registration_cost: "10.44", renewal_cost: "10.44" } }, 100);
    const at = (cost: string, currency = "USD") => ({ name: "a.com", registrable: true, tier: "standard", pricing: { currency, registration_cost: cost, renewal_cost: cost } });
    expect(priceDrift(spec, at("10.44"))).toBeNull();
    expect(priceDrift(spec, at("9.00"))).toBeNull();
    expect(priceDrift(spec, at("10.45"))).toMatch(/more than the 10.44 approved/);
    expect(priceDrift(spec, at("10.44", "EUR"))).toMatch(/USD/);
    expect(priceDrift(spec, { name: "a.com", registrable: false, reason: "domain_unavailable" })).toMatch(/no longer available/);
  });

  test("workflow states", () => {
    expect(outcomeOf({ state: "succeeded" }).state).toBe("registered");
    expect(outcomeOf({ state: "in_progress" }).state).toBe("registering");
    expect(outcomeOf({ state: "blocked" }).state).toBe("registering");
    expect(outcomeOf({ state: "failed", error: { code: "x", message: "card declined" } })).toEqual({ state: "failed", message: "x: card declined" });
    expect(outcomeOf({ state: "action_required", context: { action: "accept the agreement" } })).toEqual({ state: "action_required", message: "accept the agreement" });
  });
});

describe("buying a domain", () => {
  test("asked with a price, approved with the passkey, registered once with the registrar token", async () => {
    const asked = await call("POST", "/requests", { product: "noisewalk", note: "launch site", domain: "noisewalk.com" }, await asker());
    expect(asked.status).toBe(200);
    expect(asked.data.request.domain).toMatchObject({ name: "noisewalk.com", years: 1, total: "10.44", currency: "USD", autoRenew: false });
    expect(asked.data.request.providers).toEqual([]);
    // Asking checks the price with the registrar token and registers nothing.
    expect(calls.find((c) => c.url.endsWith("/domain-check"))?.auth).toBe("Bearer cf-registrar");
    expect(registrations()).toHaveLength(0);
    const [mail] = mails();
    expect(mail.body.subject).toBe("买域名申请：noisewalk.com（10.44 USD）");
    expect(mail.body.text).toContain("10.44 USD");
    expect(mail.body.text).toContain("不能退款");

    const found = await call("POST", "/approvals/find", { code: asked.data.code });
    expect(found.data.request.domain.total).toBe("10.44");

    const done = await approve(asked.data.code);
    expect(done.status).toBe(200);
    expect(done.data.request).toMatchObject({ status: "approved", token: null, domainRun: { name: "noisewalk.com", state: "registered", message: "expires 2027-12-04T00:00:00Z" } });
    const [sent] = registrations();
    expect(sent.auth).toBe("Bearer cf-registrar");
    expect(sent.body).toEqual({ domain_name: "noisewalk.com", years: 1, auto_renew: false, privacy_mode: "redaction" });
    expect(mails().at(-1)!.body.subject).toBe("noisewalk.com 注册好了");
    // No Worker secret was written for a domain-only plan.
    expect(calls.some((c) => c.url.includes("/workers/scripts/"))).toBe(false);
    expect((await call("GET", `/requests/${asked.data.request.id}`)).data.domain).toMatchObject({ state: "registered" });
  });

  test("the passkey covers the domain and its price", async () => {
    const asked = await call("POST", "/requests", { product: "noisewalk", domain: { name: "noisewalk.com", years: 2 } }, await asker());
    const plan = { product: "noisewalk", worker: "noisewalk", secretName: "GATEWAY_TOKEN", providers: [], days: 365, audience: "gw.test", apple: null, backend: null, domain: asked.data.request.domain };
    const hash = await planHash(plan);
    const row = db.sqlite.query("SELECT plan_hash FROM requests WHERE id = ?").get(asked.data.request.id) as { plan_hash: string };
    expect(row.plan_hash).toBe(hash);
    expect(await planHash({ ...plan, domain: { ...plan.domain, total: "1.00" } })).not.toBe(hash);
    expect(await planHash({ ...plan, domain: null })).not.toBe(hash);
    // A tampered stored price is refused before anything is bought.
    db.sqlite.run("UPDATE requests SET domain = ? WHERE id = ?", [JSON.stringify({ ...plan.domain, total: "1.00" }), asked.data.request.id]);
    const options = await call("POST", "/actions/options", { action: "approve", code: asked.data.code });
    expect(options.data.error).toBe("plan_changed");
    expect(registrations()).toHaveLength(0);
  });

  test("a price that went up after asking buys nothing", async () => {
    const asked = await call("POST", "/requests", { product: "noisewalk", domain: "noisewalk.com" }, await asker());
    prices["noisewalk.com"].cost = "99.00";
    const done = await approve(asked.data.code);
    expect(done.data.request.domainRun).toMatchObject({ state: "failed" });
    expect(done.data.request.domainRun.message).toContain("more than the 10.44 approved");
    expect(registrations()).toHaveLength(0);
    expect(mails().at(-1)!.body.subject).toBe("noisewalk.com 没有注册成功");
  });

  test("a registration still running is polled, never sent again", async () => {
    register = { status: 202, body: { success: true, result: { state: "in_progress", completed: false } } };
    const asked = await call("POST", "/requests", { product: "noisewalk", domain: "noisewalk.com" }, await asker());
    const done = await approve(asked.data.code);
    expect(done.data.request.domainRun.state).toBe("registering");
    status = { status: 200, body: { success: true, result: { state: "in_progress" } } };
    await worker.scheduled({}, env());
    expect((await call("GET", `/requests/${asked.data.request.id}`)).data.domain.state).toBe("registering");
    status = { status: 200, body: { success: true, result: { state: "succeeded", context: { registration: { expires_at: "2027-12-04" } } } } };
    await worker.scheduled({}, env());
    expect((await call("GET", `/requests/${asked.data.request.id}`)).data.domain).toMatchObject({ state: "registered", message: "expires 2027-12-04" });
    expect(registrations()).toHaveLength(1);
  });

  test("no answer to the registration: polled, not resent", async () => {
    register = "throw";
    const asked = await call("POST", "/requests", { product: "noisewalk", domain: "noisewalk.com" }, await asker());
    const done = await approve(asked.data.code);
    expect(done.data.request.domainRun.state).toBe("registering");
    status = { status: 200, body: { success: true, result: { state: "failed", error: { code: "payment", message: "card declined" } } } };
    await worker.scheduled({}, env());
    expect((await call("GET", `/requests/${asked.data.request.id}`)).data.domain).toMatchObject({ state: "failed", message: "payment: card declined" });
    expect(registrations()).toHaveLength(1);
  });

  test("refused when asked: no registrar token, unavailable names, prices over the limit", async () => {
    const h = await asker();
    expect((await call("POST", "/requests", { product: "noisewalk", domain: "noisewalk.com" }, h, { CLOUDFLARE_REGISTRAR_TOKEN: undefined })).data.error).toBe("domain_not_configured");
    expect((await call("POST", "/requests", { product: "noisewalk", domain: "taken.com" }, h)).data.error).toBe("domain_not_offered");
    prices["pricey.com"] = { registrable: true, tier: "standard", cost: "150.00", renew: "150.00", currency: "USD" };
    expect((await call("POST", "/requests", { product: "noisewalk", domain: "pricey.com" }, h)).data.error).toBe("domain_not_offered");
    expect((await call("POST", "/requests", { product: "noisewalk", domain: "pricey.com" }, h, { DOMAIN_MAX_TOTAL_USD: "200" })).status).toBe(200);
    expect((await call("POST", "/requests", { product: "noisewalk", domain: "noisewalk.com" })).status).toBe(401);
    expect((await call("POST", "/requests", { product: "noisewalk", domain: { name: "noisewalk.com", years: 20 } }, h)).data.error).toBe("bad_domain");
    expect(registrations()).toHaveLength(0);
  });

  test("with a token: one passkey gives the token and buys the domain", async () => {
    const asked = await call("POST", "/requests", { product: "noisewalk", providers: ["openai"], domain: "noisewalk.com" }, await asker());
    const done = await approve(asked.data.code);
    expect(done.data.request).toMatchObject({ status: "approved", domainRun: { state: "registered" } });
    expect(done.data.request.token).toMatch(/^pg-/);
    expect(calls.some((c) => c.url.endsWith("/workers/scripts/noisewalk/secrets"))).toBe(true);
    expect(registrations()).toHaveLength(1);
  });

  test("the approval page shows the domain and its price", async () => {
    const page = await call("GET", "/");
    expect(page.data).toContain("explain_domain");
    expect(page.data).toContain("k_price");
    // The page's script must parse (an apostrophe once broke it).
    const scripts = [...String(page.data).matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    for (const script of scripts) expect(() => new Function(script)).not.toThrow();
  });
});
