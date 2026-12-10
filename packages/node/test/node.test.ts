// The node end to end: an approver added with a setup code, a grant asked for from a tailnet device, approved with a
// passkey, used at the gateway with a key read from a secret source, and revoked, which the gateway sees at once.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { passkey, type Passkey } from "../../issuer/test/helpers";
import { ConfigFile, loadKeys } from "../src/config";
import { SecretCache } from "../src/secrets";
import { createInvite, createNode } from "../src/server";
import { MIGRATIONS } from "../src/migrations";
import { openDatabase, type NodeDatabase } from "../src/sqlite";
import { identityOf } from "../src/tailscale";

const HOST = "keys.example.ts.net";
const ORIGIN = `https://${HOST}`;
const realFetch = globalThis.fetch;

let dir: string;
let db: NodeDatabase;
let node: Awaited<ReturnType<typeof createNode>>;
let config: ConfigFile;
let owner: Passkey;
let upstream: { url: string; headers: Headers }[];

const laptop = { "x-forwarded-for": "100.101.102.103", "tailscale-user-login": "yu@example.com", "tailscale-user-name": "Yu" };
const cloud = { "x-forwarded-for": "100.64.0.9" };

async function call(method: string, path: string, opts: { body?: unknown; headers?: Record<string, string> } = {}) {
  const res = await node.fetch(new Request(`${ORIGIN}${path}`, {
    method,
    headers: { "content-type": "application/json", ...(opts.headers ?? {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body)
  }));
  const text = await res.text();
  let data: any = text;
  try { data = JSON.parse(text); } catch { /* text */ }
  return { status: res.status, data, headers: res.headers };
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "shipkey-node-"));
  writeFileSync(join(dir, "config.json"), JSON.stringify({
    host: HOST,
    name: "Test node",
    manifest: { tokenHours: 12, renewDays: 7, gateway: { providers: ["openai"] } },
    providers: { openai: true },
    secrets: { OPENAI_API_KEY: "env:TEST_OPENAI_KEY" },
    pushRelay: null,
    approvers: []
  }));
  config = new ConfigFile(join(dir, "config.json"));
  db = openDatabase(join(dir, "node.db"));
  const secrets = new SecretCache(config.get().secrets!, { env: { TEST_OPENAI_KEY: "sk-real-key" } });
  await secrets.refresh();
  node = await createNode({
    config, keys: await loadKeys(join(dir, "keys.json")), db, secrets, host: HOST,
    whois: async (address) => address === "100.101.102.103" ? { node: "laptop.example.ts.net.", login: "yu@example.com" } : address === "100.64.0.9" ? { node: "cloud-1.example.ts.net.", tags: ["tag:shipkey-agent"] } : null
  });
  await node.scheduled();
  owner = await passkey("ES256", HOST, ORIGIN);
  upstream = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const request = new Request(input, init);
    if (new URL(request.url).host === "api.openai.com") {
      upstream.push({ url: request.url, headers: request.headers });
      return new Response(JSON.stringify({ data: [] }), { headers: { "content-type": "application/json" } });
    }
    return realFetch(input, init);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  db.sqlite.close();
  rmSync(dir, { recursive: true, force: true });
});

async function addOwner() {
  const { code } = await createInvite(db);
  return call("POST", "/node/approvers", { body: { code, approver: { id: owner.id, name: "Yu's iPhone", publicKey: owner.publicKey } }, headers: laptop });
}

async function issuedGrant() {
  expect((await addOwner()).status).toBe(200);
  const asked = await call("POST", "/grants", { body: { env: "cloud-agent", note: "nightly" }, headers: cloud });
  expect(asked.status).toBe(201);
  const options = await call("POST", `/grants/${asked.data.id}/approve/options`, { body: { code: asked.data.code } });
  const approved = await call("POST", `/grants/${asked.data.id}/approve`, { body: { code: asked.data.code, credential: await owner.sign(options.data.publicKey.challenge) } });
  expect(approved.status).toBe(200);
  const got = await call("GET", `/grants/${asked.data.id}`, { headers: { ...cloud, "x-grant-claim": asked.data.claim } });
  expect(got.status).toBe(200);
  return { id: asked.data.id as string, token: got.data.gatewayToken as string, asked };
}

describe("approvers", () => {
  test("a setup code adds one approver, once, and is written to config.json", async () => {
    const { code } = await createInvite(db);
    const body = { code, approver: { id: owner.id, name: "Yu's iPhone", publicKey: owner.publicKey } };
    expect((await call("POST", "/node/approvers", { body, headers: laptop })).data).toEqual({ added: { id: owner.id, name: "Yu's iPhone" } });
    expect((await call("POST", "/node/approvers", { body, headers: laptop })).data.error).toBe("invite_invalid");
    expect(JSON.parse(readFileSync(join(dir, "config.json"), "utf8")).approvers).toEqual([{ id: owner.id, name: "Yu's iPhone", publicKey: owner.publicKey }]);
    expect((await call("POST", "/node/approvers", { body: { ...body, code: "WRONGWRONGWRONG1" }, headers: laptop })).status).toBe(403);
  });

  test("an expired code adds nobody", async () => {
    const { code } = await createInvite(db, Date.now() - 31 * 60_000);
    expect((await call("POST", "/node/approvers", { body: { code, approver: { id: owner.id, publicKey: owner.publicKey } } })).data.error).toBe("invite_invalid");
  });

  test("the setup page posts to the node", async () => {
    const res = await node.fetch(new Request(`${ORIGIN}/node/setup`));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('"setup":"/node/approvers"');
  });
});

