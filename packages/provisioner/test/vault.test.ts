// Password manager to gateway and key plans (src/vault.ts), with a stand-in vault and a stand-in Cloudflare.
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import worker, { type Env } from "../src/index";
import { onePasswordReader, secretReference, type OnePasswordSdk } from "../src/onepassword";
import { KEY_VALUE, parseGatewayKeys, registerVaultReader, VAULT_TOKEN, type VaultRef } from "../src/vault";
import { b64urlEncode, sha256b64 } from "../../issuer/src/crypto";
import { deviceId } from "../../issuer/src/devices";
import { sealValue } from "../../issuer/src/sealed";
import { rawToDer, sqliteD1 as issuerD1 } from "../../issuer/test/helpers";
import { ed25519Pkcs8, passkey, type Passkey, sqliteD1 } from "./helpers";

const ORIGIN = "https://keys.test";
const SECRETS = "https://cf.test/client/v4/accounts/acct/workers/scripts";
const TOKEN = "ops_test-service-account";
let db: ReturnType<typeof sqliteD1>;
let issuerDb: ReturnType<typeof issuerD1>;
let signing: { pem: string; x: string };
let owner: Passkey;
const realFetch = globalThis.fetch;

// The stand-in vault: "<vault>/<item>/<field>" -> value, read with TOKEN only.
let held: Record<string, string>;
let writable: boolean;
let reads: number;
let puts: { worker: string; name: string; text: string }[];
let putStatus: (name: string) => number;

beforeAll(async () => {
  signing = await ed25519Pkcs8();
  owner = await passkey("ES256", "keys.test", ORIGIN);
});

beforeEach(() => {
  db = sqliteD1();
  issuerDb = issuerD1();
  held = { "gateway/workspace/vas/OPENAI_API_KEY": "sk-openai-1", "gateway/workspace/vas/DEEPSEEK_API_KEY": "sk-deepseek-1" };
  writable = true;
  reads = 0;
  puts = [];
  putStatus = () => 200;
  registerVaultReader("test", {
    async read(token, vault, refs) {
      reads += 1;
      if (token !== TOKEN) throw new Error("the service account token was refused");
      return refs.map((ref) => {
        const value = held[`${vault}/${ref.item}/${ref.field}`];
        return value === undefined ? { error: "the item has no field of that name" } : { value };
      });
    },
    async store(token, vault, ref: VaultRef, value) {
      if (token !== TOKEN) throw new Error("the service account token was refused");
      if (!writable) throw new Error("permission denied: the service account only reads");
      held[`${vault}/${ref.item}/${ref.field}`] = value;
    }
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const match = url.match(/\/workers\/scripts\/([^/]+)\/secrets$/);
    if (match && url.startsWith(SECRETS) && init?.method === "PUT") {
      const body = JSON.parse(String(init.body));
      const status = putStatus(body.name);
      if (status === 200) puts.push({ worker: match[1], name: body.name, text: body.text });
      return new Response(JSON.stringify({ success: status === 200, errors: status === 200 ? [] : [{ message: "no" }] }), { status });
    }
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  registerVaultReader("test", null);
});

const env = (over: Partial<Env> = {}): Env => ({
  DB: db, ISSUER_DB: issuerDb, RP_ID: "keys.test", APPROVERS: [{ id: owner.id, name: "owner", publicKey: owner.publicKey }],
  PROVISION_SIGNING_KEY: signing.pem, CLOUDFLARE_ACCOUNT_ID: "acct", CLOUDFLARE_API: "https://cf.test/client/v4", CLOUDFLARE_PROVISION_TOKEN: "cf-test",
  GATEWAY_WORKER: "the-gateway", GATEWAY_KEYS: ["openai", "deepseek", { id: "acme", name: "Acme", secret: "ACME_KEY", console: "https://acme.test/keys", permissions: ["chat"], automated: true }],
  ...over
});

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}, over: Partial<Env> = {}) {
  const res = await worker.fetch(new Request(`${ORIGIN}/provision${path}`, {
    method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body)
  }), env(over));
  return { status: res.status, data: (await res.json()) as any };
}

