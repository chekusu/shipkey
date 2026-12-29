import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { verifyGrantToken } from "../../gateway/src/token";
import { b64urlDecode, importSigningKey } from "../src/crypto";
import { grantCode, originOf } from "../src/grants";
import worker, { type Env, valueBinding } from "../src/index";
import { manifestHash, normalizeManifest, sealSpecs } from "../src/manifest";
import { derToRaw, verifyAssertion } from "../src/webauthn";
import { ed25519Pkcs8, type Passkey, passkey, rawToDer, sqliteD1 } from "./helpers";

const RP = "keys.test";
const ORIGIN = "https://keys.test";
const MANIFEST = {
  tokenHours: 12,
  renewDays: 7,
  read: { keys: { workspace: ["SHARED_TOKEN", "BASE_URL"] } },
  gateway: { providers: ["openai", "gemini"] },
  jwt: { audiences: ["registry.test"] }
};

let signing: { pem: string; x: string };
let approver: Passkey;
let stranger: Passkey;
let db: ReturnType<typeof sqliteD1>;
let manifest: unknown;
let now: number;
const realNow = Date.now;

beforeAll(async () => {
  signing = await ed25519Pkcs8();
  approver = await passkey("ES256", RP, ORIGIN);
  stranger = await passkey("ES256", RP, ORIGIN);
});

beforeEach(() => {
  db = sqliteD1();
  manifest = MANIFEST;
  now = realNow();
  Date.now = () => now;
});

afterEach(() => {
  Date.now = realNow;
});

const env = (over: Partial<Env> = {}): Env => ({
  DB: db,
  GRANT_MANIFEST: manifest,
  APPROVERS: JSON.stringify([{ id: approver.id, name: "owner", publicKey: approver.publicKey }]),
  RP_ID: RP,
  ISSUER_URL: "https://keys.test/cloud",
  BASE_PATH: "/cloud",
  APPROVE_URL: "https://keys.test/#approve",
  GATEWAY_AUDIENCE: "gw.test",
  GRANT_SIGNING_KEY: signing.pem,
  [valueBinding("workspace", "SHARED_TOKEN")]: "shared-secret-value",
  [valueBinding("workspace", "BASE_URL")]: "https://api.test/it's",
  [valueBinding("workspace", "NOT_GRANTED")]: "nope",
  ...over
});

async function call(method: string, path: string, opts: { body?: unknown; headers?: Record<string, string>; env?: Partial<Env> } = {}) {
  const res = await worker.fetch(new Request(`https://keys.test/cloud${path}`, {
    method,
    headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.7", ...(opts.headers ?? {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body)
  }), env(opts.env));
  const text = await res.text();
  let data: any = text;
  try { data = JSON.parse(text); } catch { /* text */ }
  return { status: res.status, data, headers: res.headers };
}

async function request(envName = "claude-dev", headers: Record<string, string> = {}) {
  const res = await call("POST", "/grants", { body: { env: envName, note: "session abc" }, headers });
  return res;
}

async function approve(id: string, code: string, key: Passkey = approver) {
  const options = await call("POST", `/grants/${id}/approve/options`, { body: { code } });
  expect(options.status).toBe(200);
  const credential = await key.sign(options.data.publicKey.challenge);
  return call("POST", `/grants/${id}/approve`, { body: { code, credential } });
}

async function revoke(id: string) {
  const options = await call("POST", `/grants/${id}/revoke/options`, { body: {} });
  expect(options.status).toBe(200);
  return call("POST", `/grants/${id}/revoke`, { body: { credential: await approver.sign(options.data.publicKey.challenge) } });
}

async function issued(envName = "claude-dev") {
  const asked = await request(envName);
  expect(asked.status).toBe(201);
  const approved = await approve(asked.data.id, asked.data.code);
  expect(approved.status).toBe(200);
  const got = await call("GET", `/grants/${asked.data.id}`, { headers: { "x-grant-claim": asked.data.claim } });
  expect(got.status).toBe(200);
  expect(got.data.status).toBe("issued");
  return { grant: got.data, envKey: approved.data.envKeyValue as string };
}

