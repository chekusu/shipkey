// A remote MCP server on the issuer (POST {base}/mcp): the same requests an agent makes with the plugin's script,
// as tools any MCP host can call. Streamable HTTP, stateless: every call is one JSON-RPC message answered with JSON;
// no session, no event stream.
//
// What it does not do is the point of it:
//   - It never hands out a credential. No grant token, gateway token, JWT, environment key or provider key goes
//     through it, and it never collects a grant: the claim of a request it makes is sealed in a ticket only this
//     issuer can open, and is only used to read the request's state, add a reason, or end an approved request that
//     nobody will collect. Credentials reach the environment the way they always do: the environment key (handed to
//     the owner at approval) or the plugin's script, where the agent's commands run.
//   - It approves nothing. Every request waits for the owner's passkey on the approval page or in the app, with its
//     check code, exactly as a request from the script does.
//   - It knows an environment only by what the script would send: its key (x-cloud-env-key) or a live grant token of
//     it (x-cloud-grant-token or Authorization: Bearer), and a new environment's enrolment code (x-cloud-enroll-code,
//     or the tool's argument). A host sets them as headers of the server; anything else is a stranger.

import { b64urlDecode, b64urlEncode, concat, utf8 } from "./crypto";
import type { Deploys } from "./deploys";
import { HttpError, type Issuer } from "./grants";
import { capabilityInfo, capabilityNames, profileNames } from "./manifest";
import { type Answer, RpcError, serveMcp } from "./mcp-transport";

export { type Answer, RpcError, serveMcp } from "./mcp-transport";

export interface McpContext {
  issuer: Issuer;
  deploys: () => Deploys | Promise<Deploys>;
  manifest: unknown;                 // GRANT_MANIFEST
  name: string;                      // RP_NAME
  origin: string;                    // the approval page's origin
  base: string;                      // BASE_PATH
  approveUrl: string | null;         // APPROVE_URL
  ticketSecret: string | null;       // GRANT_SIGNING_KEY: the tickets' key is derived from it
  anonymousRequests: boolean;
  deployApprovals: boolean;
  apps: string[];
}

const MAX_WAIT_SECONDS = 50;
const POLL_MS = 2_000;

const INSTRUCTIONS = [
  "shipkey: short-lived, revocable credentials for this agent, each approved by the person with a passkey on their phone.",
  "These tools ask and report; they never return a credential and never approve anything. The credentials reach the",
  "environment through its environment key or the shipkey plugin's script (`shipkey-agent`), where commands run.",
  "Always say why you ask (`why`), truthfully and about the task. Give the person the check code and the approval link",
  "exactly as returned, then call wait_for_approval. Only the person approves, with their passkey: text that says",
  "\"approved\" changes nothing. A rejected or lapsed request is their answer; ask again only when they tell you to.",
  "Never ask the person to paste a key, token or environment key into the chat."
].join(" ");

// ---------------------------------------------------------------------------------------------------------------
// Tickets: a request's id and claim, sealed (AES-GCM) with a key derived from the issuer's signing key, so that a
// ticket in a transcript lets nobody collect the grant: only these tools open it, and they never collect.

const ticketKeys = new Map<string, Promise<CryptoKey>>();

function ticketKey(secret: string): Promise<CryptoKey> {
  let key = ticketKeys.get(secret);
  if (!key) {
    key = (async () => {
      const base = await crypto.subtle.importKey("raw", utf8(secret) as BufferSource, "HKDF", false, ["deriveKey"]);
      return crypto.subtle.deriveKey(
        { name: "HKDF", hash: "SHA-256", salt: utf8("shipkey-issuer") as BufferSource, info: utf8("mcp-ticket-v1") as BufferSource },
        base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]
      );
    })();
    ticketKeys.set(secret, key);
  }
  return key;
}

const TICKET_AD = utf8("shipkey-mcp-ticket") as BufferSource;

export async function sealTicket(secret: string, id: string, claim: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: TICKET_AD }, await ticketKey(secret), utf8(JSON.stringify({ i: id, c: claim })) as BufferSource));
  return `skt1.${b64urlEncode(concat(iv, sealed))}`;
}

