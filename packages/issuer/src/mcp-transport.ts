// MCP over Streamable HTTP, stateless: one JSON-RPC message (or a batch) per POST, answered with JSON; no session,
// no event stream. What serves the tools is the issuer (mcp.ts) or a stand-in (packages/demo). It imports only the
// tool list, so the demo bundles none of the issuer.

import { TOOL_LIST } from "./mcp-tools";

// A tool's answer: a summary for the model to read, and the same facts as structured content.
export interface Answer { summary: string; data: Record<string, unknown>; error?: boolean }

// What a tool refused (the issuer's HttpError, the demo's): its answer for the model to read, not a protocol error.
function isToolError(err: unknown): err is Error & { status: number; code: string } {
  return err instanceof Error && typeof (err as any).status === "number" && typeof (err as any).code === "string";
}

const LATEST = "2025-06-18";

function args(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
}

export const MCP_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

// ---------------------------------------------------------------------------------------------------------------
// JSON-RPC over Streamable HTTP

export class RpcError extends Error {
  constructor(public code: number, message: string) {
    super(message);
  }
}

function rpcJson(status: number, body: unknown): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
  });
}

// What serves the tools: the issuer here, or a stand-in (packages/demo).
export interface McpServer {
  origin: string;                    // requests from browser pages of other origins are refused
  instructions: string;
  call(request: Request, name: string, input: Record<string, any>): Promise<Answer>;
}

async function answer(server: McpServer, request: Request, message: any): Promise<unknown | null> {
  const id = message?.id;
  const isRequest = id !== undefined && id !== null;
  if (message?.jsonrpc !== "2.0" || typeof message?.method !== "string") {
    return { jsonrpc: "2.0", id: isRequest ? id : null, error: { code: -32600, message: "Invalid request" } };
  }
  if (!isRequest) return null;   // notifications (initialized, cancelled, ...) need no answer
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  try {
    switch (message.method) {
      case "initialize": {
        const asked = String(message.params?.protocolVersion ?? "");
        return ok({
          protocolVersion: MCP_PROTOCOL_VERSIONS.includes(asked) ? asked : LATEST,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "shipkey", title: "shipkey", version: "0.1.0" },
          instructions: server.instructions
        });
      }
      case "ping": return ok({});
      case "tools/list": return ok({ tools: TOOL_LIST });
      case "tools/call": {
        const name = String(message.params?.name ?? "");
        try {
          const result = await server.call(request, name, args(message.params?.arguments));
          return ok({ content: [{ type: "text", text: result.summary }], structuredContent: result.data, isError: false });
        } catch (err) {
          if (isToolError(err)) {
            // What the issuer refused is the tool's answer, for the model to read: not a protocol error.
            return ok({ content: [{ type: "text", text: `${err.message} (${err.code})` }], structuredContent: { error: err.code, message: err.message }, isError: true });
          }
          throw err;
        }
      }
      case "resources/list": return ok({ resources: [] });
      case "prompts/list": return ok({ prompts: [] });
      default: throw new RpcError(-32601, `Method not found: ${String(message.method).slice(0, 60)}`);
    }
  } catch (err) {
    if (err instanceof RpcError) return { jsonrpc: "2.0", id, error: { code: err.code, message: err.message } };
    console.error(`issuer mcp: ${(err as Error).stack || err}`);
    return { jsonrpc: "2.0", id, error: { code: -32603, message: "Internal error" } };
  }
}

// Streamable HTTP, stateless: one JSON-RPC message (or a batch) per POST, answered with JSON.
export async function serveMcp(request: Request, server: McpServer, read: (request: Request) => Promise<any>): Promise<Response> {
  if (request.method !== "POST") {
    // No event stream and no session to end: every answer comes with its request.
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  }
  // A browser page may not drive this server from another site (DNS rebinding, a page the person visits).
  const origin = request.headers.get("origin");
  if (origin && origin !== server.origin) return rpcJson(403, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Origin not allowed" } });
  let message: any;
  try {
    message = await read(request);
  } catch (err) {
    if (isToolError(err) && err.code === "body_too_large") return rpcJson(413, { jsonrpc: "2.0", id: null, error: { code: -32600, message: err.message } });
    return rpcJson(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
  }
  if (Array.isArray(message)) {
    // Batches, as protocol 2025-03-26 has them.
    if (!message.length || message.length > 20) return rpcJson(400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } });
    const out = (await Promise.all(message.map((item) => answer(server, request, item)))).filter((item) => item !== null);
    return out.length ? rpcJson(200, out) : new Response(null, { status: 202 });
  }
  const out = await answer(server, request, message);
  return out === null ? new Response(null, { status: 202 }) : rpcJson(200, out);
}