// A paired device, as the issuer keeps it, and its signature over a request.
async function device() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const publicKey = b64urlEncode(new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey)));
  const id = await deviceId(publicKey);
  issuerDb.sqlite.query("INSERT INTO devices (id, name, public_key, paired_by, created_at) VALUES (?, 'Test iPhone', ?, 'owner', 1)").run(id, publicKey);
  return async (path: string, text: string, time = String(Date.now())) => {
    const message = `shipkey-app:v1\nPOST\n/provision${path}\n${time}\n${await sha256b64(text)}`;
    const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(message)));
    return { "x-shipkey-device": id, "x-shipkey-time": time, "x-shipkey-signature": b64urlEncode(rawToDer(raw)) };
  };
}

async function state(over: Partial<Env> = {}) {
  const sign = await device();
  return (await call("POST", "/app/vault", "{}", await sign("/app/vault", "{}"), over)).data;
}

// An approval as the app makes it: options for the body, then the same body with the credential.
async function signed(path: string, body: Record<string, unknown>, over: Partial<Env> = {}, by: Passkey = owner) {
  const options = await call("POST", `${path}/options`, body, {}, over);
  if (options.status !== 200) return options;
  return call("POST", path, { ...body, credential: await by.sign(options.data.publicKey.challenge) }, {}, over);
}

const ITEMS = [
  { item: "workspace", field: "vas/OPENAI_API_KEY", secret: "OPENAI_API_KEY" },
  { item: "workspace", field: "vas/DEEPSEEK_API_KEY", secret: "DEEPSEEK_API_KEY" }
];

async function connect(over: Partial<Env> = {}, items = ITEMS, token: string | null = TOKEN) {
  const configKey = (await state(over)).configKey;
  return signed("/vault/connect", { kind: "test", name: "gateway", items, ...(token ? { token: await sealValue(configKey, VAULT_TOKEN, token) } : {}) }, over);
}