describe("manifest", () => {
  test("normalizes and hashes independent of order", async () => {
    const a = normalizeManifest({ read: { keys: { workspace: ["B", "A", "A"] } }, gateway: { providers: ["x", "a"] } });
    const b = normalizeManifest(JSON.stringify({ gateway: { providers: ["a", "x"] }, read: { keys: { workspace: ["A", "B"] } } }));
    expect(a.read.keys.workspace).toEqual(["A", "B"]);
    expect(await manifestHash(a)).toBe(await manifestHash(b));
  });

  test("seal keys: seal.names keeps its hash, seal.keys is normalized, and bad ones are refused", async () => {
    const names = normalizeManifest({ seal: { names: ["b", "a"] } });
    expect(names.seal).toEqual({ names: ["a", "b"] });
    expect(JSON.stringify(names)).not.toContain("keys\":[");
    const keys = normalizeManifest({ seal: { names: ["notes"], keys: [
      { name: "profile", version: 3, previous: [{ version: 1, until: "2027-01-10" }, { version: 2, until: "2027-01-10T00:00:00+09:00" }] },
      { name: "cache", scope: "env" }
    ] } });
    expect(keys.seal).toEqual({ names: ["notes"], keys: [
      { name: "cache", version: 1, scope: "env", previous: [] },
      { name: "profile", version: 3, scope: "shared", previous: [{ version: 2, until: "2027-01-09T15:00:00.000Z" }, { version: 1, until: "2027-01-10T00:00:00.000Z" }] }
    ] });
    expect(sealSpecs(keys).map((spec) => `${spec.name}@${spec.version}`)).toEqual(["cache@1", "notes@1", "profile@3"]);
    // A rotation changes the hash, so every environment is approved again.
    expect(await manifestHash(normalizeManifest({ seal: { keys: [{ name: "a", version: 2 }] } })))
      .not.toBe(await manifestHash(normalizeManifest({ seal: { keys: [{ name: "a" }] } })));
    const bad = (keys: unknown, names?: string[]) => () => normalizeManifest({ seal: { keys, ...(names ? { names } : {}) } });
    expect(bad([{ name: "a" }], ["a"])).toThrow("both names and keys");
    expect(bad([{ name: "a" }, { name: "a", version: 2 }])).toThrow("twice");
    expect(bad([{ name: "A" }])).toThrow("lowercase name");
    expect(bad([{ name: "a", version: 0 }])).toThrow("whole number");
    expect(bad([{ name: "a", version: "2" }])).toThrow("whole number");
    expect(bad([{ name: "a", scope: "team" }])).toThrow("shared or env");
    expect(bad([{ name: "a", version: 2, previous: [{ version: 2, until: "2027-01-10" }] }])).toThrow("lower than the current");
    expect(bad([{ name: "a", version: 2, previous: [{ version: 1 }] }])).toThrow("until must be a date");
    expect(bad([{ name: "a", version: 2, previous: [{ version: 1, until: "soon" }] }])).toThrow("until must be a date");
    expect(bad([{ name: "a", version: 3, previous: [{ version: 1, until: "2027-01-10" }, { version: 1, until: "2027-01-11" }] }])).toThrow("twice");
    expect(bad([{ name: "a", versoin: 2 }])).toThrow("versoin is not supported");
    expect(bad("a")).toThrow("must be a list");
    expect(bad([])).toThrow("at least one name");
  });

  test("refuses what it cannot honour", () => {
    expect(() => normalizeManifest({ tokenHours: 0 })).toThrow("tokenHours");
    expect(() => normalizeManifest({ read: { services: ["x"] } })).toThrow("read.services");
    expect(() => normalizeManifest({ read: { keys: { workspace: ["bad-name"] } } })).toThrow("variable names");
    expect(() => normalizeManifest({ jwt: {} })).toThrow("audience");
    expect(() => normalizeManifest({ tailscale: { tags: ["nope"] } })).toThrow("tag:name");
  });
});

describe("passkey assertions", () => {
  test("ES256 and Ed25519 passkeys verify; anything off does not", async () => {
    for (const kind of ["ES256", "Ed25519"] as const) {
      const key = await passkey(kind, RP, ORIGIN);
      const approvers = [{ id: key.id, publicKey: key.publicKey }];
      const ok = await verifyAssertion({ credential: await key.sign("abc"), challenge: "abc", rpId: RP, origin: ORIGIN, approvers });
      expect(ok.id).toBe(key.id);
      const bad = async (credential: any, challenge = "abc") =>
        expect(verifyAssertion({ credential, challenge, rpId: RP, origin: ORIGIN, approvers })).rejects.toThrow();
      await bad(await key.sign("abc"), "other");
      await bad(await key.sign("abc", { origin: "https://evil.test" }));
      await bad(await key.sign("abc", { rpId: "evil.test" }));
      await bad(await key.sign("abc", { flags: 0x01 }));         // no user verification
      await bad(await key.sign("abc", { type: "webauthn.create" }));
      await bad(await key.sign("abc", { crossOrigin: true }));   // made inside another site's frame
      const forged = await key.sign("abc");
      forged.response.clientDataJSON = (await key.sign("abd")).response.clientDataJSON;
      await bad(forged, "abd");
    }
  });

  test("an unknown passkey is not an approver", async () => {
    await expect(verifyAssertion({
      credential: await stranger.sign("abc"), challenge: "abc", rpId: RP, origin: ORIGIN,
      approvers: [{ id: approver.id, publicKey: approver.publicKey }]
    })).rejects.toThrow("not an approver");
  });

  test("DER signatures round-trip, short integers included", () => {
    const raw = new Uint8Array(64);
    raw[31] = 5;
    raw[32] = 0x80;
    raw[63] = 1;
    expect([...derToRaw(rawToDer(raw))]).toEqual([...raw]);
  });
});

