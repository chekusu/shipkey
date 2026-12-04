import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import worker, { type Env } from "../src/index";
import { resetRevocations } from "../src/revocations";
import { b64urlEncode, signGrantToken, type GrantClaims } from "../src/token";
import { relay, runtime, type Socket } from "../src/websocket";

class FakeSocket implements Socket {
  accepted = false;
  sent: unknown[] = [];
  closed: { code?: number; reason?: string } | null = null;
  peer: FakeSocket | null = null;
  private listeners: Record<string, ((event: any) => void)[]> = {};
  accept() { this.accepted = true; }
  send(data: any) { if (this.closed) throw new Error("closed"); this.sent.push(data); }
  close(code?: number, reason?: string) { if (this.closed) throw new Error("closed"); this.closed = { code, reason }; }
  addEventListener(type: string, listener: (event: any) => void) { (this.listeners[type] ??= []).push(listener); }
  emit(type: string, event: any = {}) { for (const listener of this.listeners[type] ?? []) listener(event); }
}

const original = { ...runtime };
let pairs: [FakeSocket, FakeSocket][] = [];
let timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
let responses: { client: Socket; protocol: string | null }[] = [];
let upstreams: FakeSocket[] = [];
let calls: { url: string; init: RequestInit }[] = [];
let logs: string[] = [];
const realFetch = globalThis.fetch;
const realLog = console.log;
let privateKey: CryptoKey;
let publicKey: string;

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  privateKey = pair.privateKey;
  publicKey = b64urlEncode(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
});

beforeEach(() => {
  pairs = []; timers = []; responses = []; upstreams = []; calls = []; logs = [];
  revokedNow = ["cg-revoked00000001"]; issuerUp = true;
  resetRevocations();
  runtime.available = () => true;
  runtime.pair = () => { const p: [FakeSocket, FakeSocket] = [new FakeSocket(), new FakeSocket()]; pairs.push(p); return p; };
  runtime.respond = (client, protocol) => { responses.push({ client, protocol }); return new Response(null, { status: 200, headers: { "x-test-upgraded": "1" } }); };
  runtime.setTimer = (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; };
  runtime.clearTimer = (t) => { (t as { cleared: boolean }).cleared = true; };
  console.log = (line: string) => { logs.push(String(line)); };
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url === "https://issuer.test/revoked") {
      if (!issuerUp) throw new Error("down");
      return new Response(JSON.stringify({ revoked: revokedNow }));
    }
    calls.push({ url, init });
    const socket = new FakeSocket();
    upstreams.push(socket);
    const res = new Response(null, { status: 200, headers: { "sec-websocket-protocol": "realtime" } });
    Object.defineProperty(res, "webSocket", { value: socket });
    return res;
  }) as typeof fetch;
});

afterEach(() => {
  Object.assign(runtime, original);
  globalThis.fetch = realFetch;
  console.log = realLog;
});

let revokedNow: string[] = ["cg-revoked00000001"];
let issuerUp = true;
const env = (): Env => ({ GRANT_PUBLIC_KEYS: JSON.stringify([publicKey]), REVOCATION_URL: "https://issuer.test/revoked", OPENAI_API_KEY: "sk-real-openai", ELEVENLABS_API_KEY: "real-eleven" });
const token = (over: Partial<GrantClaims> = {}) => signGrantToken({
  v: 1, gid: "cg-test0000000001", env: "my-agent", exp: Math.floor(Date.now() / 1000) + 600, p: ["openai", "elevenlabs"], ...over
}, privateKey);
const upgrade = (path: string, headers: Record<string, string>, host = "gw.test") =>
  worker.fetch(new Request(`https://${host}${path}`, { headers: { upgrade: "websocket", "sec-websocket-key": "abc==", "sec-websocket-version": "13", ...headers } }), env());

