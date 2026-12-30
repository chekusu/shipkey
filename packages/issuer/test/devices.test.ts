// Paired devices: pairing with a passkey, the signed inbox, pushes (src/devices.ts).
import { describe, expect, test } from "bun:test";
import { b64urlEncode, sha256b64 } from "../src/crypto";
import { Devices, deviceId, pushPayload, serviceAccount } from "../src/devices";
import worker, { type Env } from "../src/index";
import { passkey, rawToDer, sqliteD1 } from "./helpers";

const APP = "ABCDE12345.com.example.shipkey";

async function setup(over: Partial<Env> = {}) {
  const approver = await passkey("ES256", "keys.test", "https://keys.test");
  const env: Env = {
    DB: sqliteD1(),
    GRANT_MANIFEST: { tokenHours: 12, renewDays: 7 },
    APPROVERS: [{ id: approver.id, name: "owner", publicKey: approver.publicKey }],
    RP_ID: "keys.test",
    ISSUER_URL: "https://keys.test",
    APPLE_APP_IDS: [APP],
    ...over
  };
  const post = async (path: string, body: unknown = {}, headers: Record<string, string> = {}) => {
    const res = await worker.fetch(new Request(`https://keys.test${path}`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) }), env);
    return { status: res.status, data: (await res.json()) as any };
  };
  return { approver, env, post };
}

// A device as the app makes it: a P-256 key that signs each /app request.
async function device(name = "Test iPhone") {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const publicKey = b64urlEncode(new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey)));
  const id = await deviceId(publicKey);
  const headers = async (path: string, text: string, opts: { time?: number; method?: string } = {}) => {
    const time = String(opts.time ?? Date.now());
    const message = `shipkey-app:v1\n${opts.method ?? "POST"}\n${path}\n${time}\n${await sha256b64(text)}`;
    const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(message)));
    return { "x-shipkey-device": id, "x-shipkey-time": time, "x-shipkey-signature": b64urlEncode(rawToDer(raw)) };
  };
  return { name, publicKey, id, headers };
}

async function paired(ctx: Awaited<ReturnType<typeof setup>>, name?: string) {
  const dev = await device(name);
  const options = await ctx.post("/devices/pair/options", { publicKey: dev.publicKey, name: dev.name });
  expect(options.status).toBe(200);
  const done = await ctx.post("/devices/pair", { publicKey: dev.publicKey, name: dev.name, credential: await ctx.approver.sign(options.data.publicKey.challenge) });
  expect(done.status).toBe(200);
  const inbox = async (body: unknown = {}) => {
    const text = JSON.stringify(body);
    return ctx.post("/app/inbox", text, await dev.headers("/app/inbox", text));
  };
  return { ...dev, inbox };
}

describe("pairing", () => {
  test("an approver's passkey pairs a device, named by its key", async () => {
    const ctx = await setup();
    const dev = await device();
    const options = await ctx.post("/devices/pair/options", { publicKey: dev.publicKey, name: dev.name });
    expect(options.data.device).toEqual({ id: dev.id, name: "Test iPhone" });
    expect(options.data.publicKey.rpId).toBe("keys.test");
    const done = await ctx.post("/devices/pair", { publicKey: dev.publicKey, name: dev.name, credential: await ctx.approver.sign(options.data.publicKey.challenge) });
    expect(done.data.device).toMatchObject({ id: dev.id, name: "Test iPhone", pairedBy: "owner", push: false });
  });

  test("the signature is for one key and one name, once", async () => {
    const ctx = await setup();
    const dev = await device();
    const other = await device();
    const options = await ctx.post("/devices/pair/options", { publicKey: dev.publicKey, name: dev.name });
    const credential = await ctx.approver.sign(options.data.publicKey.challenge);
    expect((await ctx.post("/devices/pair", { publicKey: other.publicKey, name: dev.name, credential })).status).toBe(400);
    // The challenge was not used up by the wrong key's attempt (it is looked up under the device), but a changed
    // name does not verify, and that uses it up.
    expect((await ctx.post("/devices/pair", { publicKey: dev.publicKey, name: "Another name", credential })).status).toBe(401);
    expect((await ctx.post("/devices/pair", { publicKey: dev.publicKey, name: dev.name, credential })).status).toBe(400);
  });

  test("somebody else's passkey pairs nothing", async () => {
    const ctx = await setup();
    const dev = await device();
    const stranger = await passkey("ES256", "keys.test", "https://keys.test");
    const options = await ctx.post("/devices/pair/options", { publicKey: dev.publicKey, name: dev.name });
    const res = await ctx.post("/devices/pair", { publicKey: dev.publicKey, name: dev.name, credential: await stranger.sign(options.data.publicKey.challenge) });
    expect(res.status).toBe(401);
    expect((await ctx.post("/app/inbox", "{}", await dev.headers("/app/inbox", "{}"))).status).toBe(401);
  });

  test("a key that is not P-256 is refused, and without approvers nothing pairs", async () => {
    const ctx = await setup();
    expect((await ctx.post("/devices/pair/options", { publicKey: "AAAA", name: "x" })).data.error).toBe("device_key_invalid");
    const none = await setup({ APPROVERS: [] });
    expect((await none.post("/devices/pair/options", { publicKey: (await device()).publicKey, name: "x" })).status).toBe(503);
  });

  test("the pairing page is served", async () => {
    const ctx = await setup();
    const res = await worker.fetch(new Request("https://keys.test/pair"), ctx.env);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("/devices/pair/options");
  });
});