describe("check codes", () => {
  test("eight unambiguous characters", () => {
    for (let i = 0; i < 50; i++) expect(grantCode()).toMatch(/^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
  });
});

describe("grants", () => {
  test("request, approve with code and passkey, collect once", async () => {
    const asked = await request();
    expect(asked.status).toBe(201);
    expect(asked.data).toMatchObject({ env: "claude-dev", status: "pending", anonymous: true, approveUrl: "https://keys.test/#approve" });
    expect(asked.data.claim).toBeString();
    expect(asked.data.code).toMatch(/^.{4}-.{4}$/);

    const pending = await call("GET", `/grants/${asked.data.id}`, { headers: { "x-grant-claim": asked.data.claim } });
    expect(pending.data.status).toBe("pending");

    const found = await call("POST", "/approvals/find", { body: { code: asked.data.code.toLowerCase().replace("-", " ") } });
    expect(found.status).toBe(200);
    expect(found.data.id).toBe(asked.data.id);
    expect(found.data.code).toBeUndefined();

    const approved = await approve(asked.data.id, asked.data.code);
    expect(approved.status).toBe(200);
    expect(approved.data.status).toBe("approved");
    expect(approved.data.approvedBy).toBe("passkey:owner");
    expect(approved.data.envKeyValue).toStartWith("cek_");
    // The link opened again: it says the request was approved, not that the code is unknown.
    const reopened = await call("POST", "/approvals/find", { body: { code: asked.data.code } });
    expect(reopened.status).toBe(410);
    expect(reopened.data.error).toBe("request_already_approved");
    expect((await call("POST", "/approvals/find", { body: { code: "ZZZZ-ZZZZ" } })).data.error).toBe("check_code_unknown");

    const wrongClaim = await call("GET", `/grants/${asked.data.id}`, { headers: { "x-grant-claim": "nope" } });
    expect(wrongClaim.status).toBe(403);

    const got = await call("GET", `/grants/${asked.data.id}`, { headers: { "x-grant-claim": asked.data.claim } });
    expect(got.status).toBe(200);
    expect(got.data).toMatchObject({ status: "issued", env: "claude-dev", gatewayProviders: ["gemini", "openai"] });
    expect(got.data.token).toStartWith("cg_");
    expect(Date.parse(got.data.expiresAt) - now).toBe(12 * 3600_000);
    expect(Date.parse(got.data.renewUntil) - now).toBe(7 * 86400_000);

    // The gateway accepts the token as it is, for its audience only.
    const claims = await verifyGrantToken(got.data.gatewayToken, [signing.x], now, "gw.test");
    expect(claims).toMatchObject({ v: 1, gid: asked.data.id, env: "claude-dev", p: ["gemini", "openai"], aud: "gw.test" });
    expect(await verifyGrantToken(got.data.gatewayToken, [signing.x], now, "other.test")).toBeNull();

    // The JWT verifies against the published JWKS.
    const [head, body, sig] = got.data.npmToken.split(".");
    const header = JSON.parse(new TextDecoder().decode(b64urlDecode(head)));
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(body)));
    expect(payload).toMatchObject({ iss: "https://keys.test/cloud", sub: "cloud:claude-dev", aud: ["registry.test"], grant: asked.data.id });
    const jwks = await call("GET", "/jwks.json");
    const jwk = jwks.data.keys.find((item: any) => item.kid === header.kid);
    expect(jwk).toMatchObject({ kty: "OKP", crv: "Ed25519", x: signing.x, alg: "EdDSA" });
    const key = await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x: jwk.x }, { name: "Ed25519" }, false, ["verify"]);
    expect(await crypto.subtle.verify({ name: "Ed25519" }, key, b64urlDecode(sig), new TextEncoder().encode(`${head}.${body}`))).toBe(true);

    const again = await call("GET", `/grants/${asked.data.id}`, { headers: { "x-grant-claim": asked.data.claim } });
    expect(again.status).toBe(409);
    expect(again.data.error).toBe("already_issued");
  });

  test("reads only the manifest's keys, shell-quoted or as JSON", async () => {
    const { grant } = await issued();
    const auth = { "x-cloud-grant-token": grant.token };
    const text = await call("GET", "/services/workspace/env", { headers: auth });
    expect(text.status).toBe(200);
    expect(text.data).toBe("BASE_URL='https://api.test/it'\\''s'\nSHARED_TOKEN='shared-secret-value'\n");
    const asJson = await call("GET", "/services/workspace/env?format=json", { headers: { authorization: `Bearer ${grant.token}` } });
    expect(asJson.data).toEqual({ SHARED_TOKEN: "shared-secret-value", BASE_URL: "https://api.test/it's" });
    expect((await call("GET", "/services/workspace/keys/SHARED_TOKEN", { headers: auth })).data).toBe("shared-secret-value");
    expect((await call("GET", "/services/workspace/keys/NOT_GRANTED", { headers: auth })).status).toBe(403);
    expect((await call("GET", "/services/other/env", { headers: auth })).status).toBe(403);
    expect((await call("GET", "/services/workspace/env")).status).toBe(401);
    expect((await call("GET", "/services/workspace/env", { headers: { "x-cloud-grant-token": "cg_wrong" } })).status).toBe(401);

    // A key taken out of the manifest stops being readable at once.
    manifest = { ...MANIFEST, read: { keys: { workspace: ["BASE_URL"] } } };
    expect((await call("GET", "/services/workspace/env?format=json", { headers: auth })).data).toEqual({ BASE_URL: "https://api.test/it's" });

    now += 12 * 3600_000;
    expect((await call("GET", "/services/workspace/env", { headers: auth })).status).toBe(401);
  });

  test("a service name that is a property of every object reads nothing", async () => {
    const { grant } = await issued();
    for (const service of ["__proto__", "constructor", "toString"]) {
      const res = await call("GET", `/services/${service}/env`, { headers: { "x-cloud-grant-token": grant.token } });
      expect(res.status).toBe(403);
      expect(res.data.error).toBe("service_not_allowed");
    }
  });

  test("renews with the grant token, inside the window, without an approval", async () => {
    const { grant } = await issued();
    now += 11 * 3600_000;
    const renewed = await request("claude-dev", { "x-cloud-grant-token": grant.token });
    expect(renewed.status).toBe(201);
    expect(renewed.data).toMatchObject({ status: "approved", renewedFrom: grant.id, anonymous: false, approvedBy: "passkey:owner", renewUntil: grant.renewUntil });
    const got = await call("GET", `/grants/${renewed.data.id}`, { headers: { "x-grant-claim": renewed.data.claim } });
    expect(got.data.status).toBe("issued");
    expect(got.data.token).not.toBe(grant.token);
  });

  test("a grant token of another environment does not renew this one", async () => {
    const { grant } = await issued("env-a");
    const asked = await request("env-b", { "x-cloud-grant-token": grant.token });
    expect(asked.data).toMatchObject({ status: "pending", anonymous: true, env: "env-b" });
  });

  test("a new container renews with the environment key; the key names the environment", async () => {
    const { envKey } = await issued();
    const renewed = await request("some-other-name", { "x-cloud-env-key": envKey });
    expect(renewed.data).toMatchObject({ status: "approved", env: "claude-dev", renewedFrom: "env-key", envKey: "presented" });
    expect((await call("GET", `/grants/${renewed.data.id}`, { headers: { "x-grant-claim": renewed.data.claim } })).data.status).toBe("issued");
    const wrongKey = await request("claude-dev", { "x-cloud-env-key": "cek_wrong" });
    expect(wrongKey.data).toMatchObject({ status: "pending", anonymous: true, env: "claude-dev-2", requestedEnv: "claude-dev" });
  });

  test("past the window, or with a changed manifest, the environment key asks again but keeps the key", async () => {
    const { envKey } = await issued();
    manifest = { ...MANIFEST, gateway: { providers: ["openai"] } };
    const asked = await request("claude-dev", { "x-cloud-env-key": envKey });
    expect(asked.data).toMatchObject({ status: "pending", anonymous: false, env: "claude-dev", envKey: "presented" });
    const approved = await approve(asked.data.id, asked.data.code);
    expect(approved.data.envKeyValue).toBeUndefined();
    now += 8 * 86400_000;
    const late = await request("claude-dev", { "x-cloud-env-key": envKey });
    expect(late.data.status).toBe("pending");
  });

  test("a changed manifest ends approvals made for the old one", async () => {
    const asked = await request();
    const approved = await approve(asked.data.id, asked.data.code);
    expect(approved.status).toBe(200);
    manifest = { ...MANIFEST, tokenHours: 1 };
    const got = await call("GET", `/grants/${asked.data.id}`, { headers: { "x-grant-claim": asked.data.claim } });
    expect(got.status).toBe(409);
    expect(got.data.error).toBe("manifest_changed");
    manifest = MANIFEST;
    const asked2 = await request("other");
    const options = await call("POST", `/grants/${asked2.data.id}/approve/options`, { body: { code: asked2.data.code } });
    expect(options.status).toBe(200);
    manifest = { ...MANIFEST, tokenHours: 2 };
    const done = await call("POST", `/grants/${asked2.data.id}/approve`, { body: { code: asked2.data.code, credential: await approver.sign(options.data.publicKey.challenge) } });
    expect(done.status).toBe(409);
  });

  test("approving needs the check code; wrong codes are refused and counted, and the request keeps waiting", async () => {
    const asked = await request();
    for (let i = 0; i < 8; i++) {
      const res = await call("POST", `/grants/${asked.data.id}/approve/options`, { body: i % 2 ? {} : { code: "AAAA-AAAA" } });
      expect(res.status).toBe(403);
      expect(res.data.error).toBe("check_code_mismatch");
    }
    expect((db.sqlite.query("SELECT code_failures, status FROM grants WHERE id = ?").get(asked.data.id) as any)).toEqual({ code_failures: 8, status: "pending" });
    // The session's own code still approves it.
    expect((await approve(asked.data.id, asked.data.code)).status).toBe(200);
    expect((await call("GET", `/grants/${asked.data.id}`, { headers: { "x-grant-claim": asked.data.claim } })).data.status).toBe("issued");
  });

  test("wrong codes sent at the same moment each count", async () => {
    const asked = await request();
    const wrong = await Promise.all(Array.from({ length: 5 }, () => call("POST", `/grants/${asked.data.id}/approve/options`, { body: { code: "AAAA-AAAA" } })));
    expect(wrong.map((res) => res.status)).toEqual([403, 403, 403, 403, 403]);
    expect((db.sqlite.query("SELECT code_failures, status FROM grants WHERE id = ?").get(asked.data.id) as any)).toEqual({ code_failures: 5, status: "pending" });
    expect((await call("POST", `/grants/${asked.data.id}/approve/options`, { body: { code: asked.data.code } })).status).toBe(200);
  });

  test("only the check code shows a request's details: reject and revoke options name nothing", async () => {
    const asked = await request();
    const approveOptions = await call("POST", `/grants/${asked.data.id}/approve/options`, { body: { code: asked.data.code } });
    expect(approveOptions.data.grant).toMatchObject({ id: asked.data.id, env: "claude-dev" });
    for (const action of ["reject", "revoke"]) {
      const options = await call("POST", `/grants/${asked.data.id}/${action}/options`, { body: {} });
      expect(options.status).toBe(200);
      expect(Object.keys(options.data)).toEqual(["publicKey"]);
      expect(JSON.stringify(options.data)).not.toContain("claude-dev");
    }
  });

  test("a challenge is good once, for its own action and grant, and only from an approver", async () => {
    const a = await request("env-a");
    const b = await request("env-b");
    const options = await call("POST", `/grants/${a.data.id}/approve/options`, { body: { code: a.data.code } });
    const challenge = options.data.publicKey.challenge;
    expect(options.data.publicKey).toMatchObject({ rpId: RP, userVerification: "required" });
    expect(options.data.publicKey.allowCredentials[0].id).toBe(approver.id);

    // Not for another grant, and not for another action.
    expect((await call("POST", `/grants/${b.data.id}/approve`, { body: { code: b.data.code, credential: await approver.sign(challenge) } })).status).toBe(400);
    expect((await call("POST", `/grants/${a.data.id}/reject`, { body: { credential: await approver.sign(challenge) } })).status).toBe(400);
    // A stranger's passkey uses the challenge up and fails.
    expect((await call("POST", `/grants/${a.data.id}/approve`, { body: { code: a.data.code, credential: await stranger.sign(challenge) } })).status).toBe(401);
    expect((await call("POST", `/grants/${a.data.id}/approve`, { body: { code: a.data.code, credential: await approver.sign(challenge) } })).status).toBe(400);
    // Expired challenges are refused.
    const late = await call("POST", `/grants/${a.data.id}/approve/options`, { body: { code: a.data.code } });
    now += 6 * 60_000;
    expect((await call("POST", `/grants/${a.data.id}/approve`, { body: { code: a.data.code, credential: await approver.sign(late.data.publicKey.challenge) } })).status).toBe(400);
  });

  test("reject", async () => {
    const asked = await request();
    const options = await call("POST", `/grants/${asked.data.id}/reject/options`, { body: {} });
    const res = await call("POST", `/grants/${asked.data.id}/reject`, { body: { credential: await approver.sign(options.data.publicKey.challenge) } });
    expect(res.data.status).toBe("rejected");
    expect((await call("GET", `/grants/${asked.data.id}`, { headers: { "x-grant-claim": asked.data.claim } })).data.status).toBe("rejected");
  });

  test("revoking ends the environment's grants, renewals and key, and publishes the ids until they expire", async () => {
    const { grant, envKey } = await issued();
    const renewed = await request("claude-dev", { "x-cloud-grant-token": grant.token });
    expect(renewed.data.status).toBe("approved");
    const other = await issued("other-env");

    const res = await revoke(grant.id);
    expect(res.status).toBe(200);
    expect(res.data.revoked).toEqual([grant.id, renewed.data.id].sort());

    const list = await call("GET", "/revoked");
    expect(list.data.revoked).toEqual([grant.id]);
    expect(list.headers.get("cache-control")).toContain("max-age=30");
    expect((await call("GET", "/services/workspace/env", { headers: { "x-cloud-grant-token": grant.token } })).status).toBe(401);
    expect((await call("GET", "/services/workspace/env", { headers: { "x-cloud-grant-token": other.grant.token } })).status).toBe(200);
    expect((await call("GET", `/grants/${renewed.data.id}`, { headers: { "x-grant-claim": renewed.data.claim } })).data.status).toBe("revoked");
    expect((await request("claude-dev", { "x-cloud-grant-token": grant.token })).data.status).toBe("pending");
    expect((await request("claude-dev", { "x-cloud-env-key": envKey })).data).toMatchObject({ status: "pending", anonymous: true });

    now += 12 * 3600_000 + 1;
    expect((await call("GET", "/revoked")).data.revoked).toEqual([]);
  });

  test("with a store, the revoked ids are written there on every revocation and every scheduled run", async () => {
    const puts: Record<string, string> = {};
    let up = true;
    const store = { async put(key: string, value: string) { if (!up) throw new Error("kv down"); puts[key] = value; } };
    const over = { REVOCATIONS: store, REVOCATION_STORE_KEY: "issuer" };
    const revokeWith = async (id: string) => {
      const options = await call("POST", `/grants/${id}/revoke/options`, { body: {}, env: over });
      return call("POST", `/grants/${id}/revoke`, { body: { credential: await approver.sign(options.data.publicKey.challenge) }, env: over });
    };
    const first = await issued();
    const second = await issued("other-env");
    const res = await revokeWith(first.grant.id);
    expect(res.status).toBe(200);
    expect(res.data.storePending).toBeUndefined();
    expect(JSON.parse(puts.issuer)).toEqual({ revoked: [first.grant.id], at: now });

    // The store being down does not undo or refuse the revocation: /revoked has it, and the answer says what is pending.
    up = false;
    const late = await revokeWith(second.grant.id);
    expect(late.status).toBe(200);
    expect(late.data.storePending).toBe(true);
    expect((await call("GET", "/revoked")).data.revoked).toEqual([first.grant.id, second.grant.id].sort());
    expect(JSON.parse(puts.issuer).revoked).toEqual([first.grant.id]);

    // The next scheduled run writes it, and keeps writing: the entry's time is the gateway's sign of life.
    up = true;
    now += 15 * 60_000;
    await worker.scheduled({}, env(over));
    expect(JSON.parse(puts.issuer)).toEqual({ revoked: [first.grant.id, second.grant.id].sort(), at: now });
    now += 12 * 3600_000;
    await worker.scheduled({}, env(over));
    expect(JSON.parse(puts.issuer)).toEqual({ revoked: [], at: now });

    // Unset, the key is "revoked"; without the binding nothing is written and nothing is pending.
    await worker.scheduled({}, env({ REVOCATIONS: store }));
    expect(JSON.parse(puts.revoked).revoked).toEqual([]);
    const third = await issued("third-env");
    expect((await revoke(third.grant.id)).data.storePending).toBeUndefined();
    expect(JSON.parse(puts.issuer).revoked).toEqual([]);
  });

  test("revoking also ends the environment's waiting requests", async () => {
    const { grant, envKey } = await issued();
    now += 8 * 86_400_000;
    // Past the window, whoever holds the environment key asks as a known environment.
    const waiting = await request("claude-dev", { "x-cloud-env-key": envKey });
    expect(waiting.data).toMatchObject({ status: "pending", anonymous: false, env: "claude-dev" });
    const elsewhere = await request("other-env");
    expect((await revoke(grant.id)).status).toBe(200);
    expect((await call("GET", `/grants/${waiting.data.id}`, { headers: { "x-grant-claim": waiting.data.claim } })).data).toMatchObject({ status: "rejected", endedBy: "passkey:owner" });
    expect((await call("POST", `/grants/${waiting.data.id}/approve/options`, { body: { code: waiting.data.code } })).status).toBe(409);
    expect((await call("GET", `/grants/${elsewhere.data.id}`, { headers: { "x-grant-claim": elsewhere.data.claim } })).data.status).toBe("pending");
  });

  test("an anonymous request takes a free name, waits silently and lapses", async () => {
    await issued("claude-dev");
    const asked = await request("claude-dev");
    expect(asked.data).toMatchObject({ env: "claude-dev-2", requestedEnv: "claude-dev", anonymous: true });
    now += 31 * 60_000;
    expect((await call("GET", `/grants/${asked.data.id}`, { headers: { "x-grant-claim": asked.data.claim } })).data.status).toBe("lapsed");
    expect((await call("POST", "/approvals/find", { body: { code: asked.data.code } })).data).toMatchObject({ error: "request_lapsed" });
  });

  test("strangers are limited per origin", async () => {
    for (let i = 0; i < 5; i++) expect((await request(`env-${i}`)).status).toBe(201);
    const res = await request("env-9");
    expect(res.status).toBe(429);
    const elsewhere = await call("POST", "/grants", { body: { env: "env-9" }, headers: { "cf-connecting-ip": "198.51.100.1" } });
    expect(elsewhere.status).toBe(201);
  });

  test("an IPv6 /64 is one origin, however its addresses are written", async () => {
    expect(originOf("203.0.113.7")).toBe("203.0.113.7");
    expect(originOf("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(originOf("2001:db8:12:3400::1")).toBe("2001:db8:12:3400::/64");
    expect(originOf("2001:0DB8:0012:3400:ffff:ffff:ffff:ffff")).toBe("2001:db8:12:3400::/64");
    expect(originOf("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(originOf("::1")).toBe("0:0:0:0::/64");
    expect(originOf("not:an:address")).toBe("not:an:address");
    expect(originOf("fd7a:115c:a1e0::1234:5678")).toBe("fd7a:115c:a1e0::1234:5678");
    expect(originOf("tag:ci,tag:dev on build-1")).toBe("tag:ci,tag:dev on build-1");
    expect(originOf("2001:db8:1:2:3:4:5")).toBe("2001:db8:1:2:3:4:5");
    expect(originOf("")).toBe("");
    const from = (i: number, ip: string) => call("POST", "/grants", { body: { env: `v6-${i}` }, headers: { "cf-connecting-ip": ip } });
    for (let i = 0; i < 5; i++) expect((await from(i, `2001:db8:12:3400::${i + 1}`)).status).toBe(201);
    expect((await from(6, "2001:db8:12:3400:aaaa:bbbb:cccc:dddd")).status).toBe(429);
    expect((await from(7, "2001:db8:12:3401::1")).status).toBe(201);
    // The address itself is what the owner reads.
    expect((db.sqlite.query("SELECT requested_from, origin FROM grants WHERE env = 'v6-0'").get() as any)).toEqual({ requested_from: "2001:db8:12:3400::1", origin: "2001:db8:12:3400::/64" });
  });

  test("the register page creates a passkey for the configured relying party", async () => {
    const res = await worker.fetch(new Request("https://keys.test/cloud/register"), env());
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(await res.text()).toContain('"rpId":"keys.test"');
  });

  test("bad input", async () => {
    expect((await call("POST", "/grants", { body: { env: "Not OK!" } })).status).toBe(400);
    expect((await call("GET", "/grants/nope", { headers: { "x-grant-claim": "x" } })).status).toBe(404);
    expect((await call("POST", "/approvals/find", { body: { code: "abc" } })).status).toBe(400);
    expect((await call("GET", "/elsewhere")).status).toBe(404);
    const outside = await worker.fetch(new Request("https://keys.test/revoked"), env());
    expect(outside.status).toBe(404);
    const broken = await call("POST", "/grants", { body: { env: "x" }, env: { GRANT_MANIFEST: "{" } });
    expect(broken.status).toBe(503);
    expect(broken.data.error).toBe("manifest_invalid");
  });

  test("without a signing key the grant says what it lacks; with no approvers nothing is approved", async () => {
    const asked = await call("POST", "/grants", { body: { env: "x" }, env: { GRANT_SIGNING_KEY: "" } });
    await approve(asked.data.id, asked.data.code);
    const got = await call("GET", `/grants/${asked.data.id}`, { headers: { "x-grant-claim": asked.data.claim }, env: { GRANT_SIGNING_KEY: "" } });
    expect(got.data).toMatchObject({ status: "issued", gatewayToken: null, npmToken: null, gateway: "not_configured", jwt: "not_configured" });
    expect((await call("GET", "/jwks.json", { env: { GRANT_SIGNING_KEY: "" } })).data.keys).toEqual([]);
    const other = await request("y");
    expect((await call("POST", `/grants/${other.data.id}/approve/options`, { body: { code: other.data.code }, env: { APPROVERS: "[]" } })).status).toBe(503);
  });

  test("one JWT per audience, next to the one that names them all until clients have moved", async () => {
    manifest = { ...MANIFEST, jwt: { audiences: ["registry.test", "git.test"] } };
    const { grant } = await issued();
    const payload = (token: string) => JSON.parse(new TextDecoder().decode(b64urlDecode(token.split(".")[1])));
    expect(Object.keys(grant.jwtTokens).sort()).toEqual(["git.test", "registry.test"]);
    expect(payload(grant.jwtTokens["git.test"])).toMatchObject({ aud: "git.test", sub: "cloud:claude-dev", grant: grant.id });
    expect(payload(grant.jwtTokens["registry.test"]).aud).toBe("registry.test");
    expect(payload(grant.npmToken).aud).toEqual(["git.test", "registry.test"]);
    expect(grant.jwtToken).toBe(grant.npmToken);
    // Switched off, only the JWTs for one audience each are issued.
    const asked = await request("other-env");
    await approve(asked.data.id, asked.data.code);
    const got = await call("GET", `/grants/${asked.data.id}`, { headers: { "x-grant-claim": asked.data.claim }, env: { JWT_COMBINED: "false" } });
    expect(got.data).toMatchObject({ status: "issued", jwtToken: null, npmToken: null });
    expect(Object.keys(got.data.jwtTokens)).toHaveLength(2);
  });

  test("JWTs and CI signatures can have keys of their own; the JWKS then lists only what signs JWTs", async () => {
    const jwtKey = await ed25519Pkcs8();
    const ciKey = await ed25519Pkcs8();
    const split = { JWT_SIGNING_KEY: jwtKey.pem, CI_SIGNING_KEY: ciKey.pem };
    const asked = await request();
    await approve(asked.data.id, asked.data.code);
    const got = await call("GET", `/grants/${asked.data.id}`, { headers: { "x-grant-claim": asked.data.claim }, env: split });
    // The gateway token is still signed with the grant signing key; the JWT is not.
    expect(await verifyGrantToken(got.data.gatewayToken, [signing.x], now, "gw.test")).not.toBeNull();
    const [head, body, sig] = got.data.jwtTokens["registry.test"].split(".");
    const verifies = async (x: string) => crypto.subtle.verify({ name: "Ed25519" },
      await crypto.subtle.importKey("raw", b64urlDecode(x), { name: "Ed25519" }, false, ["verify"]), b64urlDecode(sig), new TextEncoder().encode(`${head}.${body}`));
    expect(await verifies(jwtKey.x)).toBe(true);
    expect(await verifies(signing.x)).toBe(false);
    const jwks = await call("GET", "/jwks.json", { env: split });
    expect(jwks.data.keys.map((key: any) => key.x)).toEqual([jwtKey.x]);
    expect((await call("GET", "/keys.json", { env: split })).data).toEqual({ gateway: [signing.x], jwt: [jwtKey.x], sign: [ciKey.x] });
    // One key for everything, as before, when the others are not set.
    expect((await call("GET", "/keys.json")).data).toEqual({ gateway: [signing.x], jwt: [signing.x], sign: [signing.x] });
    // A JWT key that is set but unusable signs nothing: never the grant signing key in its place.
    const asked2 = await request("other-env");
    await approve(asked2.data.id, asked2.data.code);
    const broken = await call("GET", `/grants/${asked2.data.id}`, { headers: { "x-grant-claim": asked2.data.claim }, env: { JWT_SIGNING_KEY: "not a key" } });
    expect(broken.data).toMatchObject({ status: "issued", jwtToken: null, jwtTokens: null, jwt: "not_configured" });
    expect(broken.data.gatewayToken).toMatch(/^sk1\./);
  });

  test("the JWKS also lists retired keys during a rotation", async () => {
    const old = await ed25519Pkcs8();
    const res = await call("GET", "/jwks.json", { env: { GRANT_PREVIOUS_PUBLIC_KEYS: JSON.stringify([old.x]) } });
    expect(res.data.keys.map((k: any) => k.x)).toEqual([signing.x, old.x]);
    expect((await importSigningKey(signing.pem)).x).toBe(signing.x);
  });
});
