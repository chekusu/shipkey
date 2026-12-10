import { afterEach, describe, expect, test } from "bun:test";
import worker, { type Env, relayPayload } from "../src/index";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

async function env(over: Partial<Env> = {}): Promise<Env> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"])) as CryptoKeyPair;
  const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const key = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return {
    APNS_KEY: `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----\n`,
    APNS_KEY_ID: "KEYID12345", APNS_TEAM_ID: "ABCDE12345", TICKET_KEY: key, BUNDLE_IDS: '["com.example.shipkey"]', APNS_HOST: "https://apns.test", ...over
  };
}

async function post(e: Env, path: string, body: unknown) {
  const res = await worker.fetch(new Request(`https://push.test${path}`, { method: "POST", body: JSON.stringify(body) }), e);
  return { status: res.status, data: await res.json() as any };
}

describe("push relay", () => {
  test("a ticket hides the token, and a push carries nothing from the request", async () => {
    const e = await env();
    const token = "ab".repeat(32);
    const reg = await post(e, "/v1/register", { token, bundleId: "com.example.shipkey" });
    expect(reg.status).toBe(200);
    expect(reg.data.ticket).toStartWith("tk1.");
    expect(reg.data.ticket).not.toContain(token);
    const calls: { url: string; init: any }[] = [];
    globalThis.fetch = (async (url: any, init: any) => { calls.push({ url: String(url), init }); return new Response("", { status: 200 }); }) as typeof fetch;
    expect((await post(e, "/v1/push", { ticket: reg.data.ticket, kind: "deploy", collapse: "abc", urgent: true })).data).toEqual({ sent: true });
    expect(calls[0].url).toBe(`https://apns.test/3/device/${token}`);
    expect(calls[0].init.headers["apns-topic"]).toBe("com.example.shipkey");
    expect(JSON.parse(calls[0].init.body)).toEqual(relayPayload("deploy", true));
  });

  test("a forged or altered ticket, an unknown app or a bad token is refused", async () => {
    const e = await env();
    expect((await post(e, "/v1/register", { token: "zz", bundleId: "com.example.shipkey" })).data.error).toBe("token_invalid");
    expect((await post(e, "/v1/register", { token: "ab".repeat(32), bundleId: "com.other" })).data.error).toBe("app_not_served");
    const { data } = await post(e, "/v1/register", { token: "ab".repeat(32), bundleId: "com.example.shipkey" });
    const altered = data.ticket.slice(0, -2) + (data.ticket.endsWith("A") ? "BB" : "AA");
    expect((await post(e, "/v1/push", { ticket: altered, kind: "grant", collapse: "x" })).status).toBe(410);
    expect((await post(await env(), "/v1/push", { ticket: data.ticket, kind: "grant", collapse: "x" })).status).toBe(410);
    expect((await post(e, "/v1/push", { ticket: data.ticket, kind: "other", collapse: "x" })).status).toBe(400);
  });

  test("a token Apple no longer knows ends the ticket", async () => {
    const e = await env();
    const { data } = await post(e, "/v1/register", { token: "cd".repeat(32), bundleId: "com.example.shipkey" });
    globalThis.fetch = (async () => new Response(JSON.stringify({ reason: "Unregistered" }), { status: 410 })) as unknown as typeof fetch;
    expect((await post(e, "/v1/push", { ticket: data.ticket, kind: "grant", collapse: "x" })).status).toBe(410);
  });

  test("answers 503 until it has its keys", async () => {
    expect((await post({}, "/v1/push", {})).status).toBe(503);
  });
});
