import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import worker, { type Env } from "../src/index";
import { openTicket, sealTicket } from "../src/mcp";
import { ed25519Pkcs8, type Passkey, passkey, sqliteD1 } from "./helpers";

const RP = "keys.test";
const ORIGIN = "https://keys.test";
const SEND = { mode: "standing", description: "Send mail from the product domains", effect: "Sends mail as hello@", tier: "yellow", tokenHours: 12, renewDays: 7, jwt: { audiences: ["mail.test"] } };
const ZONE = { mode: "once", tokenHours: 2, renewDays: 1, jwt: { audiences: ["dns.test"] } };
const MANIFEST = {
  tokenHours: 12,
  renewDays: 7,
  gateway: { providers: ["openai"] },
  capabilities: { "email-send": SEND, "zone.write": ZONE },
  profiles: { browser: { tokenHours: 2, renewDays: 7, gateway: { providers: ["openai"] } } }
};

let signing: { pem: string; x: string };
let approver: Passkey;
let db: ReturnType<typeof sqliteD1>;

beforeAll(async () => {
  signing = await ed25519Pkcs8();
  approver = await passkey("ES256", RP, ORIGIN);
});

beforeEach(() => {
  db = sqliteD1();
});

afterEach(() => {});

const env = (over: Partial<Env> = {}): Env => ({
  DB: db,
  GRANT_MANIFEST: MANIFEST,
  APPROVERS: JSON.stringify([{ id: approver.id, name: "owner", publicKey: approver.publicKey }]),
  RP_ID: RP,
  RP_NAME: "Test keys",
  ISSUER_URL: "https://keys.test/cloud",
  BASE_PATH: "/cloud",
  GRANT_SIGNING_KEY: signing.pem,
  ...over
});

async function http(method: string, path: string, opts: { body?: unknown; headers?: Record<string, string>; raw?: string } = {}) {
  const res = await worker.fetch(new Request(`https://keys.test/cloud${path}`, {
    method,
    headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.7", ...(opts.headers ?? {}) },
    body: opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body))
  }), env());
  const text = await res.text();
  let data: any = text;
  try { data = JSON.parse(text); } catch { /* text */ }
  return { status: res.status, data, text };
}

let nextId = 1;
async function rpc(method: string, params: unknown = {}, headers: Record<string, string> = {}) {
  const res = await http("POST", "/mcp", { body: { jsonrpc: "2.0", id: nextId++, method, params }, headers: { accept: "application/json, text/event-stream", ...headers } });
  expect(res.status).toBe(200);
  return res;
}

async function tool(name: string, args: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const res = await rpc("tools/call", { name, arguments: args }, headers);
  return { ...res.data.result, raw: res.text };
}

async function approve(id: string, code: string) {
  const options = await http("POST", `/grants/${id}/approve/options`, { body: { code } });
  expect(options.status).toBe(200);
  const credential = await approver.sign(options.data.publicKey.challenge);
  return http("POST", `/grants/${id}/approve`, { body: { code, credential } });
}

// A new environment asks through MCP and the owner approves it: its key, as the approval page shows it to the owner.
async function approvedEnv(name = "codex-cloud") {
  const asked = await tool("request_grant", { why: "Run the test suite against the model API", env: name });
  const done = await approve(asked.structuredContent.requestId, asked.structuredContent.checkCode);
  expect(done.status).toBe(200);
  return { asked, envKey: done.data.envKeyValue as string };
}

