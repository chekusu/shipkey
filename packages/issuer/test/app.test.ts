// The two well-known documents a native app reads (src/app.ts).
import { describe, expect, test } from "bun:test";
import worker, { type Env } from "../src/index";
import { passkey, sqliteD1 } from "./helpers";

const env = (over: Partial<Env> = {}): Env => ({
  DB: sqliteD1(),
  GRANT_MANIFEST: { tokenHours: 12, renewDays: 7 },
  RP_ID: "keys.test",
  RP_NAME: "Test keys",
  ISSUER_URL: "https://keys.test",
  GATEWAY_AUDIENCE: "gw.test",
  ...over
});

async function get(path: string, over: Partial<Env> = {}) {
  const res = await worker.fetch(new Request(`https://keys.test${path}`), env(over));
  return { status: res.status, data: (await res.json()) as any, headers: res.headers };
}

describe("apple-app-site-association", () => {
  test("names no app unless the deployment lists one", async () => {
    expect((await get("/.well-known/apple-app-site-association")).status).toBe(404);
  });

  test("lists the apps for passkeys and for the approval links", async () => {
    const res = await get("/.well-known/apple-app-site-association", { APPLE_APP_IDS: ["ABCDE12345.com.example.shipkey"], APPLE_APP_LINK_PATHS: "/provision/*" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.data.webcredentials).toEqual({ apps: ["ABCDE12345.com.example.shipkey"] });
    expect(res.data.applinks.details).toEqual([{
      appIDs: ["ABCDE12345.com.example.shipkey"],
      components: [{ "/": "/" }, { "/": "/deploy" }, { "/": "/pair" }, { "/": "/provision/*" }]
    }]);
  });

  test("is at the root of the domain under a base path, and links carry the base", async () => {
    const res = await get("/.well-known/apple-app-site-association", { BASE_PATH: "/keys", APPLE_APP_IDS: "ABCDE12345.com.example.shipkey" });
    expect(res.status).toBe(200);
    expect(res.data.applinks.details[0].components.slice(0, 3)).toEqual([{ "/": "/keys" }, { "/": "/keys/" }, { "/": "/keys/deploy" }]);
  });

  test("a malformed app id names nobody", async () => {
    for (const bad of ["com.example.shipkey", "abcde12345.com.example", "ABCDE12345."]) {
      const res = await get("/.well-known/apple-app-site-association", { APPLE_APP_IDS: [bad] });
      expect(res.status).toBe(503);
      expect(res.data).toEqual({ error: "app_configuration_invalid" });
    }
    expect((await get("/.well-known/apple-app-site-association", { APPLE_APP_IDS: ["ABCDE12345.com.example.shipkey"], APPLE_APP_LINK_PATHS: ["provision"] })).status).toBe(503);
  });
});

const CERTIFICATE = "0f".repeat(31) + "a0";
const COLONS = CERTIFICATE.toUpperCase().match(/../g)!.join(":");

describe("assetlinks.json", () => {
  test("names no app unless the deployment lists one", async () => {
    expect((await get("/.well-known/assetlinks.json")).status).toBe(404);
  });

  test("gives each listed build this domain's passkeys and links, however its certificate is written", async () => {
    for (const written of [CERTIFICATE, COLONS]) {
      const over = { ANDROID_APPS: [`com.example.shipkey:${written}`] };
      const res = await get("/.well-known/assetlinks.json", over);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(res.data).toEqual([{
        relation: ["delegate_permission/common.handle_all_urls", "delegate_permission/common.get_login_creds"],
        target: { namespace: "android_app", package_name: "com.example.shipkey", sha256_cert_fingerprints: [COLONS] }
      }]);
      expect((await get("/.well-known/shipkey.json", over)).data.androidApps).toEqual([`com.example.shipkey:${CERTIFICATE}`]);
    }
  });

  test("a malformed entry names nobody", async () => {
    for (const bad of ["com.example.shipkey", `shipkey:${CERTIFICATE}`, "com.example.shipkey:0f0f", `com.example.shipkey:${CERTIFICATE}00`]) {
      expect((await get("/.well-known/assetlinks.json", { ANDROID_APPS: [bad] })).status).toBe(503);
    }
  });

  test("a passkey signature made in a listed build counts, and one from another app does not", async () => {
    const approver = await passkey("ES256", "keys.test", "https://keys.test");
    const deployment = env({ APPROVERS: [{ id: approver.id, publicKey: approver.publicKey }], ANDROID_APPS: [`com.example.shipkey:${CERTIFICATE}`] });
    const post = async (path: string, body: unknown) => {
      const res = await worker.fetch(new Request(`https://keys.test${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), deployment);
      return { status: res.status, data: (await res.json()) as any };
    };
    const publicKey = (await passkey("ES256", "keys.test", "")).publicKey;
    const pair = async (certificate: string) => {
      const options = await post("/devices/pair/options", { publicKey, name: "Pixel" });
      const origin = `android:apk-key-hash:${Buffer.from(certificate, "hex").toString("base64url")}`;
      return post("/devices/pair", { publicKey, name: "Pixel", credential: await approver.sign(options.data.publicKey.challenge, { origin }) });
    };
    expect((await pair("ab".repeat(32))).data).toEqual({ error: "passkey_invalid", message: "passkey: wrong origin" });
    expect((await pair(CERTIFICATE)).data.device.name).toBe("Pixel");
  });
});

describe("shipkey.json", () => {
  test("says what the deployment is", async () => {
    const res = await get("/.well-known/shipkey.json", { BASE_PATH: "/keys/", APPLE_APP_IDS: ["ABCDE12345.com.example.shipkey"] });
    expect(res.status).toBe(200);
    expect(res.data).toEqual({
      version: 1, name: "Test keys", rpId: "keys.test", origin: "https://keys.test", issuer: "https://keys.test",
      api: "https://keys.test/keys", gatewayAudience: "gw.test", deployApprovals: false, apps: ["ABCDE12345.com.example.shipkey"], androidApps: [], provisioner: null,
      gateway: null, pushRelay: null, kind: "workers"
    });
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });

  test("names its provisioner when the deployment has one", async () => {
    expect((await get("/.well-known/shipkey.json", { PROVISIONER_URL: "https://keys.test/provision/" })).data.provisioner).toBe("https://keys.test/provision");
    expect((await get("/.well-known/shipkey.json", { PROVISIONER_URL: "http://keys.test/provision" })).data.provisioner).toBeNull();
  });

  test("names a self-hosted node's gateway and push relay", async () => {
    const data = (await get("/.well-known/shipkey.json", { DEPLOYMENT_KIND: "node", GATEWAY_URL: "https://keys.test/gateway/", PUSH_RELAY_URL: "https://push.test" })).data;
    expect(data).toMatchObject({ kind: "node", gateway: "https://keys.test/gateway", pushRelay: "https://push.test" });
    expect((await get("/.well-known/shipkey.json", { PUSH_RELAY_URL: "http://push.test" })).data.pushRelay).toBeNull();
  });

  test("says whether deploys wait for a passkey", async () => {
    const rule = {
      name: "deploy", repository: "acme/infra", repositoryId: "1", ref: "refs/heads/main", workflow: ".github/workflows/deploy.yml",
      approval: "passkey", cloudflare: [{ scope: "account", permissions: ["Workers Scripts Read"] }]
    };
    expect((await get("/.well-known/shipkey.json", { CI_RULES: [rule] })).data.deployApprovals).toBe(true);
  });

  test("other well-known paths are not found, and POST does not reach them", async () => {
    expect((await get("/.well-known/other")).status).toBe(404);
    const res = await worker.fetch(new Request("https://keys.test/.well-known/shipkey.json", { method: "POST" }), env());
    expect(res.status).toBe(404);
  });
});

// The push relay served by this deployment on a host of its own (PUSH_RELAY_HOST, packages/push-relay).
describe("push relay host", () => {
  const relayed = { PUSH_RELAY_HOST: "push.test", APPLE_APP_IDS: ["ABCDE12345.com.example.shipkey"], APNS_KEY_ID: "KEY1234567", APNS_KEY: "-----BEGIN PRIVATE KEY-----\nAA\n-----END PRIVATE KEY-----", SEAL_ROOT_KEY: "r".repeat(48) };
  const post = (path: string, body: unknown, over: Partial<Env> = relayed) =>
    worker.fetch(new Request(`https://push.test${path}`, { method: "POST", body: JSON.stringify(body) }), env(over));

  test("answers only as the relay there, with tickets for the deployment's own apps", async () => {
    const health = await worker.fetch(new Request("https://push.test/healthz"), env(relayed));
    expect(((await health.json()) as any).service).toBe("shipkey-push-relay");
    expect((await worker.fetch(new Request("https://push.test/.well-known/shipkey.json"), env(relayed))).status).toBe(404);
    const token = "ab".repeat(32);
    const ok = await post("/v1/register", { token, bundleId: "com.example.shipkey" });
    expect(ok.status).toBe(200);
    const ticket = ((await ok.json()) as any).ticket as string;
    expect(ticket.startsWith("tk1.")).toBe(true);
    expect(ticket).not.toContain(token);
    expect((await post("/v1/register", { token, bundleId: "com.other.app" })).status).toBe(403);
    // The issuer itself is unchanged on its own host.
    expect((await get("/.well-known/shipkey.json", relayed)).status).toBe(200);
  });

  test("a ticket is bound to the seal root, and the relay is off without a push key", async () => {
    const ok = await post("/v1/register", { token: "cd".repeat(32), bundleId: "com.example.shipkey" });
    const ticket = ((await ok.json()) as any).ticket;
    const other = await post("/v1/push", { ticket, kind: "grant", collapse: "abc" }, { ...relayed, SEAL_ROOT_KEY: "s".repeat(48) });
    expect(other.status).toBe(410);
    expect((await post("/v1/register", { token: "cd".repeat(32), bundleId: "com.example.shipkey" }, { ...relayed, APNS_KEY: undefined })).status).toBe(503);
  });
});