describe("the state", () => {
  test("is read by a paired device, signed", async () => {
    const sign = await device();
    const res = await call("POST", "/app/vault", "{}", await sign("/app/vault", "{}"));
    expect(res.status).toBe(200);
    expect(res.data.configKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(res.data.vault).toBeNull();
    expect(res.data.plans).toEqual([]);
    expect(res.data.providers).toEqual([
      { id: "openai", name: "OpenAI", secret: "OPENAI_API_KEY", console: "https://platform.openai.com/api-keys", permissions: [], automated: false },
      { id: "deepseek", name: "DeepSeek", secret: "DEEPSEEK_API_KEY", console: "https://platform.deepseek.com/api_keys", permissions: [], automated: false },
      { id: "acme", name: "Acme", secret: "ACME_KEY", console: "https://acme.test/keys", permissions: ["chat"], automated: false }
    ]);
  });

  test("is refused without a device's signature over this path and body", async () => {
    const sign = await device();
    expect((await call("POST", "/app/vault", "{}")).data.error).toBe("device_unauthorized");
    expect((await call("POST", "/app/vault", "{}", await sign("/app/inbox", "{}"))).data.error).toBe("device_unauthorized");
    expect((await call("POST", "/app/vault", "{ }", await sign("/app/vault", "{}"))).data.error).toBe("device_unauthorized");
    expect((await call("POST", "/app/vault", "{}", await sign("/app/vault", "{}", String(Date.now() - 3_600_000)))).data.error).toBe("device_clock");
    issuerDb.sqlite.exec("DELETE FROM devices");
    expect((await call("POST", "/app/vault", "{}", await sign("/app/vault", "{}"))).status).toBe(401);
    expect((await call("POST", "/app/vault", "{}", await sign("/app/vault", "{}"), { ISSUER_DB: undefined })).data.error).toBe("devices_not_configured");
  });

  test("the configuration key needs no secret of its own, and can have one", async () => {
    const first = (await state()).configKey;
    expect((await state()).configKey).toBe(first);
    expect((await state({ VAULT_SEAL_KEY: "another root" })).configKey).not.toBe(first);
    const sign = await device();
    expect((await call("POST", "/app/vault", "{}", await sign("/app/vault", "{}"), { PROVISION_SIGNING_KEY: undefined })).data.error).toBe("vault_not_configured");
  });
});

describe("connecting a vault", () => {
  test("an approver's passkey connects it, and the mapped fields are written into the gateway Worker", async () => {
    const res = await connect();
    expect(res.status).toBe(200);
    expect(puts).toEqual([
      { worker: "the-gateway", name: "DEEPSEEK_API_KEY", text: "sk-deepseek-1" },
      { worker: "the-gateway", name: "OPENAI_API_KEY", text: "sk-openai-1" }
    ]);
    expect(res.data.vault).toMatchObject({ kind: "test", name: "gateway", canWrite: null });
    expect(res.data.vault.items.map((i: any) => i.secret)).toEqual(["DEEPSEEK_API_KEY", "OPENAI_API_KEY"]);
    expect(res.data.vault.lastSync).toMatchObject({ changed: ["DEEPSEEK_API_KEY", "OPENAI_API_KEY"], failed: [] });
    // Nothing kept or answered holds the token or a value.
    const kept = JSON.stringify([db.sqlite.query("SELECT * FROM vault").all(), db.sqlite.query("SELECT * FROM vault_values").all(), db.sqlite.query("SELECT * FROM audit").all(), res.data]);
    for (const secret of [TOKEN, "sk-openai-1", "sk-deepseek-1"]) expect(kept).not.toContain(secret);
  });

  test("the signature is for this vault, this mapping and this token, once", async () => {
    const configKey = (await state()).configKey;
    const body = { kind: "test", name: "gateway", items: ITEMS, token: await sealValue(configKey, VAULT_TOKEN, TOKEN) };
    const sign = async () => owner.sign((await call("POST", "/vault/connect/options", body)).data.publicKey.challenge);
    expect((await call("POST", "/vault/connect", { ...body, items: ITEMS.slice(0, 1), credential: await sign() })).data.error).toBe("challenge_invalid");
    expect((await call("POST", "/vault/connect", { ...body, token: await sealValue(configKey, VAULT_TOKEN, TOKEN), credential: await sign() })).data.error).toBe("challenge_invalid");
    expect((await call("POST", "/vault/connect", { ...body, name: "other", credential: await sign() })).data.error).toBe("challenge_invalid");
    const credential = await sign();
    expect((await call("POST", "/vault/connect", { ...body, credential })).status).toBe(200);
    expect((await call("POST", "/vault/connect", { ...body, credential })).data.error).toBe("challenge_invalid");
    const stranger = await passkey("ES256", "keys.test", ORIGIN);
    expect((await signed("/vault/connect", body, {}, stranger)).status).toBe(401);
  });

  test("a token that cannot read the vault, or was sealed for something else, connects nothing", async () => {
    expect((await connect({}, ITEMS, "ops_wrong")).data).toMatchObject({ error: "vault_unreachable" });
    const configKey = (await state()).configKey;
    const body = { kind: "test", name: "gateway", items: ITEMS };
    expect((await signed("/vault/connect", { ...body, token: await sealValue(configKey, KEY_VALUE, TOKEN) })).data.error).toBe("sealed_invalid");
    expect((await signed("/vault/connect", { ...body, token: TOKEN })).data.error).toBe("sealed_invalid");
    expect((await signed("/vault/connect", body)).data.error).toBe("token_required");
    expect((await state()).vault).toBeNull();
    expect(puts).toEqual([]);
  });

  test("a mapping names only keys the gateway holds, each once, from a vault this deployment reads", async () => {
    const token = await sealValue((await state()).configKey, VAULT_TOKEN, TOKEN);
    const ask = (over: Record<string, unknown>) => call("POST", "/vault/connect/options", { kind: "test", name: "gateway", items: ITEMS, token, ...over });
    expect((await ask({ items: [{ item: "workspace", field: "x", secret: "CLOUDFLARE_API_TOKEN" }] })).data.error).toBe("secret_unknown");
    expect((await ask({ items: [ITEMS[0], ITEMS[0]] })).data.error).toBe("bad_request");
    expect((await ask({ items: [{ ...ITEMS[0], item: "a/b" }] })).data.error).toBe("bad_request");
    expect((await ask({ items: [{ ...ITEMS[0], field: "a/b/c" }] })).data.error).toBe("bad_request");
    expect((await ask({ name: "" })).data.error).toBe("bad_request");
    expect((await ask({ kind: "bitwarden" })).data).toMatchObject({ error: "vault_kind_unsupported", message: "This deployment reads: test" });
    expect((await ask({}, )).status).toBe(200);
    expect((await call("POST", "/vault/connect/options", { kind: "test", name: "gateway", items: ITEMS, token }, {}, { GATEWAY_WORKER: undefined })).data.error).toBe("gateway_not_configured");
  });

  test("the mapping changes under the token already there", async () => {
    await connect();
    puts = [];
    held["gateway/other/credential"] = "sk-openai-2";
    const res = await connect({}, [{ item: "other", field: "credential", secret: "OPENAI_API_KEY" }], null);
    expect(res.status).toBe(200);
    expect(puts).toEqual([{ worker: "the-gateway", name: "OPENAI_API_KEY", text: "sk-openai-2" }]);
    expect(res.data.vault.items).toEqual([{ item: "other", field: "credential", secret: "OPENAI_API_KEY" }]);
  });

  test("disconnecting forgets the token and stops the sync", async () => {
    expect((await call("POST", "/vault/disconnect/options", {})).data.error).toBe("vault_not_connected");
    await connect();
    const res = await signed("/vault/disconnect", {});
    expect(res.data.vault).toBeNull();
    expect(db.sqlite.query("SELECT COUNT(*) AS n FROM vault").get()).toEqual({ n: 0 });
    reads = 0;
    await worker.scheduled({}, env());
    expect(reads).toBe(0);
  });
});

describe("the sync", () => {
  test("writes with the gateway's own token when there is one", async () => {
    const auth: (string | null)[] = [];
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/secrets")) auth.push(new Headers(init?.headers).get("authorization"));
      return inner(input, init);
    }) as typeof fetch;
    await connect({ CLOUDFLARE_GATEWAY_TOKEN: "cf-gateway-only" });
    expect(new Set(auth)).toEqual(new Set(["Bearer cf-gateway-only"]));
  });

  test("writes a secret again only when its value changed", async () => {
    await connect();
    puts = [];
    await worker.scheduled({}, env());
    expect(puts).toEqual([]);
    expect((await state()).vault.lastSync).toMatchObject({ changed: [], failed: [] });
    held["gateway/workspace/vas/OPENAI_API_KEY"] = "sk-openai-rotated";
    await worker.scheduled({}, env());
    expect(puts).toEqual([{ worker: "the-gateway", name: "OPENAI_API_KEY", text: "sk-openai-rotated" }]);
    expect((await state()).vault.lastSync.changed).toEqual(["OPENAI_API_KEY"]);
  });

  test("a field that cannot be read, or a write Cloudflare refuses, is named and tried again", async () => {
    delete held["gateway/workspace/vas/DEEPSEEK_API_KEY"];
    putStatus = (name) => (name === "OPENAI_API_KEY" ? 403 : 200);
    const res = await connect();
    expect(res.status).toBe(200);
    expect(res.data.vault.lastSync.changed).toEqual([]);
    expect(res.data.vault.lastSync.failed.map((f: any) => f.secret)).toEqual(["DEEPSEEK_API_KEY", "OPENAI_API_KEY"]);
    expect(res.data.vault.lastSync.failed[0].reason).toBe("the item has no field of that name");
    expect(JSON.stringify(res.data)).not.toContain("sk-openai-1");
    putStatus = () => 200;
    held["gateway/workspace/vas/DEEPSEEK_API_KEY"] = "sk-deepseek-1";
    await worker.scheduled({}, env());
    expect(puts.map((p) => p.name)).toEqual(["DEEPSEEK_API_KEY", "OPENAI_API_KEY"]);
  });

  test("a token the vault stops taking fails every secret and writes nothing", async () => {
    await connect();
    puts = [];
    registerVaultReader("test", { read: async () => { throw new Error("the service account token was refused"); } });
    await worker.scheduled({}, env());
    expect(puts).toEqual([]);
    expect((await state()).vault.lastSync.failed).toEqual([
      { secret: "DEEPSEEK_API_KEY", reason: "the service account token was refused" },
      { secret: "OPENAI_API_KEY", reason: "the service account token was refused" }
    ]);
  });

  test("a key the gateway no longer holds is not written", async () => {
    await connect();
    held["gateway/workspace/vas/DEEPSEEK_API_KEY"] = "sk-deepseek-2";
    puts = [];
    await worker.scheduled({}, env({ GATEWAY_KEYS: ["openai"] }));
    expect(puts).toEqual([]);
    expect((await state({ GATEWAY_KEYS: ["openai"] })).vault.lastSync.failed.map((f: any) => f.secret)).toEqual(["DEEPSEEK_API_KEY"]);
  });
});