describe("the inbox", () => {
  test("lists what is mailed, with check codes, and never a stranger's request", async () => {
    const ctx = await setup();
    const dev = await paired(ctx);
    const sqlite = (ctx.env.DB as ReturnType<typeof sqliteD1>).sqlite;
    const now = Date.now();
    const grant = (id: string, env: string, anonymous: number, enrolled: number) => sqlite.query(
      "INSERT INTO grants (id, env, note, status, anonymous, manifest_hash, claim_hash, code, requested_from, created_at, enrolled) VALUES (?, ?, 'a note', 'pending', ?, 'h', 'c', ?, 'Tokyo, JP', ?, ?)"
    ).run(id, env, anonymous, `${id}-code`, now, enrolled);
    grant("cg-known", "laptop", 0, 0);
    grant("cg-stranger", "someone", 1, 0);
    grant("cg-enrolled", "new-box", 1, 1);
    sqlite.query("UPDATE grants SET why = 'nightly report', account = 'yu@example.com', title = 'Report', spend = ? WHERE id = 'cg-known'").run(JSON.stringify({ limitUsd: 2, estimateUsd: null, services: ["openai"] }));
    sqlite.query(
      "INSERT INTO ci_approvals (id, rule, rule_hash, repository, ref, sha, workflow, run_id, actor, status, created_at, expires_at) VALUES ('ca-000000000000000000000001', 'deploy', 'h', 'example/app', 'refs/heads/main', ?, 'deploy.yml', '1', 'octocat', 'pending', ?, ?)"
    ).run("a".repeat(40), now, now + 60_000);
    const res = await dev.inbox();
    expect(res.status).toBe(200);
    expect(res.data.grants.map((g: any) => g.id).sort()).toEqual(["cg-enrolled", "cg-known"]);
    expect(res.data.grants.find((g: any) => g.id === "cg-known")).toMatchObject({ env: "laptop", note: "a note", why: "nightly report", account: "yu@example.com", title: "Report", spend: { limitUsd: 2, estimateUsd: null, services: ["openai"] }, code: "cg-known-code", requestedFrom: "Tokyo, JP" });
    expect(res.data.deploys).toEqual([expect.objectContaining({ id: "ca-000000000000000000000001", rule: "deploy", repository: "example/app" })]);
    expect(res.data.device).toMatchObject({ id: dev.id, current: true });
    expect(res.data.pushConfigured).toBe(false);
  });

  test("needs the device's signature over this body, path and time", async () => {
    const ctx = await setup();
    const dev = await paired(ctx);
    const text = "{}";
    const good = await dev.headers("/app/inbox", text);
    expect((await ctx.post("/app/inbox", text, good)).status).toBe(200);
    expect((await ctx.post("/app/inbox", '{"pushToken":null}', good)).status).toBe(401);
    expect((await ctx.post("/app/unpair", text, good)).status).toBe(401);
    expect((await ctx.post("/app/inbox", text, { ...good, "x-shipkey-time": String(Number(good["x-shipkey-time"]) + 1) })).status).toBe(401);
    const old = await dev.headers("/app/inbox", text, { time: Date.now() - 6 * 60_000 });
    expect((await ctx.post("/app/inbox", text, old)).data.error).toBe("device_clock");
    expect((await ctx.post("/app/inbox", text)).status).toBe(401);
  });

  test("keeps the push token, only for an app the deployment names", async () => {
    const ctx = await setup();
    const dev = await paired(ctx);
    const token = "ab".repeat(32);
    expect((await dev.inbox({ pushToken: token, bundleId: "com.example.other" })).data.error).toBe("app_not_named");
    expect((await dev.inbox({ pushToken: "nope", bundleId: "com.example.shipkey" })).data.error).toBe("push_token_invalid");
    expect((await dev.inbox({ pushToken: token, bundleId: "com.example.shipkey", pushEnvironment: "development" })).data.device.push).toBe(true);
    expect((await dev.inbox()).data.device.push).toBe(true);
    expect((await dev.inbox({ pushToken: null })).data.device.push).toBe(false);
  });

  test("a device unpairs itself, and an approver removes one", async () => {
    const ctx = await setup();
    const first = await paired(ctx, "First");
    const second = await paired(ctx, "Second");
    expect((await first.inbox()).data.devices.map((d: any) => d.name)).toEqual(["First", "Second"]);
    expect((await ctx.post("/app/unpair", "", await first.headers("/app/unpair", ""))).data).toEqual({ removed: first.id });
    expect((await first.inbox()).status).toBe(401);
    const options = await ctx.post(`/devices/${second.id}/remove/options`);
    const stranger = await passkey("ES256", "keys.test", "https://keys.test");
    expect((await ctx.post(`/devices/${second.id}/remove`, { credential: await stranger.sign(options.data.publicKey.challenge) })).status).toBe(401);
    const again = await ctx.post(`/devices/${second.id}/remove/options`);
    expect((await ctx.post(`/devices/${second.id}/remove`, { credential: await ctx.approver.sign(again.data.publicKey.challenge) })).data).toEqual({ removed: second.id });
    expect((await second.inbox()).status).toBe(401);
    expect((await ctx.post("/devices/dv-00000000000000000000/remove/options")).status).toBe(404);
  });
});

