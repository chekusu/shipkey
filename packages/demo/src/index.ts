// The shipkey demo issuer: what the approval app (shipkey for iOS) talks to when someone wants to see it work
// without a shipkey deployment of their own, e.g. a TestFlight tester or App Review.
//
// It speaks the issuer's app-facing API (packages/issuer/README.md, "A native app") with made-up requests:
//   - anyone pairs a device, with no approver's passkey;
//   - each paired device gets its own waiting grant request and deploy approval, and new ones after it decided;
//   - approving or rejecting takes any credential and changes only that made-up request.
// It has no signing key, no approvers, no secrets and no upstream: nothing it answers is a credential. Every
// ".../options" answer says "demo": true, which is how the app knows not to ask for a passkey.
//
// A device's requests to /app/* are signed with its key exactly as a real issuer expects, and checked here, so one
// tester's demo is not another's.

import { handleDemoMcp } from "./mcp";

export interface Env {
  DEMO: KVNamespace;
  DEMO_NAME?: string;
  RATE_LIMITER?: { limit(options: { key: string }): Promise<{ success: boolean }> };
}

const TTL_SECONDS = 14 * 24 * 3600;         // a device nobody opens is forgotten
const REFILL_MS = 45_000;                   // after everything was decided, new requests appear this much later
const MAX_BODY = 16 * 1024;
const MAX_HISTORY = 12;

interface DemoGrant {
  id: string;
  code: string;
  scenario: number;
  status: "pending" | "issued" | "rejected";
  createdAt: string;
  decidedAt?: string;
}

interface DemoDeploy {
  id: string;
  scenario: number;
  status: "pending" | "approved" | "rejected";
  createdAt: string;
  decidedAt?: string;
}

interface Device {
  id: string;
  name: string;
  publicKey: string;                        // SPKI, base64url
  createdAt: string;
  lastSeenAt: string | null;
  round: number;
  grants: DemoGrant[];
  deploys: DemoDeploy[];
}

// What the made-up agents ask for. A grant's manifest is the real manifest format (packages/issuer, "The manifest").
const GRANTS = [
  {
    env: "claude-8qdnakme", note: "Nightly build agent", why: "Deploy web to Cloudflare", from: "Tokyo, JP",
    manifest: {
      version: 1, tokenHours: 12, renewDays: 30,
      read: { keys: { web: ["STRIPE_KEY", "DATABASE_URL"] } },
      cloudflare: [{ scope: "account", permissions: ["Workers Scripts Write", "D1 Write"] }],
      gateway: { providers: ["anthropic", "openai"] },
      seal: { names: ["browser"] }
    }
  },
  {
    env: "codex-3f9a1c2e", note: "Refactoring session", why: "Run the evaluation suite", from: "Frankfurt, DE",
    manifest: { version: 1, tokenHours: 4, renewDays: 7, gateway: { providers: ["openai", "gemini"] } }
  },
  {
    env: "gemini-77b0e1", note: "Docs agent", why: "Publish the docs site", from: "Oregon, US",
    manifest: {
      version: 1, tokenHours: 2, renewDays: 7,
      read: { keys: { docs: ["ALGOLIA_KEY"] } },
      cloudflare: [{ scope: "account", permissions: ["Pages Write"] }]
    }
  }
];