describe("key plans", () => {
  const AGENT = { KEY_AGENT_TOKEN_SHA256: "" };
  beforeAll(async () => { AGENT.KEY_AGENT_TOKEN_SHA256 = await sha256b64("agent-token"); });
  const plan = async (body: Record<string, unknown>, over: Partial<Env> = {}) => {
    const configKey = (await state(over)).configKey;
    const value = typeof body.value === "string" ? await sealValue(configKey, KEY_VALUE, body.value) : undefined;
    return signed("/keys/plans", { ...body, ...(value ? { value } : {}) }, over);
  };
  const manual = { provider: "acme", keyName: "gateway", item: "Acme key", rotateDays: 90, mode: "manual", value: "acme-key-1" };

  test("a key the owner pasted is stored in the vault, mapped, and reaches the gateway through the sync", async () => {
    await connect();
    puts = [];
    const res = await plan(manual);
    expect(res.status).toBe(200);
    expect(held["gateway/Acme key/credential"]).toBe("acme-key-1");
    expect(puts).toEqual([{ worker: "the-gateway", name: "ACME_KEY", text: "acme-key-1" }]);
    expect(res.data.vault.canWrite).toBe(true);
    expect(res.data.vault.items).toContainEqual({ item: "Acme key", field: "credential", secret: "ACME_KEY" });
    expect(res.data.plans).toHaveLength(1);
    expect(res.data.plans[0]).toMatchObject({ provider: "acme", keyName: "gateway", secret: "ACME_KEY", item: "Acme key", rotateDays: 90, mode: "manual", status: "active", detail: null });
    expect(Date.parse(res.data.plans[0].nextRotationAt) - Date.parse(res.data.plans[0].lastRotatedAt)).toBe(90 * 86_400_000);
    expect(JSON.stringify([db.sqlite.query("SELECT * FROM key_plans").all(), res.data])).not.toContain("acme-key-1");
  });

  test("a plan for a key that is already mapped to that item replaces the value in its field", async () => {
    await connect();
    puts = [];
    const res = await plan({ provider: "openai", keyName: "gateway", item: "workspace", mode: "manual", value: "sk-openai-new" });
    expect(res.status).toBe(200);
    expect(held["gateway/workspace/vas/OPENAI_API_KEY"]).toBe("sk-openai-new");
    expect(held["gateway/workspace/credential"]).toBeUndefined();
    expect(res.data.vault.items).toContainEqual(ITEMS[0]);
    expect(puts).toEqual([{ worker: "the-gateway", name: "OPENAI_API_KEY", text: "sk-openai-new" }]);
  });

  test("two keys are never kept in one field, and a key is kept only where the sync can read it", async () => {
    await connect();
    await plan(manual);
    puts = [];
    const second = await plan({ provider: "deepseek", keyName: "gateway", item: "Acme key", mode: "manual", value: "sk-deepseek-new" });
    expect(second.data.error).toBe("item_taken");
    expect(held["gateway/Acme key/credential"]).toBe("acme-key-1");
    expect(puts).toEqual([]);
    expect((await call("POST", "/vault/connect/options", { kind: "test", name: "gateway", items: [ITEMS[0], { ...ITEMS[0], secret: "DEEPSEEK_API_KEY" }] })).data.error).toBe("bad_request");

    registerVaultReader("test", { read: async () => [], store: async () => {}, check: (_vault, ref) => (/^[a-z ]+$/i.test(ref.item) ? null : "names here hold letters only") });
    expect((await call("POST", "/keys/plans/options", { ...manual, item: "Acme (prod)", value: await sealValue((await state()).configKey, KEY_VALUE, "x") })).data).toMatchObject({ error: "name_unreadable" });
    expect((await call("POST", "/vault/connect/options", { kind: "test", name: "gateway", items: [{ item: "a1", field: "credential", secret: "OPENAI_API_KEY" }] })).data).toMatchObject({ error: "name_unreadable", message: "OPENAI_API_KEY: names here hold letters only" });
  });

  test("the signature is for every field of the plan and for this key", async () => {
    await connect();
    const configKey = (await state()).configKey;
    const body = { ...manual, value: await sealValue(configKey, KEY_VALUE, "acme-key-1") };
    const sign = async () => owner.sign((await call("POST", "/keys/plans/options", body)).data.publicKey.challenge);
    for (const change of [{ item: "Elsewhere" }, { rotateDays: 30 }, { keyName: "other" }, { value: await sealValue(configKey, KEY_VALUE, "acme-key-2") }]) {
      expect((await call("POST", "/keys/plans", { ...body, ...change, credential: await sign() })).data.error).toBe("challenge_invalid");
    }
    expect((await call("POST", "/keys/plans", { ...body, provider: "openai", credential: await sign() })).data.error).toBe("challenge_invalid");
    expect(held["gateway/Acme key/credential"]).toBeUndefined();
  });

  test("a plan needs a vault that can be written", async () => {
    expect((await plan(manual)).data.error).toBe("vault_not_connected");
    await connect();
    writable = false;
    expect((await plan(manual)).data).toMatchObject({ error: "vault_write_failed" });
    expect((await state()).plans[0]).toMatchObject({ status: "failed" });
    expect((await state()).vault.canWrite).toBe(false);
    expect((await plan(manual)).data.error).toBe("vault_read_only");
    expect(puts.map((p) => p.name)).not.toContain("ACME_KEY");
  });

  test("what a plan may be", async () => {
    await connect();
    const ask = (over: Record<string, unknown>) => call("POST", "/keys/plans/options", { ...manual, value: undefined, ...over });
    expect((await ask({})).data.error).toBe("value_required");
    expect((await ask({ value: "acme-key-1" })).data.error).toBe("sealed_invalid");
    expect((await ask({ provider: "nope" })).data.error).toBe("provider_unknown");
    expect((await ask({ mode: "agent" })).data.error).toBe("agent_unavailable");
    expect((await ask({ rotateDays: 0 })).data.error).toBe("bad_request");
    expect((await ask({ mode: "magic" })).data.error).toBe("bad_request");
  });

  test("a rotation that is due asks the owner for the next key; a new plan for the provider replaces the old", async () => {
    await connect();
    await plan(manual);
    db.sqlite.exec("UPDATE key_plans SET next_rotation_at = 1");
    await worker.scheduled({}, env());
    expect((await state()).plans[0]).toMatchObject({ status: "waiting", detail: "Rotation is due: make a new key and paste it" });
    puts = [];
    const res = await plan({ ...manual, value: "acme-key-2", rotateDays: null });
    expect(res.data.plans).toHaveLength(1);
    expect(res.data.plans[0]).toMatchObject({ status: "active", rotateDays: null, nextRotationAt: null });
    expect(puts).toEqual([{ worker: "the-gateway", name: "ACME_KEY", text: "acme-key-2" }]);
  });

  test("ending a plan takes a passkey and leaves the key where it is", async () => {
    await connect();
    const id = (await plan(manual)).data.plans[0].id;
    expect((await call("POST", "/keys/plans/kp-00000000000000000000/remove/options", {})).status).toBe(404);
    const res = await signed(`/keys/plans/${id}/remove`, {});
    expect(res.data.plans).toEqual([]);
    expect(res.data.vault.items).toContainEqual({ item: "Acme key", field: "credential", secret: "ACME_KEY" });
    expect(held["gateway/Acme key/credential"]).toBe("acme-key-1");
  });

  test("a key agent makes the key: it reads the plan, asks for the owner, and hands the key over sealed", async () => {
    const bearer = { authorization: "Bearer agent-token" };
    await connect(AGENT);
    expect((await state(AGENT)).providers.find((p: any) => p.id === "acme").automated).toBe(true);
    expect((await call("POST", "/keys/plans/options", { provider: "openai", keyName: "gw", item: "OpenAI", mode: "agent" }, {}, AGENT)).data.error).toBe("agent_unavailable");
    const made = await plan({ provider: "acme", keyName: "gateway", item: "Acme key", rotateDays: 30, mode: "agent" }, AGENT);
    expect(made.data.plans[0]).toMatchObject({ mode: "agent", status: "creating" });
    const id = made.data.plans[0].id;

    expect((await call("GET", "/keys/agent/plans", undefined, {}, AGENT)).status).toBe(401);
    expect((await call("GET", "/keys/agent/plans", undefined, { authorization: "Bearer other" }, AGENT)).status).toBe(401);
    expect((await call("GET", "/keys/agent/plans", undefined, bearer)).status).toBe(401);
    const listed = await call("GET", "/keys/agent/plans", undefined, bearer, AGENT);
    expect(listed.data.sealAs).toBe("KEY_VALUE");
    expect(listed.data.plans).toEqual([{ id, provider: "acme", name: "Acme", keyName: "gateway", console: "https://acme.test/keys", permissions: ["chat"], status: "creating", rotation: false }]);

    const result = (body: unknown, headers = bearer) => call("POST", `/keys/agent/plans/${id}/result`, body, headers, AGENT);
    expect((await result({ state: "waiting", handoff: "javascript:alert(1)" })).data.error).toBe("bad_request");
    expect((await result({ state: "waiting", handoff: "https://handoff.test/s/1" }, {} as any)).status).toBe(401);
    expect((await result({ state: "waiting", handoff: "https://handoff.test/s/1", detail: "Sign in to Acme" })).data.plan).toMatchObject({ status: "waiting", handoff: "https://handoff.test/s/1", detail: "Sign in to Acme" });
    expect((await result({ state: "created", value: "acme-agent-key" })).data.error).toBe("sealed_invalid");
    puts = [];
    const done = await result({ state: "created", value: await sealValue(listed.data.configKey, KEY_VALUE, "acme-agent-key") });
    expect(done.data.plan).toMatchObject({ status: "active", handoff: null, detail: null });
    expect(held["gateway/Acme key/credential"]).toBe("acme-agent-key");
    expect(puts).toEqual([{ worker: "the-gateway", name: "ACME_KEY", text: "acme-agent-key" }]);
    expect((await result({ state: "failed", detail: "late" })).data.error).toBe("not_waiting");

    // Due again: back to the agent, as a rotation.
    db.sqlite.exec("UPDATE key_plans SET next_rotation_at = 1");
    await worker.scheduled({}, env(AGENT));
    expect((await call("GET", "/keys/agent/plans", undefined, bearer, AGENT)).data.plans[0]).toMatchObject({ id, status: "creating", rotation: true });
    expect((await result({ state: "failed", detail: "The console asked for a card" })).data.plan).toMatchObject({ status: "failed", detail: "The console asked for a card" });
  });
});