describe("WebSocket", () => {
  test("the handshake is checked like any request, then relayed with the real key", async () => {
    const res = await upgrade("/openai/v1/realtime?model=gpt-realtime", { authorization: `Bearer ${await token()}` });
    expect(res.headers.get("x-test-upgraded")).toBe("1");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.openai.com/v1/realtime?model=gpt-realtime");
    const sent = new Headers(calls[0].init.headers);
    expect(sent.get("authorization")).toBe("Bearer sk-real-openai");
    expect(sent.get("upgrade")).toBe("websocket");
    expect(sent.get("sec-websocket-key")).toBeNull();
    expect(responses[0].protocol).toBe("realtime");

    const [, server] = pairs[0];
    const upstream = upstreams[0];
    expect(server.accepted && upstream.accepted).toBe(true);
    server.emit("message", { data: "hello" });
    upstream.emit("message", { data: "hi" });
    upstream.emit("message", { data: new Uint8Array([1]) });
    expect(upstream.sent).toEqual(["hello"]);
    expect(server.sent).toEqual(["hi", new Uint8Array([1])]);
    server.emit("close", { code: 1000, reason: "bye" });
    expect(upstream.closed).toEqual({ code: 1000, reason: "bye" });
    expect(timers[0].cleared).toBe(true);
    const line = JSON.parse(logs.find((l) => l.includes("websocket"))!);
    expect(line.websocket).toMatchObject({ closedBy: "agent", code: 1000, toProvider: 1, toAgent: 2 });
    expect(logs.join("\n")).not.toContain("sk-real-openai");
  });

  test("a browser's token in the subprotocol is accepted and never passed on", async () => {
    const t = await token();
    await upgrade("/openai/v1/realtime", { "sec-websocket-protocol": `realtime, openai-insecure-api-key.${t}, openai-beta.realtime-v1` });
    expect(calls).toHaveLength(1);
    const sent = new Headers(calls[0].init.headers);
    expect(sent.get("sec-websocket-protocol")).toBe("realtime, openai-beta.realtime-v1");
    expect(sent.get("authorization")).toBe("Bearer sk-real-openai");
    expect(JSON.stringify(calls[0])).not.toContain(t);
  });

  test("a provider without protocolToken does not read the subprotocol", async () => {
    const res = await upgrade("/elevenlabs/v1/text-to-speech/v/stream-input", { "sec-websocket-protocol": `openai-insecure-api-key.${await token()}` });
    expect(res.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  test("missing, expired and revoked tokens get no connection", async () => {
    expect((await upgrade("/openai/v1/realtime", {})).status).toBe(401);
    expect((await upgrade("/openai/v1/realtime", { authorization: `Bearer ${await token({ exp: 1 })}` })).status).toBe(401);
    expect((await upgrade("/openai/v1/realtime", { authorization: `Bearer ${await token({ gid: "cg-revoked00000001" })}` })).status).toBe(401);
    expect((await upgrade("/openai/v1/realtime", { authorization: `Bearer ${await token({ p: ["elevenlabs"] })}` })).status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  test("the connection closes when the token expires", async () => {
    const exp = Math.floor(Date.now() / 1000) + 100;
    await upgrade("/openai/v1/realtime", { authorization: `Bearer ${await token({ exp })}` });
    expect(timers[0].ms).toBeGreaterThan(90_000);
    expect(timers[0].ms).toBeLessThanOrEqual(100_000);
    const realNow = Date.now;
    Date.now = () => exp * 1000 + 1;
    try { timers[0].fn(); } finally { Date.now = realNow; }
    expect(pairs[0][1].closed).toEqual({ code: 1008, reason: "grant token expired" });
    expect(upstreams[0].closed).toEqual({ code: 1008, reason: "grant token expired" });
    expect(JSON.parse(logs.find((l) => l.includes("websocket"))!).websocket.closedBy).toBe("expiry");
  });

  test("an open connection is checked against the revocation list and closes once its grant is revoked", async () => {
    await upgrade("/openai/v1/realtime", { authorization: `Bearer ${await token({ exp: Math.floor(Date.now() / 1000) + 3600 })}` });
    // Every two minutes by default, not the hour the token has left.
    expect(timers[0].ms).toBe(120_000);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
    timers[0].fn();
    await settle();
    expect(pairs[0][1].closed).toBeNull();
    expect(timers).toHaveLength(2);
    revokedNow = ["cg-test0000000001"];
    resetRevocations();
    timers[1].fn();
    await settle();
    expect(pairs[0][1].closed).toEqual({ code: 1008, reason: "grant revoked" });
    expect(upstreams[0].closed).toEqual({ code: 1008, reason: "grant revoked" });
    expect(JSON.parse(logs.find((l) => l.includes("closedBy"))!).websocket.closedBy).toBe("revoked");
    expect(timers).toHaveLength(2);
  });

  test("a year-long token never asks for one timer longer than the runtime can hold", () => {
    const upstream = new FakeSocket();
    let now = 1_000_000;
    relay(upstream, { expiresAt: now + 365 * 86_400_000, now: () => now, protocol: null, log: () => {} });
    expect(timers[0].ms).toBe(2_000_000_000);
    now += 2_000_000_000;
    timers[0].fn();
    expect(upstream.closed).toBeNull();
    expect(timers[1].ms).toBe(2_000_000_000);
  });

  test("close codes a peer may not send are replaced", () => {
    const upstream = new FakeSocket();
    relay(upstream, { expiresAt: Date.now() + 60_000, now: Date.now, protocol: null, log: () => {} });
    upstream.emit("close", { code: 1006, reason: "x".repeat(300) });
    const closed = pairs[0][1].closed!;
    expect(closed.code).toBe(1011);
    expect(new TextEncoder().encode(closed.reason).length).toBeLessThanOrEqual(123);
  });
});

describe("Service Binding", () => {
  test("a call through a binding (any host, no client IP) is routed, checked and rate limited the same way", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      if (String(input) === "https://issuer.test/revoked") return new Response(JSON.stringify({ revoked: [] }));
      calls.push({ url: String(input), init });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const seen: string[] = [];
    const RATE_LIMITER = { limit: async ({ key }: { key: string }) => { seen.push(key); return { success: true }; } };
    const t = await token();
    const res = await worker.fetch(new Request("https://gateway.internal/openai/v1/chat/completions", {
      method: "POST", headers: { authorization: `Bearer ${t}`, "content-type": "application/json" }, body: "{}"
    }), { ...env(), RATE_LIMITER });
    expect(res.status).toBe(200);
    expect(calls[0].url).toBe("https://api.openai.com/v1/chat/completions");
    expect(seen).toEqual(["cg-test0000000001:openai"]);
    const refused = await worker.fetch(new Request("https://gateway.internal/openai/v1/models"), env());
    expect(refused.status).toBe(401);
  });
});