describe("grants", () => {
  test("the approval shows who asked, as Tailscale says, not as the agent says", async () => {
    await addOwner();
    const asked = await call("POST", "/grants", { body: { env: "laptop-agent" }, headers: { ...laptop, "cf-connecting-ip": "forged" } });
    const found = await call("POST", "/approvals/find", { body: { code: asked.data.code } });
    expect(found.data.requestedFrom).toBe("yu@example.com on laptop");
    const tagged = await call("POST", "/grants", { body: { env: "cloud-agent" }, headers: cloud });
    expect((await call("POST", "/approvals/find", { body: { code: tagged.data.code } })).data.requestedFrom).toBe("tag:shipkey-agent on cloud-1");
  });

  test("shipkey.json says it is a node, with its gateway", async () => {
    const info = (await call("GET", "/.well-known/shipkey.json")).data;
    expect(info).toMatchObject({ kind: "node", rpId: HOST, gateway: `${ORIGIN}/gateway`, pushRelay: null, gatewayAudience: HOST });
  });
});

describe("gateway", () => {
  test("swaps the grant token for the key from the secret source, and passes no Tailscale header on", async () => {
    const { token } = await issuedGrant();
    const res = await call("GET", "/gateway/openai/v1/models", { headers: { ...cloud, authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    expect(upstream).toHaveLength(1);
    expect(upstream[0].url).toBe("https://api.openai.com/v1/models");
    expect(upstream[0].headers.get("authorization")).toBe("Bearer sk-real-key");
    for (const [name] of upstream[0].headers) expect(name.toLowerCase()).not.toMatch(/^(tailscale-|x-forwarded|cf-)/);
    const usage = db.sqlite.query("SELECT env, provider, status FROM node_usage").all();
    expect(usage).toEqual([{ env: "cloud-agent", provider: "openai", status: "200" }]);
  });

  test("a revocation takes effect on the very next request", async () => {
    const { id, token } = await issuedGrant();
    expect((await call("GET", "/gateway/openai/v1/models", { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
    const options = await call("POST", `/grants/${id}/revoke/options`, { body: {} });
    expect((await call("POST", `/grants/${id}/revoke`, { body: { credential: await owner.sign(options.data.publicKey.challenge) } })).status).toBe(200);
    const after = await call("GET", "/gateway/openai/v1/models", { headers: { authorization: `Bearer ${token}` } });
    expect(after.status).toBe(401);
    expect(after.data.error).toBe("grant_revoked");
  });

  test("a token is refused without a grant, and a provider without a key answers 503", async () => {
    expect((await call("GET", "/gateway/openai/v1/models")).status).toBe(401);
    const { token } = await issuedGrant();
    config.update((raw) => { raw.secrets = {}; });
    const fresh = await createNode({
      config, keys: await loadKeys(join(dir, "keys.json")), db, secrets: new SecretCache({}), host: HOST, whois: async () => null
    });
    expect((await fresh.fetch(new Request(`${ORIGIN}/gateway/openai/v1/models`, { headers: { authorization: `Bearer ${token}` } }))).status).toBe(503);
  });
});

describe("database", () => {
  test("carries every issuer migration", () => {
    const files = readdirSync(new URL("../../issuer/migrations/", import.meta.url)).filter((f) => f.endsWith(".sql")).sort();
    expect(MIGRATIONS.map(([name]) => name).sort()).toEqual(files);
  });
});

describe("identity", () => {
  test("a request that did not come through tailscale serve is local; a non-tailnet address is unknown", async () => {
    const whois = async () => null;
    expect((await identityOf(new Request("http://127.0.0.1/"), whois)).kind).toBe("local");
    expect((await identityOf(new Request("http://127.0.0.1/", { headers: { "x-forwarded-for": "203.0.113.5" } }), whois)).kind).toBe("unknown");
  });
});

describe("secrets", () => {
  test("keeps a value for a limited time when its source stops answering, then drops it", async () => {
    let t = 0;
    const env: Record<string, string | undefined> = { K: "v1" };
    const cache = new SecretCache({ A: "env:K" }, { env, now: () => t, staleMs: 1000 });
    await cache.refresh();
    expect(cache.snapshot()).toEqual({ A: "v1" });
    env.K = undefined;
    t = 500;
    await cache.refresh();
    expect(cache.snapshot()).toEqual({ A: "v1" });
    t = 1600;
    expect(cache.snapshot()).toEqual({});
    expect(cache.status()).toEqual([{ name: "A", source: "env", ok: false }]);
  });

  test("1Password references go to the service account; values never reach the status", async () => {
    const cache = new SecretCache({ A: "op://Shipkey/OpenAI/credential", B: "op://Shipkey/Missing/credential" }, {
      onePassword: async () => ({ resolve: async (refs) => Object.fromEntries(refs.map((ref) => [ref, ref.includes("OpenAI") ? { value: "sk-1" } : { error: "itemNotFound" }])) })
    });
    await cache.refresh();
    expect(cache.snapshot()).toEqual({ A: "sk-1" });
    expect(JSON.stringify(cache.status())).not.toContain("sk-1");
  });
});
