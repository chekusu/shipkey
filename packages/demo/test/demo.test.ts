import { beforeEach, describe, expect, test } from "bun:test";
import worker, { b64urlEncode, derToRaw, deviceIdOf, handle, type Env } from "../src/index";

class MemoryKV {
  readonly values = new Map<string, string>();
  async get(key: string, type?: "json") {
    const value = this.values.get(key);
    if (value === undefined) return null;
    return type === "json" ? JSON.parse(value) : value;
  }
  async put(key: string, value: string) { this.values.set(key, value); }
  async delete(key: string) { this.values.delete(key); }
}

const ORIGIN = "https://demo.example.com";
let kv: MemoryKV;
let env: Env;

beforeEach(() => {
  kv = new MemoryKV();
  env = { DEMO: kv as unknown as KVNamespace, DEMO_NAME: "Example demo" };
});

// r||s as the DER a phone sends.
function rawToDer(raw: Uint8Array): Uint8Array {
  const part = (bytes: Uint8Array) => {
    let at = 0;
    while (at < bytes.length - 1 && bytes[at] === 0) at++;
    const trimmed = bytes.subarray(at);
    const body = trimmed[0] & 0x80 ? new Uint8Array([0, ...trimmed]) : trimmed;
    return new Uint8Array([0x02, body.length, ...body]);
  };
  const r = part(raw.subarray(0, 32)), s = part(raw.subarray(32));
  return new Uint8Array([0x30, r.length + s.length, ...r, ...s]);
}

async function phone() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
  const publicKey = b64urlEncode(spki);
  const id = await deviceIdOf(spki);
  const post = (path: string, body: unknown = {}) =>
    handle(new Request(ORIGIN + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), env);
  const signed = async (path: string, body: unknown = {}, now = new Date(), key = pair.privateKey) => {
    const data = new TextEncoder().encode(JSON.stringify(body));
    const time = String(now.getTime());
    const digest = b64urlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", data)));
    const message = new TextEncoder().encode(`shipkey-app:v1\nPOST\n${path}\n${time}\n${digest}`);
    const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, message));
    return handle(new Request(ORIGIN + path, {
      method: "POST", body: data,
      headers: { "content-type": "application/json", "x-shipkey-device": id, "x-shipkey-time": time, "x-shipkey-signature": b64urlEncode(rawToDer(raw)) }
    }), env, now);
  };
  return { id, publicKey, post, signed, pair };
}

