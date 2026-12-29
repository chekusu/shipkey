import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import worker, { type Env } from "../src/index";
import { b64urlEncode, sha256b64, utf8 } from "../src/crypto";
import { manifestHash, normalizeManifest } from "../src/manifest";
import { agentEnv, parseWagIssuers, resetWagKeys } from "../src/wag";
import { ed25519Pkcs8, type Passkey, passkey, sqliteD1 } from "./helpers";

const RP = "keys.test";
const ORIGIN = "https://keys.test";
const AS = "https://keys.test/cloud";
const MA_ISSUER = "https://identity.anthropic.com/issuers/iss_abcdefghijklmnopqrstuv";
const TAG_ISSUER = "https://identity.anthropic.com/agents";
const MANIFEST = { tokenHours: 12, renewDays: 7, gateway: { providers: ["openai"] } };

let signing: { pem: string; x: string };
let approver: Passkey;
let platform: CryptoKeyPair;
let other: CryptoKeyPair;
let db: ReturnType<typeof sqliteD1>;
let fetched: string[];
const realFetch = globalThis.fetch;

beforeAll(async () => {
  signing = await ed25519Pkcs8();
  approver = await passkey("ES256", RP, ORIGIN);
  platform = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  other = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
});

beforeEach(async () => {
  db = sqliteD1();
  resetWagKeys();
  fetched = [];
  const jwk = { ...(await crypto.subtle.exportKey("jwk", platform.publicKey)), kid: "k1", alg: "ES256", use: "sig" };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    fetched.push(url);
    for (const iss of [MA_ISSUER, TAG_ISSUER]) {
      if (url === `${iss}/.well-known/openid-configuration`) return Response.json({ issuer: iss, jwks_uri: `${iss}/jwks.json` });
      if (url === `${iss}/jwks.json`) return Response.json({ keys: [jwk] });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const REGISTRATIONS = [
  { name: "acme", issuer: MA_ISSUER },
  { name: "tag", issuer: TAG_ISSUER, claim: { name: "tenant", value: "org_mine" }, typ: ["JWT", "oauth-wag+jwt"], subjects: ["wimse://identity.anthropic.com/org/org_mine/agent/*"] }
];

const env = (over: Partial<Env> = {}): Env => ({
  DB: db,
  GRANT_MANIFEST: MANIFEST,
  APPROVERS: JSON.stringify([{ id: approver.id, name: "owner", publicKey: approver.publicKey }]),
  RP_ID: RP,
  RP_NAME: "Test keys",
  ISSUER_URL: "https://keys.test/cloud",
  BASE_PATH: "/cloud",
  GRANT_SIGNING_KEY: signing.pem,
  WAG_ISSUERS: JSON.stringify(REGISTRATIONS),
  ...over
});

async function call(method: string, url: string, opts: { body?: unknown; form?: Record<string, string>; headers?: Record<string, string>; env?: Partial<Env> } = {}) {
  const headers: Record<string, string> = { "cf-connecting-ip": "203.0.113.7", ...(opts.headers ?? {}) };
  let body: string | undefined;
  if (opts.form) { headers["content-type"] = "application/x-www-form-urlencoded"; body = new URLSearchParams(opts.form).toString(); }
  else if (opts.body !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(opts.body); }
  const res = await worker.fetch(new Request(url.startsWith("http") ? url : `${ORIGIN}${url}`, { method, headers, body }), env(opts.env));
  const text = await res.text();
  let data: any = text;
  try { data = JSON.parse(text); } catch { /* text */ }
  return { status: res.status, data, headers: res.headers };
}

let jtiCount = 0;
async function grant(over: { header?: Record<string, unknown>; claims?: Record<string, unknown>; key?: CryptoKeyPair } = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "ES256", typ: "oauth-wag+jwt", kid: "k1", ...over.header };
  const claims = {
    iss: MA_ISSUER,
    sub: "wimse://identity.anthropic.com/issuers/iss_abcdefghijklmnopqrstuv/agent/agent_011",
    aud: [AS],
    iat: now, nbf: now - 15, exp: now + 45,
    jti: `jti-${++jtiCount}`,
    tenant: "iss_abcdefghijklmnopqrstuv",
    agent_id: "agent_011",
    nickname: "Ticket triage",
    platform: "managed_agents",
    ...over.claims
  };
  const part = (v: unknown) => b64urlEncode(utf8(JSON.stringify(v)));
  const input = `${part(header)}.${part(claims)}`;
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, (over.key ?? platform).privateKey, utf8(input) as BufferSource);
  return `${input}.${b64urlEncode(new Uint8Array(sig))}`;
}

async function token(assertion: string, resource?: string) {
  return call("POST", "/cloud/oauth/token", { form: { grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion, ...(resource ? { resource } : {}) } });
}

async function approve(id: string, code: string) {
  const options = await call("POST", `/cloud/grants/${id}/approve/options`, { body: { code } });
  expect(options.status).toBe(200);
  const credential = await approver.sign(options.data.publicKey.challenge);
  return call("POST", `/cloud/grants/${id}/approve`, { body: { code, credential } });
}

describe("WAG_ISSUERS", () => {
  test("parses registrations and refuses ambiguous or malformed ones", () => {
    expect(parseWagIssuers(undefined)).toEqual([]);
    expect(parseWagIssuers(JSON.stringify(REGISTRATIONS))[0]).toMatchObject({ name: "acme", typ: ["oauth-wag+jwt"], claim: null, subjects: null, maxAgents: 100 });
    expect(() => parseWagIssuers([{ name: "A", issuer: MA_ISSUER }])).toThrow(/name/);
    expect(() => parseWagIssuers([{ name: "a", issuer: "http://x.test" }])).toThrow(/https/);
    expect(() => parseWagIssuers([{ name: "a", issuer: TAG_ISSUER }, { name: "b", issuer: TAG_ISSUER }])).toThrow(/more than once/);
    expect(() => parseWagIssuers([{ name: "a", issuer: TAG_ISSUER, claim: { name: "tenant", value: "x" } }, { name: "b", issuer: TAG_ISSUER, claim: { name: "tenant", value: "x" } }])).toThrow(/more than once/);
    expect(parseWagIssuers([{ name: "a", issuer: TAG_ISSUER, claim: { name: "tenant", value: "x" } }, { name: "b", issuer: TAG_ISSUER, claim: { name: "tenant", value: "y" } }])).toHaveLength(2);
    expect(() => parseWagIssuers([{ name: "a", issuer: MA_ISSUER, subjects: ["*"] }])).toThrow(/subjects/);
  });
});

describe("metadata", () => {
  test("authorization server and protected resources, only when WAG is configured", async () => {
    const as = await call("GET", "/.well-known/oauth-authorization-server/cloud");
    expect(as.status).toBe(200);
    expect(as.data).toMatchObject({
      issuer: AS,
      token_endpoint: `${AS}/oauth/token`,
      grant_types_supported: ["urn:ietf:params:oauth:grant-type:jwt-bearer"],
      authorization_grant_profiles_supported: ["urn:ietf:params:oauth:grant-profile:wag"]
    });
    expect((await call("GET", "/.well-known/oauth-protected-resource/cloud/mcp")).data).toMatchObject({ resource: `${AS}/mcp`, authorization_servers: [AS] });
    expect((await call("GET", "/.well-known/oauth-protected-resource/cloud")).data).toMatchObject({ resource: AS });
    expect((await call("GET", "/.well-known/oauth-authorization-server")).status).toBe(404);
    expect((await call("GET", "/.well-known/oauth-authorization-server/cloud", { env: { WAG_ISSUERS: undefined } })).status).toBe(404);
    expect((await call("POST", "/cloud/oauth/token", { form: { grant_type: "x" }, env: { WAG_ISSUERS: undefined } })).data.error).toBe("unsupported_grant_type");
  });
});

describe("token endpoint", () => {
  test("a valid grant gets a short access token, once", async () => {
    const assertion = await grant();
    const ok = await token(assertion, `${AS}/mcp`);
    expect(ok.status).toBe(200);
    expect(ok.data).toMatchObject({ token_type: "Bearer", expires_in: 300 });
    expect(ok.data.access_token).toStartWith("skwa1.");
    expect(ok.data.refresh_token).toBeUndefined();
    expect(fetched).toEqual([`${MA_ISSUER}/.well-known/openid-configuration`, `${MA_ISSUER}/jwks.json`]);
    const again = await token(assertion);
    expect(again.status).toBe(400);
    expect(again.data).toMatchObject({ error: "invalid_grant", error_description: expect.stringContaining("already used") });
    // The token endpoint's URL is accepted as the audience too.
    expect((await token(await grant({ claims: { aud: `${AS}/oauth/token` } }))).status).toBe(200);
  });

  test("refuses what WAG and the platforms' notes say to refuse", async () => {
    const refused = async (assertion: string, pattern: RegExp, resource?: string) => {
      const res = await token(assertion, resource);
      expect(res.status).toBe(400);
      expect(res.data.error_description).toMatch(pattern);
      return res;
    };
    await refused(await grant({ header: { typ: "JWT" } }), /typ/);
    await refused(await grant({ claims: { iss: "https://evil.test" } }), /not trusted/);
    await refused(await grant({ claims: { aud: ["https://other.test"] } }), /aud/);
    await refused(await grant({ claims: { aud: [AS, "https://other.test"] } }), /aud/);
    await refused(await grant({ claims: { exp: Math.floor(Date.now() / 1000) - 120, iat: Math.floor(Date.now() / 1000) - 160 } }), /expired/);
    await refused(await grant({ claims: { nbf: Math.floor(Date.now() / 1000) + 600 } }), /not valid yet/);
    await refused(await grant({ claims: { exp: Math.floor(Date.now() / 1000) + 7200 } }), /too long/);
    await refused(await grant({ claims: { jti: undefined } }), /jti/);
    await refused(await grant({ key: other }), /signature/);
    await refused(await grant({ header: { kid: "nope" } }), /kid/);
    await refused(await grant({ header: { alg: "HS256" } }), /ES256/);
    await refused(await grant({ header: { alg: "EdDSA" } }), /alg/);
    const target = await token(await grant(), "https://elsewhere.test/mcp");
    expect(target.data.error).toBe("invalid_target");
    const wrongType = await call("POST", "/cloud/oauth/token", { form: { grant_type: "client_credentials" } });
    expect(wrongType.data.error).toBe("unsupported_grant_type");
  });

  test("a shared issuer is told apart by its claim, and narrowed to the subjects listed", async () => {
    const tagSub = "wimse://identity.anthropic.com/org/org_mine/agent/cagt_1";
    const tag = (claims: Record<string, unknown>) => grant({ header: { typ: "JWT" }, claims: { iss: TAG_ISSUER, sub: tagSub, tenant: "org_mine", ...claims } });
    expect((await token(await tag({}))).status).toBe(200);
    expect((await token(await tag({ tenant: "org_theirs" }))).data.error_description).toMatch(/not trusted/);
    expect((await token(await tag({ sub: "wimse://identity.anthropic.com/org/org_theirs/agent/cagt_9" }))).data.error_description).toMatch(/not allowed/);
  });

  test("caps the agents one platform brings", async () => {
    const one = JSON.stringify([{ name: "acme", issuer: MA_ISSUER, maxAgents: 1 }]);
    const form = async (sub: string) => call("POST", "/cloud/oauth/token", { env: { WAG_ISSUERS: one }, form: { grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: await grant({ claims: { sub } }) } });
    expect((await form("agent-a")).status).toBe(200);
    expect((await form("agent-a")).status).toBe(200);
    expect((await form("agent-b")).data.error_description).toMatch(/maxAgents/);
  });
});

describe("an agent's identity", () => {
  test("asks as its own environment, waits for the passkey, then renews with fresh grants", async () => {
    const access = (await token(await grant())).data.access_token;
    const asked = await call("POST", "/cloud/grants", { body: { env: "whatever", why: "triage tickets" }, headers: { authorization: `Bearer ${access}` } });
    expect(asked.status).toBe(201);
    const envName = await agentEnv("acme", "wimse://identity.anthropic.com/issuers/iss_abcdefghijklmnopqrstuv/agent/agent_011");
    expect(asked.data).toMatchObject({ status: "pending", env: envName, anonymous: false });
    const row = db.sqlite.query("SELECT note, account, env_key, anonymous FROM grants WHERE id = ?").get(asked.data.id) as any;
    expect(row).toMatchObject({ note: "agent: Ticket triage", account: "wag-acme", env_key: "wag", anonymous: 0 });

    const done = await approve(asked.data.id, asked.data.code);
    expect(done.status).toBe(200);
    expect(done.data.envKeyValue).toBeUndefined();
    const claimed = await call("GET", `/cloud/grants/${asked.data.id}`, { headers: { "x-grant-claim": asked.data.claim } });
    expect(claimed.status).toBe(200);
    expect(claimed.data.gatewayToken).toBeTruthy();

    // Another session of the same agent, with a fresh grant: approved by itself inside the window.
    const next = (await token(await grant())).data.access_token;
    const renewed = await call("POST", "/cloud/grants", { body: {}, headers: { "x-cloud-wag-token": next } });
    expect(renewed.data).toMatchObject({ status: "approved", env: envName });

    // Another agent of the same platform is another environment, and waits.
    const stranger = (await token(await grant({ claims: { sub: "wimse://identity.anthropic.com/issuers/iss_abcdefghijklmnopqrstuv/agent/agent_022" } }))).data.access_token;
    const theirs = await call("POST", "/cloud/grants", { body: {}, headers: { authorization: `Bearer ${stranger}` } });
    expect(theirs.data.status).toBe("pending");
    expect(theirs.data.env).not.toBe(envName);
  });

  test("a token for the MCP server is not one for the API, and a bad one asks for a new grant", async () => {
    const mcpOnly = (await token(await grant(), `${AS}/mcp`)).data.access_token;
    const refused = await call("POST", "/cloud/grants", { body: {}, headers: { authorization: `Bearer ${mcpOnly}` } });
    expect(refused.status).toBe(401);
    expect(refused.data.error).toBe("invalid_token");
    expect(refused.headers.get("www-authenticate")).toContain("invalid_token");
    const forged = await call("POST", "/cloud/grants", { body: {}, headers: { authorization: `Bearer ${mcpOnly.slice(0, -4)}AAAA` } });
    expect(forged.status).toBe(401);
  });

  test("the MCP server knows the agent, and with MCP_AUTH=required sends strangers to the metadata", async () => {
    const access = (await token(await grant(), `${AS}/mcp`)).data.access_token;
    const rpc = (headers: Record<string, string>, over: Partial<Env> = {}) => call("POST", "/cloud/mcp", {
      env: over, headers: { accept: "application/json, text/event-stream", ...headers },
      body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "request_grant", arguments: { why: "triage tickets" } } }
    });
    const asked = await rpc({ authorization: `Bearer ${access}` });
    expect(asked.status).toBe(200);
    expect(asked.data.result.structuredContent.env).toBe(await agentEnv("acme", "wimse://identity.anthropic.com/issuers/iss_abcdefghijklmnopqrstuv/agent/agent_011"));

    const stale = await rpc({ authorization: "Bearer skwa1.e30.AAAA" });
    expect(stale.status).toBe(401);
    expect(stale.headers.get("www-authenticate")).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/cloud/mcp"`);

    // The documented header works through the tools too (forwarded to the request they make).
    const viaHeader = await rpc({ "x-cloud-wag-token": access });
    expect(viaHeader.data.result.structuredContent.env).toBe(asked.data.result.structuredContent.env);

    expect((await rpc({})).status).toBe(200);
    // A header that proves nothing is no identity.
    expect((await rpc({ authorization: "Bearer garbage" }, { MCP_AUTH: "required" })).status).toBe(401);
    expect((await rpc({ "x-cloud-env-key": "cek_unknown_unknown_unknown" }, { MCP_AUTH: "required" })).status).toBe(401);
    expect((await rpc({ authorization: `Bearer ${access}` }, { MCP_AUTH: "required" })).status).toBe(200);
    // An approved environment's key as a bearer token (Codex plugins) still proves it.
    const asked2 = await call("POST", "/cloud/grants", { body: { env: "codex-cloud" } });
    const done = await approve(asked2.data.id, asked2.data.code);
    expect((await rpc({ authorization: `Bearer ${done.data.envKeyValue}` }, { MCP_AUTH: "required" })).status).toBe(200);
    const required = await rpc({}, { MCP_AUTH: "required" });
    expect(required.status).toBe(401);
    expect(required.headers.get("www-authenticate")).toContain("resource_metadata=");
  });

  test("an agent's name is the agent's: nobody else asks under one, with or without an enrolment code", async () => {
    const SUB = "wimse://identity.anthropic.com/issuers/iss_abcdefghijklmnopqrstuv/agent/agent_011";
    const envName = await agentEnv("acme", SUB);
    for (const name of [envName, envName.toUpperCase(), ` ${envName} `, "wag-anything"]) {
      const res = await call("POST", "/cloud/grants", { body: { env: name } });
      expect(res.status).toBe(400);
      expect(res.data.error).toBe("env_name_reserved");
    }
    expect((await call("POST", "/cloud/grants", { body: { env: envName }, headers: { "x-cloud-enroll-code": "nope" } })).data.error).toBe("env_name_reserved");
    // The same without workload authorization grants configured: the name stays free for the day they are.
    expect((await call("POST", "/cloud/grants", { body: { env: envName }, env: { WAG_ISSUERS: undefined } })).data.error).toBe("env_name_reserved");
    expect((await call("POST", "/cloud/grants", { body: { env: "wagon" } })).status).toBe(201);
    expect((db.sqlite.query("SELECT COUNT(*) AS n FROM grants WHERE env LIKE 'wag-%'").get() as any).n).toBe(0);
    // The agent itself is marked as one when approved, and renews as before.
    const asked = await call("POST", "/cloud/grants", { body: {}, headers: { authorization: `Bearer ${(await token(await grant())).data.access_token}` } });
    expect((await approve(asked.data.id, asked.data.code)).status).toBe(200);
    expect((db.sqlite.query("SELECT wag FROM env_keys WHERE env = ?").get(envName) as any).wag).toBe(1);
    expect((db.sqlite.query("SELECT wag FROM env_keys WHERE env = 'wagon'").get() as any)).toBeNull();
  });

  test("an environment approved under an agent's name before the names were reserved is never the agent's", async () => {
    const SUB = "wimse://identity.anthropic.com/issuers/iss_abcdefghijklmnopqrstuv/agent/agent_011";
    const envName = await agentEnv("acme", SUB);
    const hash = await manifestHash(normalizeManifest(MANIFEST));
    // Such an environment, as an older version would have left it: approved for a key, inside its window.
    db.sqlite.query("INSERT INTO env_keys (env, key_hash, renew_until, manifest_hash, approved_by, approved_at, profile) VALUES (?, ?, ?, ?, 'passkey:owner', ?, '')")
      .run(envName, await sha256b64("cek_old"), Date.now() + 86_400_000, hash, Date.now());
    expect((db.sqlite.query("SELECT wag FROM env_keys WHERE env = ?").get(envName) as any).wag).toBe(0);
    const ask = async () => call("POST", "/cloud/grants", { body: {}, headers: { authorization: `Bearer ${(await token(await grant())).data.access_token}` } });
    const refused = await ask();
    expect(refused.status).toBe(409);
    expect(refused.data.error).toBe("env_not_agents");
    expect((db.sqlite.query("SELECT COUNT(*) AS n FROM grants").get() as any).n).toBe(0);
    // Its key gets nothing more either.
    const old = await call("POST", "/cloud/grants", { body: { env: envName }, headers: { "x-cloud-env-key": "cek_old" } });
    expect(old.status).toBe(409);
    expect(old.data.error).toBe("env_not_agents");
    // Nor does a live grant token of it, and a request of it still waiting cannot be approved under the name.
    const row = (id: string, status: string, tokenHash: string | null) => db.sqlite.query(
      "INSERT INTO grants (id, env, note, status, anonymous, manifest_hash, claim_hash, code, requested_from, created_at, env_key, profile, token_hash, expires_at, renew_until) VALUES (?, ?, '', ?, 0, ?, ?, 'ABCD-EFGH', '', ?, 'presented', '', ?, ?, ?)"
    ).run(id, envName, status, hash, `claim-${id}`, Date.now(), tokenHash, Date.now() + 3_600_000, Date.now() + 86_400_000);
    row("cg-00000000000000000001", "issued", await sha256b64("cg_old"));
    row("cg-00000000000000000002", "pending", null);
    const byToken = await call("POST", "/cloud/grants", { body: { env: envName }, headers: { "x-cloud-grant-token": "cg_old" } });
    expect(byToken.data.error).toBe("env_not_agents");
    const waiting = { data: { id: "cg-00000000000000000002", code: "ABCD-EFGH" } };
    const options = await call("POST", `/cloud/grants/${waiting.data.id}/approve/options`, { body: { code: waiting.data.code } });
    const stays = await call("POST", `/cloud/grants/${waiting.data.id}/approve`, { body: { code: waiting.data.code, credential: await approver.sign(options.data.publicKey.challenge) } });
    expect(stays.status).toBe(409);
    expect(stays.data.error).toBe("env_not_agents");
    const old2 = waiting;
    // Revoked by its owner, the name is free, and the agent asks as a new environment that is its own.
    const revokeOptions = await call("POST", `/cloud/grants/${old2.data.id}/revoke/options`, { body: {} });
    expect((await call("POST", `/cloud/grants/${old2.data.id}/revoke`, { body: { credential: await approver.sign(revokeOptions.data.publicKey.challenge) } })).status).toBe(200);
    const asked = await ask();
    expect(asked.data).toMatchObject({ status: "pending", env: envName });
    expect((await approve(asked.data.id, asked.data.code)).status).toBe(200);
    expect((db.sqlite.query("SELECT wag FROM env_keys WHERE env = ?").get(envName) as any).wag).toBe(1);
    // The old key is no key of it.
    const gone = await call("POST", "/cloud/grants", { body: { env: envName }, headers: { "x-cloud-env-key": "cek_old" } });
    expect(gone.data.error).toBe("env_name_reserved");
    expect((await ask()).data.status).toBe("approved");
  });

  test("the migration marks an older environment as an agent's only when every approval of it was an agent's", async () => {
    const sql = await Bun.file(new URL("../migrations/0017_agent_environments.sql", import.meta.url)).text();
    const mark = sql.split(";").map((part) => part.replace(/^\s*--.*$/gm, "").trim()).find((part) => part.startsWith("UPDATE env_keys"))!;
    const environment = (name: string, kinds: string[]) => {
      db.sqlite.query("INSERT INTO env_keys (env, key_hash, renew_until, manifest_hash, approved_by, approved_at, profile) VALUES (?, ?, 1, 'h', 'passkey:owner', 1, '')").run(name, `k-${name}`);
      kinds.forEach((kind, i) => db.sqlite.query(
        "INSERT INTO grants (id, env, note, status, anonymous, manifest_hash, claim_hash, code, requested_from, created_at, env_key, approved_at, profile) VALUES (?, ?, '', 'issued', 0, 'h', ?, 'AAAA-AAAA', '', 1, ?, 1, '')"
      ).run(`cg-${name}-${i}`, name, `c-${name}-${i}`, kind === "none" ? null : kind));
    };
    environment("wag-acme-0000000000000001", ["wag", "none", "wag"]);
    environment("wag-acme-0000000000000002", ["issued", "wag"]);
    environment("wag-acme-0000000000000003", ["wag", "presented"]);
    environment("wag-acme-0000000000000004", ["issued"]);
    environment("wag-acme-0000000000000005", []);
    environment("claude-dev", ["issued", "presented"]);
    db.sqlite.query(mark).run();
    const marked = (db.sqlite.query("SELECT env FROM env_keys WHERE wag = 1 ORDER BY env").all() as { env: string }[]).map((row) => row.env);
    expect(marked).toEqual(["wag-acme-0000000000000001"]);
  });

  test("an agent that asks with its live grant token after a manifest change is approved as the agent it is", async () => {
    const envName = await agentEnv("acme", "wimse://identity.anthropic.com/issuers/iss_abcdefghijklmnopqrstuv/agent/agent_011");
    const first = await call("POST", "/cloud/grants", { body: {}, headers: { authorization: `Bearer ${(await token(await grant())).data.access_token}` } });
    await approve(first.data.id, first.data.code);
    const held = await call("GET", `/cloud/grants/${first.data.id}`, { headers: { "x-grant-claim": first.data.claim } });
    const changed = { GRANT_MANIFEST: { ...MANIFEST, gateway: { providers: ["openai", "gemini"] } } };
    const asked = await call("POST", "/cloud/grants", { body: { env: envName }, headers: { "x-cloud-grant-token": held.data.token }, env: changed });
    expect(asked.data).toMatchObject({ status: "pending", env: envName, anonymous: false });
    const options = await call("POST", `/cloud/grants/${asked.data.id}/approve/options`, { body: { code: asked.data.code }, env: changed });
    const done = await call("POST", `/cloud/grants/${asked.data.id}/approve`, { body: { code: asked.data.code, credential: await approver.sign(options.data.publicKey.challenge) }, env: changed });
    expect(done.status).toBe(200);
    expect(done.data.envKeyValue).toBeUndefined();
    expect((db.sqlite.query("SELECT wag FROM env_keys WHERE env = ?").get(envName) as any).wag).toBe(1);
    // A fresh grant of its platform renews it in the new manifest, as before.
    const next = await call("POST", "/cloud/grants", { body: {}, headers: { authorization: `Bearer ${(await token(await grant())).data.access_token}` }, env: changed });
    expect(next.data.status).toBe("approved");
  });

  test("revoking the environment ends what the grants renew", async () => {
    const access = (await token(await grant())).data.access_token;
    const asked = await call("POST", "/cloud/grants", { body: {}, headers: { authorization: `Bearer ${access}` } });
    await approve(asked.data.id, asked.data.code);
    await call("GET", `/cloud/grants/${asked.data.id}`, { headers: { "x-grant-claim": asked.data.claim } });
    const options = await call("POST", `/cloud/grants/${asked.data.id}/revoke/options`, { body: {} });
    const credential = await approver.sign(options.data.publicKey.challenge);
    expect((await call("POST", `/cloud/grants/${asked.data.id}/revoke`, { body: { credential } })).status).toBe(200);
    const next = (await token(await grant())).data.access_token;
    const again = await call("POST", "/cloud/grants", { body: {}, headers: { authorization: `Bearer ${next}` } });
    expect(again.data.status).toBe("pending");
  });
});