describe("pushes", () => {
  async function pushKey() {
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
    return { key: `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----\n`, keyId: "KEYID12345", publicKey: pair.publicKey };
  }

  async function withDevice(status = 200, reason = "") {
    const ctx = await setup();
    const dev = await paired(ctx);
    await dev.inbox({ pushToken: "cd".repeat(32), bundleId: "com.example.shipkey" });
    const key = await pushKey();
    const calls: { url: string; headers: Record<string, string>; body: any }[] = [];
    const devices = new Devices({
      db: ctx.env.DB, approvers: [], rpId: "keys.test", origin: "https://keys.test", apps: [APP], push: key,
      fetchImpl: (async (url: any, init: any) => {
        calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
        return new Response(reason ? JSON.stringify({ reason }) : "", { status });
      }) as typeof fetch
    });
    return { ctx, dev, key, calls, devices };
  }

  test("go to Apple with a provider token for the app's team, and hold no code", async () => {
    const { calls, devices, key } = await withDevice();
    expect(await devices.push({ kind: "deploy", id: "ca-000000000000000000000001", subject: "deploy", detail: "example/app abcdef0", urgent: true })).toBe("sent");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`https://api.push.apple.com/3/device/${"cd".repeat(32)}`);
    expect(calls[0].headers["apns-topic"]).toBe("com.example.shipkey");
    expect(calls[0].headers["apns-push-type"]).toBe("alert");
    const [head, claims, signature] = calls[0].headers.authorization.replace(/^bearer /, "").split(".");
    const decode = (part: string) => JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/")));
    expect(decode(head)).toEqual({ alg: "ES256", kid: "KEYID12345" });
    expect(decode(claims).iss).toBe("ABCDE12345");
    const raw = Uint8Array.from(atob(signature.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
    expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key.publicKey, raw, new TextEncoder().encode(`${head}.${claims}`))).toBe(true);
    expect(calls[0].body.shipkey).toEqual({ kind: "deploy", id: "ca-000000000000000000000001" });
    expect(calls[0].body.aps["interruption-level"]).toBe("time-sensitive");
    expect(JSON.stringify(calls[0].body)).not.toContain("code");
  });

  test("go to an Android phone through Firebase, with nothing but the kind and the id", async () => {
    const ctx = await setup();
    const dev = await paired(ctx);
    const pair = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
    const key = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----\n`;
    const app = `com.example.shipkey:${"0f".repeat(32)}`;
    const token = `fcm-token:${"Ab_-".repeat(30)}`;
    ctx.env.ANDROID_APPS = [app];
    expect((await dev.inbox()).data.pushFcm).toBe(false);
    ctx.env.FCM_SERVICE_ACCOUNT = JSON.stringify({ project_id: "example-project", client_email: "push@example-project.iam.gserviceaccount.com", private_key: key });
    expect((await dev.inbox({ fcmToken: token, androidApp: "com.example" })).data.error).toBe("app_not_named");
    expect((await dev.inbox({ fcmToken: "short", androidApp: "com.example.shipkey" })).data.error).toBe("push_token_invalid");
    expect((await dev.inbox({ fcmToken: token, androidApp: "com.example.shipkey" })).data).toMatchObject({ pushFcm: true, device: { push: true } });

    const calls: { url: string; init: any }[] = [];
    let known = true;
    const devices = new Devices({
      db: ctx.env.DB, approvers: [], rpId: "keys.test", origin: "https://keys.test", apps: [], androidApps: [app], fcm: serviceAccount(ctx.env.FCM_SERVICE_ACCOUNT),
      fetchImpl: (async (url: any, init: any) => {
        calls.push({ url: String(url), init });
        if (String(url).startsWith("https://oauth2.googleapis.com/")) return Response.json({ access_token: "at-1", expires_in: 3600 });
        return known ? Response.json({ name: "sent" }) : Response.json({ error: { status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } }, { status: 404 });
      }) as typeof fetch
    });
    const note = { kind: "grant" as const, id: "cg-1", subject: "secret-laptop", detail: "a private note" };
    expect(await devices.push(note)).toBe("sent");
    const [head, claims, signature] = new URLSearchParams(calls[0].init.body).get("assertion")!.split(".");
    expect(JSON.parse(Buffer.from(claims, "base64url").toString())).toMatchObject({ iss: "push@example-project.iam.gserviceaccount.com", aud: "https://oauth2.googleapis.com/token", scope: "https://www.googleapis.com/auth/firebase.messaging" });
    expect(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", pair.publicKey, Buffer.from(signature, "base64url"), new TextEncoder().encode(`${head}.${claims}`))).toBe(true);
    expect(calls[1].url).toBe("https://fcm.googleapis.com/v1/projects/example-project/messages:send");
    expect(calls[1].init.headers.authorization).toBe("Bearer at-1");
    expect(JSON.parse(calls[1].init.body)).toEqual({ message: { token, data: { kind: "grant", id: "cg-1" }, android: { priority: "HIGH", ttl: "86400s", collapse_key: "grant" } } });

    known = false;
    expect(await devices.push(note)).toBe("failed");
    expect(calls).toHaveLength(3);                    // the access token is kept
    expect((await dev.inbox()).data.device.push).toBe(false);
  });

  test("a token Apple no longer knows is dropped", async () => {
    const { devices, dev } = await withDevice(410, "Unregistered");
    expect(await devices.push({ kind: "grant", id: "cg-1", subject: "laptop", detail: "" })).toBe("failed");
    expect((await dev.inbox()).data.device.push).toBe(false);
    expect(await devices.push({ kind: "grant", id: "cg-1", subject: "laptop", detail: "" })).toBe("off");
  });

  test("are off without a key", async () => {
    const ctx = await setup();
    const devices = new Devices({ db: ctx.env.DB, approvers: [], rpId: "keys.test", origin: "https://keys.test", apps: [APP] });
    expect(await devices.push({ kind: "grant", id: "cg-1", subject: "laptop", detail: "" })).toBe("off");
  });

  test("through a relay: a ticket instead of a token, and nothing that names the request", async () => {
    const ctx = await setup();
    const dev = await paired(ctx);
    // Without a relay a ticket is ignored.
    expect((await dev.inbox({ pushTicket: "t".repeat(40) })).data.device.push).toBe(false);
    const calls: { url: string; body: any }[] = [];
    let status = 200;
    const devices = new Devices({
      db: ctx.env.DB, approvers: [], rpId: "keys.test", origin: "https://keys.test", apps: [], relay: "https://push.test/",
      fetchImpl: (async (url: any, init: any) => { calls.push({ url: String(url), body: JSON.parse(init.body) }); return new Response("", { status }); }) as typeof fetch
    });
    const device = (ctx.env.DB as ReturnType<typeof sqliteD1>).sqlite.query("SELECT * FROM devices").get() as any;
    await expect(devices.inbox(device, { pushTicket: "no spaces allowed here at all" })).rejects.toThrow();
    const inbox = await devices.inbox(device, { pushTicket: "tk1.".padEnd(60, "x") });
    expect(inbox).toMatchObject({ pushConfigured: true, pushRelay: "https://push.test/", device: { push: true } });
    expect(await devices.push({ kind: "grant", id: "cg-secret-id", subject: "laptop", detail: "deploy the thing" })).toBe("sent");
    expect(calls[0].url).toBe("https://push.test/v1/push");
    expect(Object.keys(calls[0].body).sort()).toEqual(["collapse", "kind", "ticket", "urgent"]);
    expect(calls[0].body).toMatchObject({ ticket: "tk1.".padEnd(60, "x"), kind: "grant", urgent: false });
    expect(JSON.stringify(calls[0].body)).not.toMatch(/laptop|deploy the thing|cg-secret-id/);
    status = 410;
    expect(await devices.push({ kind: "grant", id: "cg-2", subject: "laptop", detail: "" })).toBe("failed");
    expect(await devices.push({ kind: "grant", id: "cg-2", subject: "laptop", detail: "" })).toBe("off");
  });

  test("the payload names loc keys, so the phone shows its own language", () => {
    expect(pushPayload({ kind: "grant", id: "cg-1", subject: "laptop", detail: "" }).aps.alert).toEqual({
      "title-loc-key": "push.grant.title", "title-loc-args": ["laptop"], "loc-key": "push.grant.body", "loc-args": []
    });
  });
});

describe("sealed settings", () => {
  const root = "r".repeat(40);

  test("a value sealed to the configuration key opens under its name only", async () => {
    const { configPublicKey, openValue, sealValue } = await import("../src/sealed");
    const publicKey = await configPublicKey(root);
    const sealed = await sealValue(publicKey, "APNS_KEY", "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n");
    expect(sealed.startsWith("sealed1.")).toBe(true);
    expect(sealed).not.toContain("abc");
    expect(await openValue(root, "APNS_KEY", sealed)).toContain("abc");
    expect(openValue(root, "OTHER", sealed)).rejects.toThrow();
    expect(openValue("x".repeat(40), "APNS_KEY", sealed)).rejects.toThrow();
    expect(openValue(root, "APNS_KEY", "nonsense")).rejects.toThrow();
  });

  test("the key is published only when there is a root, and a sealed push key switches pushes on", async () => {
    expect((await worker.fetch(new Request("https://keys.test/config-key.json"), (await setup()).env)).status).toBe(404);
    const ctx = await setup({ SEAL_ROOT_KEY: root });
    const res = await worker.fetch(new Request("https://keys.test/config-key.json"), ctx.env);
    const { publicKey } = (await res.json()) as any;
    const { sealValue } = await import("../src/sealed");
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey))))}\n-----END PRIVATE KEY-----\n`;
    ctx.env.APNS_KEY_ID = "KEYID12345";
    ctx.env.APNS_KEY_SEALED = await sealValue(publicKey, "APNS_KEY", pem);
    const dev = await paired(ctx);
    expect((await dev.inbox()).data.pushConfigured).toBe(true);
    ctx.env.APNS_KEY_SEALED = await sealValue(publicKey, "SOMETHING_ELSE", pem);
    expect((await dev.inbox()).data.pushConfigured).toBe(false);
  });
});