describe("gateway keys", () => {
  test("known ids, a deployment's own, and what is refused", () => {
    expect(parseGatewayKeys("openai, fal")).toMatchObject([{ id: "openai", secret: "OPENAI_API_KEY" }, { id: "fal", secret: "FAL_KEY" }]);
    expect(parseGatewayKeys("trustedrouter")).toMatchObject([{ name: "TrustedRouter", secret: "TRUSTEDROUTER_API_KEY" }]);
    expect(parseGatewayKeys('[{"id":"openai","secret":"OPENAI_KEY_2","console":null}]')).toMatchObject([{ secret: "OPENAI_KEY_2", console: null, automated: false }]);
    expect(parseGatewayKeys(undefined)).toEqual([]);
    for (const bad of [["unknown"], ["openai", "openai"], [{ id: "x", secret: "lower" }], [{ id: "x", secret: "X_KEY", console: "http://x.test" }], [{ id: "a", secret: "OPENAI_API_KEY" }, "openai"], "[oops"]) {
      expect(() => parseGatewayKeys(bad)).toThrow();
    }
  });
});

describe("1Password", () => {
  // The SDK, as far as the reader uses it.
  function sdk(vault: { id: string; title: string }, items: any[], answers: Record<string, any> = {}) {
    const calls: any[] = [];
    const fake: OnePasswordSdk = {
      async createClient(config) {
        calls.push(["client", config.auth, config.integrationName]);
        return {
          secrets: { async resolveAll(references) { calls.push(["resolveAll", references]); return { individualResponses: Object.fromEntries(references.map((r) => [r, answers[r] ?? { error: { type: "itemNotFound" } }])) }; } },
          vaults: { async list() { return [vault, { id: "v2", title: "Other" }]; } },
          items: {
            async list() { return items.map((i) => ({ id: i.id, title: i.title })); },
            async get(_vault, id) { return structuredClone(items.find((i) => i.id === id)); },
            async put(item) { calls.push(["put", item]); },
            async create(params) { calls.push(["create", params]); }
          }
        };
      }
    };
    return { fake, calls };
  }

  test("reads by secret reference: item and field, or item, section and field", async () => {
    expect(secretReference("gateway", { item: "workspace", field: "vas/OPENAI_API_KEY" })).toBe("op://gateway/workspace/vas/OPENAI_API_KEY");
    expect(secretReference("gateway", { item: "Open AI", field: "credential" })).toBe("op://gateway/Open AI/credential");
    expect(secretReference("gateway", { item: "a?b", field: "credential" })).toBeNull();
    expect(onePasswordReader(async () => ({}) as OnePasswordSdk).check!("gateway", { item: "API キー", field: "credential" })).toMatch(/letters, digits/);
    expect(onePasswordReader(async () => ({}) as OnePasswordSdk).check!("gateway", { item: "Open AI", field: "vas/KEY" })).toBeNull();
    const { fake, calls } = sdk({ id: "v1", title: "gateway" }, [], {
      "op://gateway/workspace/vas/OPENAI_API_KEY": { content: { secret: "sk-1" } },
      "op://gateway/workspace/vas/TWICE": { error: { type: "tooManyMatchingFields" } }
    });
    const reader = onePasswordReader(async () => fake);
    expect(await reader.read("ops_x", "gateway", [
      { item: "workspace", field: "vas/OPENAI_API_KEY" }, { item: "workspace", field: "vas/TWICE" }, { item: "gone", field: "credential" }, { item: "键", field: "credential" }
    ])).toEqual([
      { value: "sk-1" }, { error: "more than one field has that name; name its section too" }, { error: "no item of that name in the vault" },
      { error: "1Password names here may hold letters, digits, spaces, -, _ and . only" }
    ]);
    expect(calls[0]).toEqual(["client", "ops_x", "shipkey-provisioner"]);
    expect(calls[1][1]).toEqual(["op://gateway/workspace/vas/OPENAI_API_KEY", "op://gateway/workspace/vas/TWICE", "op://gateway/gone/credential"]);
  });

  test("stores a key in a new item, or in the item's field when it is there", async () => {
    const existing = { id: "i1", title: "Acme key", fields: [{ id: "f1", title: "credential", fieldType: "Concealed", value: "old" }, { id: "f2", title: "note", fieldType: "Text", value: "keep" }], sections: [] };
    const first = sdk({ id: "v1", title: "gateway" }, [existing]);
    await onePasswordReader(async () => first.fake).store!("ops_x", "gateway", { item: "Acme key", field: "credential" }, "new");
    expect(first.calls.at(-1)[0]).toBe("put");
    expect(first.calls.at(-1)[1].fields).toEqual([{ id: "f1", title: "credential", fieldType: "Concealed", value: "new" }, { id: "f2", title: "note", fieldType: "Text", value: "keep" }]);

    const second = sdk({ id: "v1", title: "gateway" }, []);
    await onePasswordReader(async () => second.fake).store!("ops_x", "gateway", { item: "Acme key", field: "credential" }, "new");
    expect(second.calls.at(-1)).toEqual(["create", { category: "ApiCredentials", vaultId: "v1", title: "Acme key", fields: [{ id: "credential", title: "credential", fieldType: "Concealed", value: "new" }] }]);

    const none = sdk({ id: "v9", title: "elsewhere" }, []);
    await expect(onePasswordReader(async () => none.fake).store!("ops_x", "gateway", { item: "Acme key", field: "credential" }, "new")).rejects.toThrow(/sees no vault/);
  });
});
