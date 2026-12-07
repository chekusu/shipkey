// The demo's MCP server (POST /mcp): the issuer's tools (packages/issuer/src/mcp.ts), answered with made-up requests,
// so an MCP host (a plugin directory's review, someone trying the plugin) sees them work without a deployment.
// Nobody approves here and nothing is issued: a request reads as approved DEMO_APPROVE_SECONDS after it was made.
// Stateless: a demo ticket only carries when its request was made and what it asked for.

import { type Answer, RpcError, serveMcp } from "../../issuer/src/mcp-transport";

// A refusal, read by the transport as the tool's answer (status and code, like the issuer's HttpError).
class HttpError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

const DEMO_APPROVE_SECONDS = 15;
const MAX_WAIT_SECONDS = 50;
const HEAD = "Demo issuer: nothing here is real and nothing is issued. To use your own shipkey deployment, point the plugin at your issuer (SHIPKEY_ISSUER, or `shipkey-agent mcp` for other hosts).";

const CAPABILITIES = [
  { name: "email-send", mode: "standing", tier: "yellow", description: "Send mail from the product domains", effect: "Sends mail as hello@ for the products", worst: "A wrong mail goes out under the product's name" },
  { name: "dns.write", mode: "once", tier: "red", description: "Change DNS records", effect: "Edits the DNS of the product zones for one task", worst: "A site goes offline until the record is fixed" }
];

const INSTRUCTIONS = `${HEAD} The tools behave like a real shipkey issuer's: ask with a reason, give the person the check code and link, wait for the decision. Here every request reads as approved after ${DEMO_APPROVE_SECONDS} seconds.`;

function code(): string {
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const chars = Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}

function ticketOf(info: { t: number; c: string; e: string; cap: string | null }): string {
  return `skt1.demo.${btoa(JSON.stringify(info)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

function readTicket(value: unknown): { t: number; c: string; e: string; cap: string | null } {
  const text = String(value ?? "");
  try {
    if (!text.startsWith("skt1.demo.")) throw new Error();
    const info = JSON.parse(atob(text.slice(10).replace(/-/g, "+").replace(/_/g, "/")));
    if (typeof info.t !== "number" || typeof info.c !== "string" || typeof info.e !== "string") throw new Error();
    return info;
  } catch {
    throw new HttpError(400, "ticket_invalid", "This is not a ticket from this issuer's request_grant or request_capability");
  }
}

function needWhy(value: unknown): string {
  const why = String(value ?? "").trim().slice(0, 500);
  if (!why) throw new HttpError(400, "why_required", "Say why you ask (why), in one sentence about the task");
  return why;
}

export function demoMcp(origin: string, name: string) {
  const link = (checkCode: string) => `${origin}/#${checkCode}`;
  const pending = (env: string, cap: string | null, what: string): Answer => {
    const checkCode = code();
    const ticket = ticketOf({ t: Date.now(), c: checkCode, e: env, cap });
    return {
      summary: `${HEAD}\n${what} waits for the person's passkey.\nGive them the check code ${checkCode} and this link, exactly as written: ${link(checkCode)}\nThen call wait_for_approval with the ticket (here it reads as approved after ${DEMO_APPROVE_SECONDS} seconds).`,
      data: { demo: true, state: "pending", requestId: `cg-demo${checkCode.replace("-", "").toLowerCase()}`, env, checkCode, approvalLink: link(checkCode), ticket }
    };
  };

  async function call(_request: Request, tool: string, input: Record<string, any>): Promise<Answer> {
    switch (tool) {
      case "get_deployment":
        return {
          summary: `${HEAD} ${name}: requests made here read as approved after ${DEMO_APPROVE_SECONDS} seconds.`,
          data: { demo: true, name, approvalPage: origin, newEnvironments: "ask with a check code", deployApprovals: true, app: false, profiles: [] }
        };
      case "list_capabilities":
        return {
          summary: `${HEAD}\n${CAPABILITIES.map((cap) => `${cap.name} (${cap.mode}, ${cap.tier}): ${cap.effect}`).join("\n")}`,
          data: { demo: true, env: "demo-agent", capabilities: CAPABILITIES.map((cap) => ({ ...cap, held: false })) }
        };
      case "get_status":
        return {
          summary: `${HEAD} demo-agent: not approved yet. Live grants: 0. Capabilities held: none.`,
          data: { demo: true, env: "demo-agent", provedWith: null, profile: null, approval: null, liveGrants: 0, capabilities: { held: [], changed: [] }, waiting: [] }
        };
      case "request_grant": {
        needWhy(input.why);
        const env = /^[a-z0-9][a-z0-9-]{0,62}$/.test(String(input.env ?? "")) ? String(input.env) : "demo-agent";
        return pending(env, null, `The grant for ${env}`);
      }
      case "request_capability": {
        needWhy(input.why);
        const cap = CAPABILITIES.find((item) => item.name === input.capability);
        if (!cap) throw new HttpError(400, "unknown_capability", "The deployment has no such capability; list_capabilities names them, or ask the person which one");
        if (cap.mode !== "standing") throw new HttpError(400, "capability_once", `${cap.name} is approved for one request at a time and collected by whoever asked: run \`shipkey-agent need ${cap.name} --why "..."\` where your commands run`);
        return pending("demo-agent", cap.name, `The capability ${cap.name} (${cap.effect}) for demo-agent`);
      }
      case "add_reason": {
        const info = readTicket(input.ticket);
        const why = needWhy(input.why);
        return { summary: `${HEAD} The request now says why: ${why}`, data: { demo: true, state: "pending", env: info.e, why } };
      }
      case "wait_for_approval": {
        const info = readTicket(input.ticket);
        const seconds = Math.max(0, Math.min(MAX_WAIT_SECONDS, Number.isFinite(Number(input.seconds)) ? Number(input.seconds) : 25));
        const at = info.t + DEMO_APPROVE_SECONDS * 1000;
        const pause = Math.min(Math.max(0, at - Date.now()), seconds * 1000);
        if (pause > 0) await new Promise((resolve) => setTimeout(resolve, pause));
        if (Date.now() < at) {
          return {
            summary: `${HEAD} Still waiting for the person (check code ${info.c}, ${link(info.c)}). Call wait_for_approval again.`,
            data: { demo: true, state: "pending", env: info.e, capability: info.cap, checkCode: info.c, approvalLink: link(info.c) }
          };
        }
        return {
          summary: `${HEAD} Approved (made up). With a real issuer, the person would now add the environment key to the environment's secrets, and \`shipkey-agent ensure\` would get the grant where your commands run.`,
          data: { demo: true, state: "approved", env: info.e, capability: info.cap }
        };
      }
      case "check_deploy": {
        const id = String(input.link ?? "").match(/ca-[0-9a-f]{24}/)?.[0];
        if (!id) throw new HttpError(400, "deploy_id_required", "Give the deploy approval's link or its ca-... id");
        return { summary: `${HEAD} The deploy approval ${id} is not one of the demo's.`, data: { demo: true, state: "not_found", id } };
      }
      default:
        throw new RpcError(-32602, `Unknown tool: ${String(tool).slice(0, 60)}`);
    }
  }

  return { origin, instructions: INSTRUCTIONS, call };
}

export function handleDemoMcp(request: Request, origin: string, name: string, body: unknown): Promise<Response> {
  return serveMcp(request, demoMcp(origin, name), async () => body);
}
