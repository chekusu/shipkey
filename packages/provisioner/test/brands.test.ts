import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import worker, { type Env } from "../src/index";
import { BRAND_SIGNING_CONTEXT, emailCanonical, EmailSpecError, parseEmailSpec } from "../src/brands";
import { planHash, planParts } from "../src/provisioner";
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

// A fake Cloudflare with one zone (acme.app), its sending domains and its DNS records.
let zones: Record<string, string>;
let sendingDomains: { name: string; tag: string; enabled: boolean }[];
let dns: { type: string; name: string; content: string; priority?: number }[];
let calls: { method: string; url: string; body: any; auth: string | null }[];
let store: Map<string, string>;

const ok = (result: unknown, code = 200) => new Response(JSON.stringify({ success: true, errors: [], messages: [], result }), { status: code });
const WANTED = [
  { type: "MX", name: "cf-bounce.acme.app", content: "route1.mx.cloudflare.net", priority: 10 },
  { type: "TXT", name: "cf-bounce.acme.app", content: "v=spf1 include:_spf.mx.cloudflare.net ~all" },
  { type: "TXT", name: "cf2024-1._domainkey.acme.app", content: "v=DKIM1; h=sha256; k=rsa; p=MIIB" },
  { type: "TXT", name: "_dmarc.acme.app", content: "v=DMARC1; p=none;" }
];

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
  zones = { "acme.app": "zone-acme" };
  sendingDomains = [];
  dns = [{ type: "TXT", name: "_dmarc.acme.app", content: "v=DMARC1; p=reject;" }];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method, url, body, auth: new Headers(init?.headers).get("authorization") });
    const u = new URL(url);
    if (u.pathname === "/client/v4/zones" && method === "GET") {
      const id = zones[u.searchParams.get("name") ?? ""];
      return ok(id ? [{ id, name: u.searchParams.get("name") }] : []);
    }
    if (u.pathname === "/client/v4/zones/zone-acme/email/sending/subdomains") {
      if (method === "GET") return ok(sendingDomains);
      const created = { name: body.name, tag: "sub-1", enabled: true };
      sendingDomains.push(created);
      return ok(created);
    }
    if (u.pathname === "/client/v4/zones/zone-acme/email/sending/subdomains/sub-1/dns") return ok(WANTED);
    if (u.pathname === "/client/v4/zones/zone-acme/dns_records") {
      if (method === "GET") return ok(dns);
      dns.push(body);
      return ok({ id: `rec-${dns.length}`, ...body });
    }
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });

const brandStore = () => ({ put: async (k: string, v: string) => void store.set(k, v), get: async (k: string) => store.get(k) ?? null });