const DEPLOYS = [
  { rule: "site-production", repository: "example/site", sha: "3f9a1c20b7d84e6f9a0b1c2d3e4f5a6b7c8d9e0f", previousSha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678", runId: "1024", actor: "octocat", permissions: ["Workers Scripts Write"] },
  { rule: "api-production", repository: "example/api", sha: "9c8b7a6f5e4d3c2b1a09f8e7d6c5b4a392817060", previousSha: "0f1e2d3c4b5a69788796a5b4c3d2e1f001122334", runId: "2048", actor: "hubot", permissions: ["Workers Scripts Write", "D1 Write"] }
];

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export function b64urlEncode(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new HttpError(400, "bad_encoding", "Not base64url");
  const raw = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

const hex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const random = (n: number): Uint8Array => crypto.getRandomValues(new Uint8Array(n));

async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", data));
}

// The app's device id: "dv-" and the first 20 hex digits of the key's SHA-256 (packages/issuer/src/devices.ts).
export async function deviceIdOf(spki: Uint8Array): Promise<string> {
  return "dv-" + hex(await sha256(spki)).slice(0, 20);
}

// An ECDSA signature as DER (what the phone's Secure Enclave gives) to the r||s WebCrypto verifies.
export function derToRaw(der: Uint8Array): Uint8Array {
  const fail = () => new HttpError(401, "device_unauthorized", "The signature is not valid");
  let at = 0;
  if (der[at++] !== 0x30) throw fail();
  if (der[at] & 0x80) at += (der[at] & 0x7f) + 1; else at += 1;
  const out = new Uint8Array(64);
  for (const offset of [0, 32]) {
    if (der[at++] !== 0x02) throw fail();
    const length = der[at++];
    if (length === undefined || length > 33 || at + length > der.length) throw fail();
    let part = der.subarray(at, at + length);
    at += length;
    while (part.length > 32 && part[0] === 0) part = part.subarray(1);
    if (part.length > 32) throw fail();
    out.set(part, offset + 32 - part.length);
  }
  return out;
}

const CODE_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function checkCode(): string {
  const letters = Array.from(random(8), (b) => CODE_LETTERS[b % CODE_LETTERS.length]).join("");
  return letters.slice(0, 4) + "-" + letters.slice(4);
}

function seed(device: Device, now: Date): string[] {
  const at = now.toISOString();
  const grant: DemoGrant = { id: "g-" + hex(random(10)), code: checkCode(), scenario: device.round % GRANTS.length, status: "pending", createdAt: at };
  const deploy: DemoDeploy = { id: "ca-" + hex(random(12)), scenario: device.round % DEPLOYS.length, status: "pending", createdAt: at };
  device.round += 1;
  device.grants = [...device.grants, grant].slice(-MAX_HISTORY);
  device.deploys = [...device.deploys, deploy].slice(-MAX_HISTORY);
  return [`g:${grant.id}`, `c:${grant.code}`, `a:${deploy.id}`];
}

function grantView(grant: DemoGrant) {
  const scenario = GRANTS[grant.scenario];
  return {
    id: grant.id, env: scenario.env, profile: "agent", enrolled: false, anonymous: false, requestedEnv: scenario.env,
    status: grant.status, note: scenario.note, why: scenario.why, account: "dev@example.com", requestedFrom: scenario.from,
    createdAt: grant.createdAt, manifest: scenario.manifest, manifestCurrent: true
  };
}

function deployView(deploy: DemoDeploy) {
  const scenario = DEPLOYS[deploy.scenario];
  return {
    id: deploy.id, status: deploy.status, rule: scenario.rule, ruleCurrent: true, repository: scenario.repository,
    ref: "refs/heads/main", sha: scenario.sha, previousSha: scenario.previousSha, workflow: ".github/workflows/deploy.yml",
    runId: scenario.runId, actor: scenario.actor, createdAt: deploy.createdAt, expiresAt: null, minutes: 30,
    cloudflare: [{ scope: "worker", workers: ["00000000aaaa"], permissions: scenario.permissions }]
  };
}

function deviceView(device: Device, current: boolean) {
  return { id: device.id, name: device.name, pairedBy: "demo", createdAt: device.createdAt, lastSeenAt: device.lastSeenAt, push: false, current };
}

class Demo {
  constructor(private readonly env: Env, private readonly origin: string, private readonly now: Date) {}

  private get host(): string { return new URL(this.origin).host; }

  private async load(id: string): Promise<Device | null> {
    return (await this.env.DEMO.get(`d:${id}`, "json")) as Device | null;
  }

  private async save(device: Device, index: string[] = []): Promise<void> {
    const options = { expirationTtl: TTL_SECONDS };
    await this.env.DEMO.put(`d:${device.id}`, JSON.stringify(device), options);
    await Promise.all(index.map((key) => this.env.DEMO.put(key, device.id, options)));
  }

  private async owner(key: string): Promise<Device> {
    const id = await this.env.DEMO.get(key);
    const device = id ? await this.load(id) : null;
    if (!device) throw new HttpError(404, "not_found", "No such request in this demo. It may have lapsed: pair again.");
    return device;
  }

  // "demo": true is the whole point: the app signs nothing for it and asks for no passkey.
  options() {
    return { demo: true, publicKey: { challenge: b64urlEncode(random(32)), rpId: this.host, timeout: 120000, userVerification: "required", allowCredentials: [] } };
  }

  wellKnown() {
    return {
      version: 1, demo: true, name: this.env.DEMO_NAME || "Shipkey demo", rpId: this.host, origin: this.origin, issuer: this.origin,
      api: this.origin, gatewayAudience: null, deployApprovals: true, apps: [], provisioner: null
    };
  }

  async pair(body: Record<string, unknown>) {
    const publicKey = typeof body.publicKey === "string" ? body.publicKey : "";
    const name = (typeof body.name === "string" ? body.name : "").trim().slice(0, 64) || "iPhone";
    let spki: Uint8Array;
    try {
      spki = b64urlDecode(publicKey);
      await crypto.subtle.importKey("spki", spki, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    } catch {
      throw new HttpError(400, "device_key_invalid", "The device key must be a P-256 public key (SPKI, base64url)");
    }
    const id = await deviceIdOf(spki);
    const at = this.now.toISOString();
    const device: Device = (await this.load(id)) ?? { id, name, publicKey, createdAt: at, lastSeenAt: null, round: 0, grants: [], deploys: [] };
    device.name = name;
    const index = device.grants.some((g) => g.status === "pending") || device.deploys.some((d) => d.status === "pending") ? [] : seed(device, this.now);
    await this.save(device, index);
    return { device: deviceView(device, true) };
  }

  // The device behind a signed /app/* request (packages/issuer/README.md, "Paired devices").
  async authenticate(request: Request, path: string, body: Uint8Array): Promise<Device> {
    const refuse = () => new HttpError(401, "device_unauthorized", "This device is not paired with the demo");
    const id = request.headers.get("x-shipkey-device") ?? "";
    const time = request.headers.get("x-shipkey-time") ?? "";
    const signature = request.headers.get("x-shipkey-signature") ?? "";
    if (!/^dv-[0-9a-f]{20}$/.test(id) || !/^[0-9]{1,16}$/.test(time) || !signature) throw refuse();
    if (Math.abs(this.now.getTime() - Number(time)) > 5 * 60_000) throw new HttpError(401, "device_clock", "The device's clock is too far off");
    const device = await this.load(id);
    if (!device) throw refuse();
    const message = new TextEncoder().encode(`shipkey-app:v1\n${request.method}\n${path}\n${time}\n${b64urlEncode(await sha256(body))}`);
    let valid = false;
    try {
      const key = await crypto.subtle.importKey("spki", b64urlDecode(device.publicKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
      valid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, derToRaw(b64urlDecode(signature)), message);
    } catch {
      valid = false;
    }
    if (!valid) throw refuse();
    return device;
  }

  async inbox(device: Device) {
    device.lastSeenAt = this.now.toISOString();
    const waiting = device.grants.some((g) => g.status === "pending") || device.deploys.some((d) => d.status === "pending");
    const decided = [...device.grants, ...device.deploys].map((item) => Date.parse(item.decidedAt ?? "") || 0);
    const index = !waiting && this.now.getTime() - Math.max(0, ...decided) >= REFILL_MS ? seed(device, this.now) : [];
    await this.save(device, index);
    return {
      device: deviceView(device, true),
      pushConfigured: false,
      grants: device.grants.filter((g) => g.status === "pending").map((grant) => {
        const view = grantView(grant);
        return { id: view.id, env: view.env, note: view.note, why: view.why, code: grant.code, profile: view.profile, enrolled: view.enrolled, requestedFrom: view.requestedFrom, createdAt: view.createdAt };
      }),
      deploys: device.deploys.filter((d) => d.status === "pending").map((deploy) => {
        const view = deployView(deploy);
        return { id: view.id, rule: view.rule, repository: view.repository, ref: view.ref, sha: view.sha, workflow: view.workflow, runId: view.runId, actor: view.actor, createdAt: view.createdAt, expiresAt: null };
      }),
      devices: [deviceView(device, true)]
    };
  }

  async unpair(device: Device) {
    await this.env.DEMO.delete(`d:${device.id}`);
    return {};
  }

  async find(code: string) {
    const device = await this.owner(`c:${code}`);
    const grant = device.grants.find((g) => g.code === code);
    if (!grant) throw new HttpError(404, "not_found", "No such request in this demo");
    return grantView(grant);
  }

  async decideGrant(id: string, approve: boolean) {
    const device = await this.owner(`g:${id}`);
    const grant = device.grants.find((g) => g.id === id);
    if (!grant) throw new HttpError(404, "not_found", "No such request in this demo");
    if (grant.status !== "pending") throw new HttpError(409, "already_decided", "This request was decided already");
    grant.status = approve ? "issued" : "rejected";
    grant.decidedAt = this.now.toISOString();
    await this.save(device);
    return grantView(grant);
  }

  async deploy(id: string) {
    const device = await this.owner(`a:${id}`);
    const deploy = device.deploys.find((d) => d.id === id);
    if (!deploy) throw new HttpError(404, "not_found", "No such deploy approval in this demo");
    return { device, deploy };
  }

  async decideDeploy(id: string, approve: boolean) {
    const { device, deploy } = await this.deploy(id);
    if (deploy.status !== "pending") throw new HttpError(409, "already_decided", "This deploy was decided already");
    deploy.status = approve ? "approved" : "rejected";
    deploy.decidedAt = this.now.toISOString();
    await this.save(device);
    return deployView(deploy);
  }

  // The agents holding credentials: the same made-up three for everyone. Revoking one changes nothing.
  list() {
    const expiresAt = new Date(this.now.getTime() + 6 * 3600_000).toISOString();
    return { grants: GRANTS.map((scenario, i) => ({ id: `g-demo-${i + 1}`, env: scenario.env, status: "issued", expiresAt })) };
  }
}

function page(name: string): Response {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${name}</title>
<style>body{margin:0;background:#0a0a0a;color:#ebebeb;font:16px/1.5 -apple-system,system-ui,sans-serif}
main{max-width:34rem;margin:0 auto;padding:4rem 1.5rem}h1{font-size:1.6rem;margin:0 0 1rem}p{color:#a1a1aa}
code{font-family:ui-monospace,monospace;color:#00ff41}</style></head>
<body><main><p><code>shipkey demo</code></p><h1>${name}</h1>
<p>This is a demo gateway for the Shipkey approval app. Its requests are made up: nothing here is a credential, nothing is issued and nobody's passkey is asked for.</p>
<p>To try it, open the Shipkey app on your iPhone and choose the demo on its first screen, or paste this page's address into the app's scanner.</p>
<p>A real gateway is a shipkey issuer you deploy yourself.</p></main></body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300", "x-frame-options": "DENY", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" } });
}

export async function handle(request: Request, env: Env, now = new Date()): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const demo = new Demo(env, url.origin, now);
  const name = (env.DEMO_NAME || "Shipkey demo").replace(/[<>&"']/g, "");

  if (path === "/mcp") {
    // The issuer's MCP tools with made-up answers (mcp.ts).
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
    const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
    if (env.RATE_LIMITER && !(await env.RATE_LIMITER.limit({ key: `mcp:${ip}` })).success) throw new HttpError(429, "rate_limited", "Too many calls; try again in a minute");
    const text = await request.text();
    if (text.length > MAX_BODY) throw new HttpError(413, "too_large", "The request is too large");
    let message: unknown;
    try { message = JSON.parse(text); } catch { return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400); }
    return handleDemoMcp(request, url.origin, name, message);
  }
  if (request.method === "GET" || request.method === "HEAD") {
    if (path === "/.well-known/shipkey.json") return json(demo.wellKnown());
    if (path === "/" || path === "/pair" || path === "/deploy") return page(name);
    return json({ error: "not_found", message: "Nothing here" }, 404);
  }
  if (request.method !== "POST") return json({ error: "method_not_allowed", message: "POST or GET" }, 405);

  const raw = new Uint8Array(await request.arrayBuffer());
  if (raw.length > MAX_BODY) throw new HttpError(413, "too_large", "The request is too large");
  let body: Record<string, unknown> = {};
  if (raw.length) {
    try {
      const parsed = JSON.parse(new TextDecoder().decode(raw));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed;
    } catch {
      throw new HttpError(400, "bad_json", "The body is not JSON");
    }
  }

  if (path === "/devices/pair/options") return json(demo.options());
  if (path === "/devices/pair") {
    const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
    if (env.RATE_LIMITER && !(await env.RATE_LIMITER.limit({ key: `pair:${ip}` })).success) throw new HttpError(429, "rate_limited", "Too many pairings; try again in a minute");
    return json(await demo.pair(body));
  }
  if (path === "/app/inbox") return json(await demo.inbox(await demo.authenticate(request, url.pathname, raw)));
  if (path === "/app/unpair") return json(await demo.unpair(await demo.authenticate(request, url.pathname, raw)));

  if (path === "/approvals/find") {
    const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
    const dashed = /^[A-Z0-9]{8}$/.test(code) ? code.slice(0, 4) + "-" + code.slice(4) : code;
    return json(await demo.find(dashed));
  }
  let match = path.match(/^\/grants\/([A-Za-z0-9_-]{1,128})\/(approve|reject|revoke)(\/options)?$/);
  if (match) {
    if (match[3]) return json(demo.options());
    if (match[2] === "revoke") return json({});
    return json(await demo.decideGrant(match[1], match[2] === "approve"));
  }
  match = path.match(/^\/ci\/approvals\/([A-Za-z0-9_-]{1,128})(?:\/(approve|reject)(\/options)?)?$/);
  if (match) {
    if (!match[2]) return json(deployView((await demo.deploy(match[1])).deploy));
    if (match[3]) return json(demo.options());
    return json(await demo.decideDeploy(match[1], match[2] === "approve"));
  }
  if (path === "/admin/list/options") return json(demo.options());
  if (path === "/admin/list") return json(demo.list());
  match = path.match(/^\/devices\/([A-Za-z0-9_-]{1,128})\/remove(\/options)?$/);
  if (match) return json(match[2] ? demo.options() : {});

  return json({ error: "not_found", message: "The demo does not answer this" }, 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await handle(request, env);
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.code, message: error.message }, error.status);
      console.log(JSON.stringify({ event: "demo_error", message: String(error) }));
      return json({ error: "internal", message: "The demo failed" }, 500);
    }
  }
};
