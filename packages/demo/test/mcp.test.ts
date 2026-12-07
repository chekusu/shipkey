import { describe, expect, test } from "bun:test";
import { handle, type Env } from "../src/index";

const env = { DEMO: {} as KVNamespace, DEMO_NAME: "Example demo" } as Env;

async function rpc(method: string, params: unknown = {}, id: number | null = 1) {
  const res = await handle(new Request("https://demo.example.com/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify(id === null ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id, method, params })
  }), env);
  return { status: res.status, data: res.status === 202 ? null : await res.json() as any };
}

const tool = async (name: string, args: Record<string, unknown> = {}) => (await rpc("tools/call", { name, arguments: args })).data.result;

describe("demo mcp", () => {
  test("the issuer's tools, said to be a demo", async () => {
    const init = await rpc("initialize", { protocolVersion: "2025-06-18" });
    expect(init.data.result.serverInfo.name).toBe("shipkey");
    expect(init.data.result.instructions).toContain("Demo issuer");
    expect((await rpc("notifications/initialized", {}, null)).status).toBe(202);
    const names = (await rpc("tools/list")).data.result.tools.map((t: any) => t.name);
    expect(names).toContain("request_grant");
    expect(names.length).toBe(8);
    const res = await handle(new Request("https://demo.example.com/mcp"), env);
    expect(res.status).toBe(405);
  });

  test("a made-up request reads as approved after a while", async () => {
    expect((await tool("request_grant", {})).structuredContent.error).toBe("why_required");
    const asked = await tool("request_grant", { why: "Try the plugin", env: "codex-test" });
    expect(asked.structuredContent).toMatchObject({ demo: true, state: "pending", env: "codex-test" });
    expect(asked.structuredContent.approvalLink).toBe(`https://demo.example.com/#${asked.structuredContent.checkCode}`);
    expect((await tool("wait_for_approval", { ticket: asked.structuredContent.ticket, seconds: 0 })).structuredContent.state).toBe("pending");
    const info = JSON.parse(atob(asked.structuredContent.ticket.slice(10).replace(/-/g, "+").replace(/_/g, "/")));
    const old = `skt1.demo.${btoa(JSON.stringify({ ...info, t: info.t - 60_000 })).replace(/=+$/, "")}`;
    expect((await tool("wait_for_approval", { ticket: old, seconds: 0 })).structuredContent.state).toBe("approved");
    expect((await tool("wait_for_approval", { ticket: "nope" })).structuredContent.error).toBe("ticket_invalid");
    expect((await tool("request_capability", { capability: "dns.write", why: "x" })).structuredContent.error).toBe("capability_once");
    expect((await tool("request_capability", { capability: "email-send", why: "Send the digest" })).structuredContent.state).toBe("pending");
    expect((await tool("list_capabilities")).structuredContent.capabilities.length).toBe(2);
  });
});