describe("the demo issuer", () => {
  test("says it is a demo, in its manifest and in every options answer", async () => {
    const info = await (await handle(new Request(ORIGIN + "/.well-known/shipkey.json"), env)).json() as any;
    expect(info).toMatchObject({ version: 1, demo: true, name: "Example demo", rpId: "demo.example.com", api: ORIGIN, provisioner: null });
    const device = await phone();
    for (const path of ["/devices/pair/options", "/grants/g-1/approve/options", "/ci/approvals/ca-1/reject/options", "/admin/list/options"]) {
      const options = await (await device.post(path)).json() as any;
      expect(options.demo).toBe(true);
      expect(options.publicKey.rpId).toBe("demo.example.com");
      expect(options.publicKey.allowCredentials).toEqual([]);
    }
  });

  test("pairs anyone and gives the device its own waiting requests", async () => {
    const device = await phone();
    const paired = await (await device.post("/devices/pair", { publicKey: device.publicKey, name: "Test iPhone" })).json() as any;
    expect(paired.device).toMatchObject({ id: device.id, name: "Test iPhone", current: true });

    const inbox = await (await device.signed("/app/inbox", { pushToken: null })).json() as any;
    expect(inbox.grants).toHaveLength(1);
    expect(inbox.deploys).toHaveLength(1);
    expect(inbox.grants[0].code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(inbox.deploys[0].id).toMatch(/^ca-[0-9a-f]{24}$/);

    const other = await phone();
    await other.post("/devices/pair", { publicKey: other.publicKey, name: "Other" });
    const theirs = await (await other.signed("/app/inbox")).json() as any;
    expect(theirs.grants[0].id).not.toBe(inbox.grants[0].id);
  });

  test("refuses a key that is not P-256", async () => {
    const device = await phone();
    const res = await worker.fetch(new Request(ORIGIN + "/devices/pair", { method: "POST", body: JSON.stringify({ publicKey: "AAAA", name: "x" }) }), env);
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error).toBe("device_key_invalid");
    expect(kv.values.size).toBe(0);
    expect(device.id).toMatch(/^dv-[0-9a-f]{20}$/);
  });

  test("reads the inbox only for the device's own signature", async () => {
    const device = await phone();
    await device.post("/devices/pair", { publicKey: device.publicKey, name: "Test" });
    const stranger = await phone();
    const forged = await worker.fetch(await (async () => {
      const data = new TextEncoder().encode("{}");
      const time = String(Date.now());
      const digest = b64urlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", data)));
      const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, stranger.pair.privateKey, new TextEncoder().encode(`shipkey-app:v1\nPOST\n/app/inbox\n${time}\n${digest}`)));
      return new Request(ORIGIN + "/app/inbox", { method: "POST", body: data, headers: { "x-shipkey-device": device.id, "x-shipkey-time": time, "x-shipkey-signature": b64urlEncode(rawToDer(raw)) } });
    })(), env);
    expect(forged.status).toBe(401);
    expect(((await forged.json()) as any).error).toBe("device_unauthorized");

    const unpaired = await worker.fetch(new Request(ORIGIN + "/app/inbox", { method: "POST", body: "{}" }), env);
    expect(unpaired.status).toBe(401);
  });

  test("a grant is found by its code, approved once, and leaves the inbox", async () => {
    const device = await phone();
    await device.post("/devices/pair", { publicKey: device.publicKey, name: "Test" });
    const inbox = await (await device.signed("/app/inbox")).json() as any;
    const { id, code } = inbox.grants[0];

    const found = await (await device.post("/approvals/find", { code: code.replace("-", "").toLowerCase() })).json() as any;
    expect(found).toMatchObject({ id, status: "pending", env: "claude-8qdnakme", why: "Deploy web to Cloudflare" });
    expect(found.manifest.gateway.providers).toEqual(["anthropic", "openai"]);

    const approved = await (await device.post(`/grants/${id}/approve`, { code, credential: { id: "anything" } })).json() as any;
    expect(approved.status).toBe("issued");
    expect(approved.envKeyValue).toBeUndefined();

    const again = await worker.fetch(new Request(ORIGIN + `/grants/${id}/reject`, { method: "POST", body: "{}" }), env);
    expect(again.status).toBe(409);

    const after = await (await device.signed("/app/inbox")).json() as any;
    expect(after.grants).toHaveLength(0);
    expect(after.deploys).toHaveLength(1);
  });

  test("a deploy approval is read and rejected", async () => {
    const device = await phone();
    await device.post("/devices/pair", { publicKey: device.publicKey, name: "Test" });
    const inbox = await (await device.signed("/app/inbox")).json() as any;
    const id = inbox.deploys[0].id;
    const deploy = await (await device.post(`/ci/approvals/${id}`)).json() as any;
    expect(deploy).toMatchObject({ id, status: "pending", rule: "site-production", repository: "example/site" });
    const rejected = await (await device.post(`/ci/approvals/${id}/reject`, { credential: {} })).json() as any;
    expect(rejected.status).toBe("rejected");
  });

  test("new requests appear a while after everything was decided", async () => {
    const device = await phone();
    await device.post("/devices/pair", { publicKey: device.publicKey, name: "Test" });
    const start = new Date();
    const inbox = await (await device.signed("/app/inbox", {}, start)).json() as any;
    await handle(new Request(ORIGIN + `/grants/${inbox.grants[0].id}/approve`, { method: "POST", body: "{}" }), env, start);
    await handle(new Request(ORIGIN + `/ci/approvals/${inbox.deploys[0].id}/approve`, { method: "POST", body: "{}" }), env, start);

    const soon = await (await device.signed("/app/inbox", {}, new Date(start.getTime() + 10_000))).json() as any;
    expect(soon.grants).toHaveLength(0);
    const later = await (await device.signed("/app/inbox", {}, new Date(start.getTime() + 60_000))).json() as any;
    expect(later.grants).toHaveLength(1);
    expect(later.grants[0].env).toBe("codex-3f9a1c2e");
    expect(later.deploys[0].rule).toBe("api-production");
  });

  test("unpairing forgets the device", async () => {
    const device = await phone();
    await device.post("/devices/pair", { publicKey: device.publicKey, name: "Test" });
    expect((await device.signed("/app/unpair")).status).toBe(200);
    expect((await worker.fetch(new Request(ORIGIN + "/app/inbox", { method: "POST", body: "{}", headers: { "x-shipkey-device": device.id, "x-shipkey-time": String(Date.now()), "x-shipkey-signature": "AA" } }), env)).status).toBe(401);
  });

  test("pages and unknown paths", async () => {
    const page = await handle(new Request(ORIGIN + "/pair"), env);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(await page.text()).toContain("demo gateway");
    expect((await handle(new Request(ORIGIN + "/jwks.json"), env)).status).toBe(404);
    expect((await handle(new Request(ORIGIN + "/grants/ask", { method: "POST", body: "{}" }), env)).status).toBe(404);
  });

  test("DER signatures of every length convert", () => {
    const raw = new Uint8Array(64).fill(0x80);
    expect(derToRaw(rawToDer(raw))).toEqual(raw);
    const short = new Uint8Array(64); short[31] = 1; short[63] = 2;
    expect(derToRaw(rawToDer(short))).toEqual(short);
  });
});