const env = (over: Partial<Env> = {}): Env => ({
  DB: db, RP_ID: "keys.test", APPROVERS: [{ id: owner.id, name: "owner", publicKey: owner.publicKey }],
  PROVISION_SIGNING_KEY: signing.pem, REQUESTER_PUBLIC_KEYS: JSON.stringify([issuerX]), GATEWAY_AUDIENCE: "gw.test",
  PROVIDERS: "openai,deepseek", PROTECTED_WORKERS: "shipkey-provisioner", CLOUDFLARE_ACCOUNT_ID: "acct",
  CLOUDFLARE_API: CF, CLOUDFLARE_PROVISION_TOKEN: "cf-test", CLOUDFLARE_EMAIL_TOKEN: "cf-email",
  BRAND_STORE: brandStore(), EMAIL_BLOCKED_DOMAINS: "chekusu.com",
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

const mails = () => calls.filter((c) => c.url.endsWith("/email/sending/send"));
const email = { domain: "acme.app", name: "Acme", accent: "#2563EB", iconUrl: "https://acme.app/email-icon.png", clientIds: ["AcmeClient1234"] };
const sending = { ...email, sending: true };
const look = { accent: "#2563EB", iconUrl: "https://acme.app/i.png" };

async function storedBrands() {
  const envelope = JSON.parse(store.get("brands")!);
  const key = await crypto.subtle.importKey("raw", b64urlDecode(signing.x), { name: "Ed25519" }, false, ["verify"]);
  const valid = await crypto.subtle.verify({ name: "Ed25519" }, key, b64urlDecode(envelope.sig), new TextEncoder().encode(`${BRAND_SIGNING_CONTEXT}${envelope.doc}`));
  return { valid, doc: JSON.parse(new TextDecoder().decode(b64urlDecode(envelope.doc))) };
}

describe("email spec", () => {
  test("normalized, with the product as the brand id", () => {
    expect(parseEmailSpec(undefined, "acme")).toBeNull();
    expect(parseEmailSpec({ domain: "Acme.App.", name: " Acme ", ...look }, "acme")).toEqual({
      id: "acme", domain: "acme.app", sending: false, name: "Acme", accent: "#2563EB", url: null, iconUrl: "https://acme.app/i.png", clientIds: [], domains: ["acme.app"]
    });
    expect(parseEmailSpec({ domain: "acme.app", name: "Acme", ...look, sending: true }, "acme")!.sending).toBe(true);
    // The brand colour and the logo are required: they are the point of the block.
    for (const bad of [{ name: "Acme", ...look }, { domain: "acme", name: "Acme", ...look }, { domain: "acme.app", ...look }, { domain: "acme.app", name: "Acme", ...look, accent: "blue" },
      { domain: "acme.app", name: "Acme", iconUrl: look.iconUrl }, { domain: "acme.app", name: "Acme", accent: look.accent },
      { domain: "acme.app", name: "Acme", ...look, iconUrl: "http://acme.app/i.png" }, { domain: "acme.app", name: "Acme", ...look, clientIds: ["bad id!"] },
      { domain: "acme.app", name: "Acme", ...look, sending: "yes" }, [1], "acme.app"]) {
      expect(() => parseEmailSpec(bad, "acme")).toThrow(EmailSpecError);
    }
    expect(() => parseEmailSpec({ domain: "notify.chekusu.com", name: "X", ...look }, "x", { blockedDomains: ["chekusu.com"] })).toThrow(/not offered/);
  });

  test("the passkey covers the brand; plans without one hash as before", async () => {
    const spec = parseEmailSpec(email, "acme")!;
    const base = { product: "acme", worker: "acme", secretName: "GATEWAY_TOKEN", providers: [], days: 365, audience: "gw.test", apple: null, backend: null, domain: null };
    expect(planParts(base)).toHaveLength(6);
    expect(planParts({ ...base, email: spec })).toEqual([...planParts(base), null, null, null, emailCanonical(spec)]);
    expect(await planHash({ ...base, email: { ...spec, domain: "evil.example" } })).not.toBe(await planHash({ ...base, email: spec }));
    expect(await planHash({ ...base, email: { ...spec, sending: true } })).not.toBe(await planHash({ ...base, email: spec }));
  });
});

describe("brand email", () => {
  test("by default: the brand (name, colour, logo) is signed into the store; Cloudflare and DNS are not touched", async () => {
    const asked = await call("POST", "/requests", { product: "acme", email }, await asker(), { CLOUDFLARE_EMAIL_TOKEN: undefined });
    expect(asked.status).toBe(200);
    expect(mails()[0].body.text).toContain("Acme（从统一地址发）");
    expect(mails()[0].body.text).not.toContain("Cloudflare Email Sending");
    const done = await approve(asked.data.code, { CLOUDFLARE_EMAIL_TOKEN: undefined });
    expect(done.data.request.emailRun).toMatchObject({ state: "done", steps: { brand: "added" } });
    expect(done.data.request.emailRun.steps.sending).toBeUndefined();
    expect(calls.some((c) => c.url.includes("zone"))).toBe(false);
    const { valid, doc } = await storedBrands();
    expect(valid).toBe(true);
    expect(doc.brands).toEqual([{ id: "acme", name: "Acme", domains: ["acme.app"], clientIds: ["AcmeClient1234"], accent: "#2563EB", iconUrl: "https://acme.app/email-icon.png" }]);
  });

  test("with sending: the domain is onboarded for sending, missing DNS records added, the brand signed into the store", async () => {
    const asked = await call("POST", "/requests", { product: "acme", note: "launch", providers: ["deepseek"], email: sending }, await asker());
    expect(asked.status).toBe(200);
    expect(asked.data.request.email).toMatchObject({ id: "acme", domain: "acme.app", name: "Acme" });
    expect(mails()[0].body.text).toContain("Acme <no-reply@acme.app>");
    // Asking changes nothing at Cloudflare.
    expect(calls.some((c) => c.url.includes("/email/sending/subdomains"))).toBe(false);

    const done = await approve(asked.data.code);
    expect(done.status).toBe(200);
    expect(done.data.request.emailRun).toMatchObject({ domain: "acme.app", state: "done", steps: { brand: "added", sending: "added", dns: "added" } });
    const created = calls.filter((c) => c.method === "POST" && c.url.endsWith("/dns_records"));
    // The existing DMARC record is kept: a second one would break both.
    expect(created.map((c) => c.body.name).sort()).toEqual(["cf-bounce.acme.app", "cf-bounce.acme.app", "cf2024-1._domainkey.acme.app"]);
    expect(created.every((c) => c.auth === "Bearer cf-email")).toBe(true);
    expect(calls.find((c) => c.method === "POST" && c.url.endsWith("/email/sending/subdomains"))?.body).toEqual({ name: "acme.app" });
    const { valid, doc } = await storedBrands();
    expect(valid).toBe(true);
    expect(doc.brands).toEqual([{ id: "acme", name: "Acme", mailDomain: "acme.app", domains: ["acme.app"], clientIds: ["AcmeClient1234"], accent: "#2563EB", iconUrl: "https://acme.app/email-icon.png" }]);
    expect(mails().at(-1)!.body.subject).toBe("Acme 的邮件准备好了");
    expect((await call("GET", `/requests/${asked.data.request.id}`)).data.email).toMatchObject({ state: "done" });

    // Run again: nothing is added twice.
    calls = [];
    const again = await call("POST", `/requests/${asked.data.request.id}/retry`, {}, await asker());
    expect(again.data.email.state).toBe("done");
    expect(calls.some((c) => c.method === "POST" && c.url.includes("zone-acme"))).toBe(false);
  });

  test("with sending but without the email token the brand is registered and sending waits; the cron finishes it", async () => {
    const asked = await call("POST", "/requests", { product: "acme", email: sending }, await asker(), { CLOUDFLARE_EMAIL_TOKEN: undefined });
    const done = await approve(asked.data.code, { CLOUDFLARE_EMAIL_TOKEN: undefined });
    expect(done.data.request.emailRun.state).toBe("waiting");
    expect(done.data.request.emailRun.steps.brand).toBe("added");
    expect(done.data.request.emailRun.steps.sending).toContain("CLOUDFLARE_EMAIL_TOKEN");
    expect((await storedBrands()).doc.brands[0].id).toBe("acme");
    db.sqlite.run("UPDATE email_setups SET next_at = 0");
    await worker.scheduled({}, env());
    expect((await call("GET", `/requests/${asked.data.request.id}`)).data.email).toMatchObject({ state: "done", steps: { sending: "added" } });
  });

  test("a domain that is not a zone yet waits (e.g. registered in the same plan)", async () => {
    const asked = await call("POST", "/requests", { product: "acme", email: sending }, await asker());
    zones = {};
    const done = await approve(asked.data.code);
    expect(done.data.request.emailRun.state).toBe("waiting");
    expect(done.data.request.emailRun.steps.sending).toContain("not a zone");
    zones = { "acme.app": "zone-acme" };
    db.sqlite.run("UPDATE email_setups SET next_at = 0");
    await worker.scheduled({}, env());
    expect((await call("GET", `/requests/${asked.data.request.id}`)).data.email.state).toBe("done");
  });

  test("the store holds every approved brand, the latest approval per product", async () => {
    for (const [product, domain, name] of [["acme", "acme.app", "Acme"], ["beta", "acme.app", "Beta"], ["acme", "acme.app", "Acme 2"]]) {
      const asked = await call("POST", "/requests", { product, email: { domain, name, ...look } }, await asker());
      await approve(asked.data.code);
    }
    const { doc } = await storedBrands();
    expect(doc.brands.map((b: any) => `${b.id}:${b.name}`)).toEqual(["beta:Beta", "acme:Acme 2"]);
  });

  test("refused without a brand store; a blocked domain is refused", async () => {
    expect((await call("POST", "/requests", { product: "acme", email }, await asker(), { BRAND_STORE: undefined })).data.error).toBe("email_not_configured");
    expect((await call("POST", "/requests", { product: "acme", email: { domain: "mail.chekusu.com", name: "X", ...look } }, await asker())).data.error).toBe("bad_email");
  });
});