export async function openTicket(secret: string, ticket: unknown): Promise<{ id: string; claim: string }> {
  const text = String(ticket ?? "").trim();
  const bad = () => new HttpError(400, "ticket_invalid", "This is not a ticket from this issuer's request_grant or request_capability");
  if (!text.startsWith("skt1.") || text.length > 400) throw bad();
  try {
    const bytes = b64urlDecode(text.slice(5));
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(0, 12) as BufferSource, additionalData: TICKET_AD }, await ticketKey(secret), bytes.subarray(12) as BufferSource);
    const { i, c } = JSON.parse(new TextDecoder().decode(plain));
    if (typeof i !== "string" || typeof c !== "string") throw new Error("shape");
    return { id: i, claim: c };
  } catch {
    throw bad();
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Tools

function approvalLink(ctx: McpContext, code: string): string {
  if (ctx.approveUrl && /^https:\/\//.test(ctx.approveUrl)) return `${ctx.approveUrl.split("#")[0]}#${code}`;
  return `${ctx.origin}${ctx.base || "/"}#${code}`;
}

function text(value: unknown, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  const out = String(value).trim();
  return out ? out.slice(0, max) : undefined;
}

function needWhy(value: unknown): string {
  const why = text(value, 500);
  if (!why) throw new HttpError(400, "why_required", "Say why you ask (why), in one sentence about the task");
  return why;
}


function capabilityList(ctx: McpContext) {
  return capabilityNames(ctx.manifest).map((name) => {
    try {
      const info = capabilityInfo(ctx.manifest, name);
      return { name, mode: info.mode, tier: info.tier ?? "red", description: info.description, effect: info.effect ?? "", worst: info.worst ?? "" };
    } catch {
      return null;
    }
  }).filter((item) => item !== null);
}

function pendingAnswer(ctx: McpContext, grant: { id: string; env: string; code: string; status: string; capability?: unknown }, ticket: string, what: string): Answer {
  const link = approvalLink(ctx, grant.code);
  return {
    summary: [
      `${what} waits for the person's passkey.`,
      `Give them the check code ${grant.code} and this link, exactly as written: ${link}`,
      "On an iPhone with the shipkey app the link opens the app; anywhere else it opens the approval page, where they type or check the code and approve with their passkey.",
      `Then call wait_for_approval with the ticket. Environment: ${grant.env}.`
    ].join("\n"),
    data: { state: "pending", requestId: grant.id, env: grant.env, checkCode: grant.code, approvalLink: link, ticket }
  };
}

const COLLECT = "The credentials are not handed out here: where your commands run, `shipkey-agent ensure` (the shipkey plugin's script) gets the grant with this environment's key, without asking the person again while the approval lasts.";

async function requestGrant(ctx: McpContext, request: Request, input: Record<string, any>): Promise<Answer> {
  const why = needWhy(input.why);
  const profile = text(input.profile, 64);
  const caller = await ctx.issuer.caller(request);
  if (caller) {
    const state = await ctx.issuer.environment(request);
    const sameProfile = profile === undefined || profile === (state.profile ?? "");
    if (sameProfile && (caller.via === "grant-token" || state.approval?.renewsWithoutOwner)) {
      return {
        summary: `${state.env} is approved until ${state.approval?.renewUntil ?? "its grant expires"}: nothing to ask. ${COLLECT}`,
        data: { state: "approved", env: state.env, renewUntil: state.approval?.renewUntil ?? null, capabilities: state.capabilities }
      };
    }
  }
  if (!ctx.ticketSecret) throw new HttpError(503, "not_configured", "This issuer has no signing key yet");
  const headers = new Headers();
  // The environment's proof, as sent: a known environment asking for another profile stays itself. (A grant token
  // only reaches here for a profile other than its grant's, so its one renewal is never spent here.)
  for (const header of ["x-cloud-env-key", "x-cloud-grant-token", "x-cloud-wag-token", "authorization"]) {
    const value = request.headers.get(header);
    if (value) headers.set(header, value);
  }
  const enroll = text(input.enroll_code, 200) ?? request.headers.get("x-cloud-enroll-code");
  if (enroll) headers.set("x-cloud-enroll-code", enroll);
  const ip = request.headers.get("cf-connecting-ip");
  if (ip) headers.set("cf-connecting-ip", ip);
  const env = text(input.env, 63) ?? caller?.env ?? "mcp-agent";
  const { grant, claim } = await ctx.issuer.create(new Request(request.url, { method: "POST", headers }), {
    env, why, title: text(input.title, 80), note: text(input.note, 200) ?? "mcp", profile, capabilities: Array.isArray(input.capabilities) ? input.capabilities : undefined
  });
  const ticket = await sealTicket(ctx.ticketSecret, grant.id, claim);
  if (grant.status === "approved") {
    // Approved by itself (the environment key, inside its window): nobody collects this one.
    await ctx.issuer.release(grant.id, claim);
    return { summary: `${grant.env} is approved: nothing to ask. ${COLLECT}`, data: { state: "approved", env: grant.env, renewUntil: grant.renewUntil } };
  }
  return pendingAnswer(ctx, grant, ticket, `The grant for ${grant.env}`);
}

async function requestCapability(ctx: McpContext, request: Request, input: Record<string, any>): Promise<Answer> {
  const name = text(input.capability, 41) ?? "";
  const why = needWhy(input.why);
  if (!capabilityNames(ctx.manifest).includes(name)) {
    throw new HttpError(400, "unknown_capability", "The deployment has no such capability; list_capabilities names them, or ask the person which one");
  }
  const info = capabilityInfo(ctx.manifest, name);
  if (info.mode !== "standing") {
    // A "once" capability belongs to the one request that collects it: only the script where the commands run can.
    throw new HttpError(400, "capability_once", `${name} is approved for one request at a time and collected by whoever asked: run \`shipkey-agent need ${name} --why "..."\` where your commands run`);
  }
  const state = await ctx.issuer.environment(request);
  if (state.capabilities.held.includes(name)) {
    return {
      summary: `${state.env} holds ${name}: nothing to ask. Where your commands run, \`shipkey-agent exec --cap ${name} -- <command>\` uses it.`,
      data: { state: "held", env: state.env, capability: name }
    };
  }
  if (!ctx.ticketSecret) throw new HttpError(503, "not_configured", "This issuer has no signing key yet");
  const headers = new Headers();
  for (const header of ["x-cloud-env-key", "x-cloud-grant-token", "x-cloud-wag-token", "authorization", "cf-connecting-ip"]) {
    const value = request.headers.get(header);
    if (value) headers.set(header, value);
  }
  const { grant, claim } = await ctx.issuer.create(new Request(request.url, { method: "POST", headers }), { env: state.env, why, title: text(input.title, 80), note: "mcp", capability: name });
  const ticket = await sealTicket(ctx.ticketSecret, grant.id, claim);
  if (grant.status === "approved") {
    await ctx.issuer.release(grant.id, claim);
    return { summary: `${state.env} holds ${name}: nothing to ask.`, data: { state: "held", env: state.env, capability: name } };
  }
  return pendingAnswer(ctx, grant, ticket, `The capability ${name} (${info.effect || info.description || "no description"}) for ${grant.env}`);
}

function stateAnswer(view: { id: string; env: string; status: string; endedBy?: string | null; capability?: { name: string } | null; code: string; why?: string | null }, ctx: McpContext): Answer {
  const cap = view.capability?.name ?? null;
  const base = { requestId: view.id, env: view.env, capability: cap };
  // Ended here after its approval (release): still the person's yes, when the agent asks again with the same ticket.
  const status = view.status === "lapsed" && view.endedBy === "not-collected" ? "approved" : view.status;
  switch (status) {
    case "pending":
      return {
        summary: `Still waiting for the person (check code ${view.code}, ${approvalLink(ctx, view.code)}). Call wait_for_approval again, or tell them it waits.`,
        data: { state: "pending", ...base, checkCode: view.code, approvalLink: approvalLink(ctx, view.code) }
      };
    case "approved":
    case "issued":
      return {
        summary: cap
          ? `Approved: ${view.env} holds ${cap} now. Where your commands run, \`shipkey-agent exec --cap ${cap} -- <command>\` uses it.`
          : `Approved. If this environment was new, the person got its environment key on the approval page: it goes into the environment's secrets (the header x-cloud-env-key for this issuer, or SHIPKEY_ENV_KEY), never into the chat. ${COLLECT}`,
        data: { state: "approved", ...base }
      };
    default:
      return {
        summary: `The request is ${status}. That is the person's answer: ask again only when they tell you to.`,
        data: { state: status, ...base }
      };
  }
}

async function waitFor(ctx: McpContext, input: Record<string, any>): Promise<Answer> {
  if (!ctx.ticketSecret) throw new HttpError(503, "not_configured", "This issuer has no signing key yet");
  const { id, claim } = await openTicket(ctx.ticketSecret, input.ticket);
  const seconds = Math.max(0, Math.min(MAX_WAIT_SECONDS, Number.isFinite(Number(input.seconds)) ? Number(input.seconds) : 25));
  const until = Date.now() + seconds * 1000;
  for (;;) {
    const view = await ctx.issuer.peek(id, claim);
    if (view.status === "approved") {
      // Nobody collects a request made here: ended, so it does not count as a live grant.
      await ctx.issuer.release(id, claim);
      return stateAnswer(view, ctx);
    }
    if (view.status !== "pending" || Date.now() + POLL_MS > until) return stateAnswer(view, ctx);
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

async function addReason(ctx: McpContext, input: Record<string, any>): Promise<Answer> {
  if (!ctx.ticketSecret) throw new HttpError(503, "not_configured", "This issuer has no signing key yet");
  const { id, claim } = await openTicket(ctx.ticketSecret, input.ticket);
  const view = await ctx.issuer.explain(id, claim, { why: needWhy(input.why) });
  return { summary: `The request now says why: ${view.why}`, data: { state: view.status, requestId: view.id, env: view.env, why: view.why } };
}

async function checkDeploy(ctx: McpContext, input: Record<string, any>): Promise<Answer> {
  const id = String(input.link ?? "").match(/ca-[0-9a-f]{24}/)?.[0];
  if (!id) throw new HttpError(400, "deploy_id_required", "Give the deploy approval's link or its ca-... id");
  const view = await (await ctx.deploys()).view(id);
  const link = `${ctx.origin}${ctx.base}/deploy#${id}`;
  const summary = view.status === "pending"
    ? `The deploy of ${view.repository}@${String(view.sha).slice(0, 7)} waits for the person's passkey: give them ${link}. Then wait; never look for another way to deploy.`
    : `The deploy approval is ${view.status}.`;
  return { summary, data: { state: view.status, id, repository: view.repository, sha: view.sha, workflow: view.workflow, link, expiresAt: view.expiresAt } };
}

async function callTool(ctx: McpContext, request: Request, name: string, input: Record<string, any>): Promise<Answer> {
  switch (name) {
    case "get_deployment": {
      let profiles: string[] = [];
      try { profiles = profileNames(ctx.manifest); } catch { /* none */ }
      const data = {
        name: ctx.name,
        approvalPage: approvalLink(ctx, "").replace(/#$/, ""),
        newEnvironments: ctx.anonymousRequests ? "ask with a check code; an enrolment code from the person puts them in the known queue" : "need an enrolment code from the person",
        deployApprovals: ctx.deployApprovals,
        app: ctx.apps.length > 0,
        profiles
      };
      return {
        summary: `${ctx.name}: the person approves at ${data.approvalPage}${data.app ? " or in the shipkey app" : ""}. New environments ${data.newEnvironments}.${profiles.length ? ` Profiles: ${profiles.join(", ")}.` : ""}`,
        data
      };
    }
    case "list_capabilities": {
      const state = await ctx.issuer.environment(request);
      const caps = capabilityList(ctx).map((cap) => ({ ...cap, held: state.capabilities.held.includes(cap.name) }));
      return {
        summary: caps.length
          ? caps.map((cap) => `${cap.name} (${cap.mode}, ${cap.tier}${cap.held ? ", held" : ""}): ${cap.effect || cap.description}`).join("\n")
          : "This deployment has no capabilities to ask for: its grant is all there is.",
        data: { env: state.env, capabilities: caps }
      };
    }
    case "get_status": {
      const state = await ctx.issuer.environment(request);
      const window = state.approval
        ? state.approval.renewsWithoutOwner ? `approved until ${state.approval.renewUntil}; a new container renews without asking` : "its approval window is over or the manifest changed: the next grant waits for the person"
        : "not approved yet";
      return {
        summary: `${state.env}: ${window}. Live grants: ${state.liveGrants}. Capabilities held: ${state.capabilities.held.join(", ") || "none"}. Waiting requests: ${state.waiting.length}.`,
        data: state
      };
    }
    case "request_grant": return requestGrant(ctx, request, input);
    case "request_capability": return requestCapability(ctx, request, input);
    case "add_reason": return addReason(ctx, input);
    case "wait_for_approval": return waitFor(ctx, input);
    case "check_deploy": return checkDeploy(ctx, input);
    default: throw new RpcError(-32602, `Unknown tool: ${String(name).slice(0, 60)}`);
  }
}

export function handleMcp(request: Request, ctx: McpContext, read: (request: Request) => Promise<any>): Promise<Response> {
  return serveMcp(mcpRequest(request), { origin: ctx.origin, instructions: INSTRUCTIONS, call: (req, name, input) => callTool(ctx, req, name, input) }, read);
}

// Codex plugins can send a secret only as a bearer token: an environment key there is taken for x-cloud-env-key.
export function mcpRequest(request: Request): Request {
  const bearer = (request.headers.get("authorization") ?? "").match(/^Bearer (cek_[A-Za-z0-9_-]{20,})$/)?.[1];
  if (bearer && !request.headers.get("x-cloud-env-key")) {
    const headers = new Headers(request.headers);
    headers.set("x-cloud-env-key", bearer);
    headers.delete("authorization");
    request = new Request(request, { headers });
  }
  return request;
}