describe("mcp transport", () => {
  test("initialize, tools/list, notifications and ping", async () => {
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(init.data.result).toMatchObject({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "shipkey" } });
    expect(init.data.result.instructions).toContain("never return a credential");
    const unknownVersion = await rpc("initialize", { protocolVersion: "1999-01-01" });
    expect(unknownVersion.data.result.protocolVersion).toBe("2025-06-18");

    const note = await http("POST", "/mcp", { body: { jsonrpc: "2.0", method: "notifications/initialized" } });
    expect(note.status).toBe(202);
    expect((await rpc("ping")).data.result).toEqual({});

    const list = await rpc("tools/list");
    const tools = list.data.result.tools;
    expect(tools.map((t: any) => t.name).sort()).toEqual(["add_reason", "check_deploy", "get_deployment", "get_status", "list_capabilities", "request_capability", "request_grant", "wait_for_approval"]);
    for (const t of tools) {
      expect(t.inputSchema.type).toBe("object");
      expect(t.annotations).toMatchObject({ destructiveHint: t.name === "add_reason", openWorldHint: false });
      expect(typeof t.annotations.readOnlyHint).toBe("boolean");
    }
    // add_reason only changes the text beside a waiting request: it says so, and calling it twice changes nothing more.
    const addReason = tools.find((t: any) => t.name === "add_reason");
    expect(addReason.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
    expect(addReason.description).toContain("approves, grants, revokes and deletes nothing");
    expect((await rpc("nope/nope")).data.error.code).toBe(-32601);
  });

  test("no stream, no other site's pages, no broken JSON", async () => {
    expect((await http("GET", "/mcp")).status).toBe(405);
    expect((await http("DELETE", "/mcp")).status).toBe(405);
    const foreign = await http("POST", "/mcp", { body: { jsonrpc: "2.0", id: 1, method: "ping" }, headers: { origin: "https://evil.test" } });
    expect(foreign.status).toBe(403);
    const own = await http("POST", "/mcp", { body: { jsonrpc: "2.0", id: 1, method: "ping" }, headers: { origin: ORIGIN } });
    expect(own.status).toBe(200);
    const broken = await http("POST", "/mcp", { raw: "{nope" });
    expect(broken.status).toBe(400);
    expect(broken.data.error.code).toBe(-32700);
    const batch = await http("POST", "/mcp", { body: [{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", method: "notifications/initialized" }] });
    expect(batch.data).toEqual([{ jsonrpc: "2.0", id: 1, result: {} }]);
  });
});

describe("mcp tools", () => {
  test("get_deployment says where the person approves", async () => {
    const res = await tool("get_deployment");
    expect(res.isError).toBe(false);
    expect(res.structuredContent).toMatchObject({ name: "Test keys", approvalPage: "https://keys.test/cloud", deployApprovals: false });
  });

  test("a new environment's grant: a check code and a link for the person, a ticket for the agent, never a credential", async () => {
    const asked = await tool("request_grant", { why: "Run the test suite against the model API", env: "codex-cloud" });
    expect(asked.isError).toBe(false);
    const out = asked.structuredContent;
    expect(out).toMatchObject({ state: "pending", env: "codex-cloud" });
    expect(out.checkCode).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(out.approvalLink).toBe(`https://keys.test/cloud#${out.checkCode}`);
    expect(out.ticket).toStartWith("skt1.");
    expect(asked.content[0].text).toContain(out.checkCode);
    // The claim stays sealed in the ticket: the answer has no claim, and the ticket is not one.
    expect(asked.raw).not.toMatch(/"claim"/);
    const row = db.sqlite.query("SELECT claim_hash, why, note FROM grants WHERE id = ?").get(out.requestId) as any;
    expect(row.why).toBe("Run the test suite against the model API");
    const opened = await openTicket(signing.pem, out.ticket);
    expect(opened.id).toBe(out.requestId);
    expect((await http("GET", `/grants/${out.requestId}`, { headers: { "x-grant-claim": out.ticket } })).status).toBe(403);

    const waiting = await tool("wait_for_approval", { ticket: out.ticket, seconds: 0 });
    expect(waiting.structuredContent).toMatchObject({ state: "pending", checkCode: out.checkCode });

    const why = await tool("add_reason", { ticket: out.ticket, why: "Run the integration tests for the release" });
    expect(why.structuredContent.why).toBe("Run the integration tests for the release");

    const done = await approve(out.requestId, out.checkCode);
    expect(done.data.envKeyValue).toStartWith("cek_");
    const decided = await tool("wait_for_approval", { ticket: out.ticket, seconds: 5 });
    expect(decided.structuredContent).toMatchObject({ state: "approved", env: "codex-cloud" });
    expect(decided.content[0].text).toContain("shipkey-agent ensure");
    expect(decided.raw).not.toContain(done.data.envKeyValue);
    // Asked again with the same ticket (an answer lost on the way): still approved.
    expect((await tool("wait_for_approval", { ticket: out.ticket, seconds: 0 })).structuredContent.state).toBe("approved");
    // Nobody collects it: ended, so it does not count as a live grant. The environment's approval stays.
    expect((db.sqlite.query("SELECT status, ended_by FROM grants WHERE id = ?").get(out.requestId) as any)).toEqual({ status: "lapsed", ended_by: "not-collected" });
    const status = await tool("get_status", {}, { "x-cloud-env-key": done.data.envKeyValue });
    expect(status.structuredContent).toMatchObject({ env: "codex-cloud", provedWith: "env-key", liveGrants: 0, approval: { renewsWithoutOwner: true } });
  });

  test("an environment whose approval holds asks nothing", async () => {
    const { envKey } = await approvedEnv();
    const before = (db.sqlite.query("SELECT COUNT(*) AS n FROM grants").get() as any).n;
    const again = await tool("request_grant", { why: "Another run" }, { "x-cloud-env-key": envKey });
    expect(again.structuredContent).toMatchObject({ state: "approved", env: "codex-cloud" });
    expect((db.sqlite.query("SELECT COUNT(*) AS n FROM grants").get() as any).n).toBe(before);
    // A host that sends secrets only as a bearer token (Codex plugins) sends the environment key that way.
    const bearer = await tool("get_status", {}, { authorization: `Bearer ${envKey}` });
    expect(bearer.structuredContent).toMatchObject({ env: "codex-cloud", provedWith: "env-key" });
  });

  test("a live grant token asking for another profile stays its environment", async () => {
    const { envKey } = await approvedEnv("token-env");
    const asked = await http("POST", "/grants", { body: { env: "token-env" }, headers: { "x-cloud-env-key": envKey } });
    const got = await http("GET", `/grants/${asked.data.id}`, { headers: { "x-grant-claim": asked.data.claim } });
    expect(got.data.token).toBeTruthy();
    const other = await tool("request_grant", { why: "Drive the browser for the login test", profile: "browser" }, { "x-cloud-grant-token": got.data.token });
    expect(other.structuredContent).toMatchObject({ state: "pending", env: "token-env" });
    const row = db.sqlite.query("SELECT anonymous, profile FROM grants WHERE id = ?").get(other.structuredContent.requestId) as any;
    expect(row).toEqual({ anonymous: 0, profile: "browser" });
  });

  test("a reason is required, and the issuer's refusals are tool errors", async () => {
    const none = await tool("request_grant", { env: "x" });
    expect(none.isError).toBe(true);
    expect(none.structuredContent.error).toBe("why_required");
    const forged = await tool("wait_for_approval", { ticket: await sealTicket("another issuer's key", "cg-aaaaaaaaaaaaaaaaaaaa", "x") });
    expect(forged.structuredContent.error).toBe("ticket_invalid");
    expect((await tool("wait_for_approval", { ticket: "cg-123" })).structuredContent.error).toBe("ticket_invalid");
  });

  test("capabilities: listed and asked for only by a known environment; a standing one once, a once one through the script", async () => {
    expect((await tool("list_capabilities")).structuredContent.error).toBe("environment_unknown");
    expect((await tool("request_capability", { capability: "email-send", why: "Send the digest" })).structuredContent.error).toBe("environment_unknown");
    const { envKey } = await approvedEnv();
    const auth = { "x-cloud-env-key": envKey };
    const listed = await tool("list_capabilities", {}, auth);
    expect(listed.structuredContent.capabilities).toEqual([
      { name: "email-send", mode: "standing", tier: "yellow", description: "Send mail from the product domains", effect: "Sends mail as hello@", worst: "", held: false },
      { name: "zone.write", mode: "once", tier: "red", description: "", effect: "", worst: "", held: false }
    ]);
    expect((await tool("request_capability", { capability: "nope", why: "x" }, auth)).structuredContent.error).toBe("unknown_capability");
    expect((await tool("request_capability", { capability: "zone.write", why: "Add a DNS record" }, auth)).structuredContent.error).toBe("capability_once");

    const asked = await tool("request_capability", { capability: "email-send", why: "Send the weekly digest" }, auth);
    expect(asked.structuredContent).toMatchObject({ state: "pending", env: "codex-cloud" });
    expect(asked.content[0].text).toContain("Sends mail as hello@");
    await approve(asked.structuredContent.requestId, asked.structuredContent.checkCode);
    const decided = await tool("wait_for_approval", { ticket: asked.structuredContent.ticket, seconds: 1 });
    expect(decided.structuredContent).toMatchObject({ state: "approved", capability: "email-send" });
    const held = await tool("request_capability", { capability: "email-send", why: "Send the weekly digest" }, auth);
    expect(held.structuredContent).toMatchObject({ state: "held", capability: "email-send" });
    expect((await tool("get_status", {}, auth)).structuredContent.capabilities.held).toEqual(["email-send"]);
  });

  test("check_deploy reads a deploy approval's state from its link", async () => {
    const res = await tool("check_deploy", { link: "Waiting for a passkey approval: https://keys.test/cloud/deploy#ca-0123456789abcdef01234567" });
    expect(res.isError).toBe(true);
    expect(res.structuredContent.error).toMatch(/not_found/);
    expect((await tool("check_deploy", { link: "nothing here" })).structuredContent.error).toBe("deploy_id_required");
  });
});
