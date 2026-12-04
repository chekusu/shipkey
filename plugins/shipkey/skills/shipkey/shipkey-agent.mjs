#!/usr/bin/env node
// shipkey-agent: what a coding agent needs from a shipkey deployment (https://github.com/chekusu/shipkey), with no
// dependencies. It asks the deployment's issuer for a grant, hands the owner the approval link (as a link that opens
// the shipkey app on their phone, and as a QR code), collects the grant once they approved it with a passkey, and
// points SDKs at the gateway with the short-lived gateway token.
//
//   setup --issuer <url> [--gateway <url>] [--env <name>] [--profile <name>] [--app-url <url>]
//   request [--note <text>] [--enroll-code <code>] [--open]      ask for a grant; prints the check code and the link
//   wait [--timeout <seconds>]                                   until the owner decided
//   ensure [--wait <seconds>]                                    a live grant: reuse, renew, collect or ask
//   status                                                       the deployment, the grant, what waits
//   gateway [check]                                              the gateway's base URLs for this grant
//   env [--export] [--format shell|dotenv|json] [--write <file>] [--service <name>]
//   exec [--service <name>] -- <command>                         run a command with the gateway variables set
//   link <link, check code, approval id or text> [--open]        any approval link, checked and normalised
//   deploy <link or id> [--wait <seconds>]                       a deploy approval's state
//   app [--open]                                                 how the owner gets the shipkey app
//   pair [--open]                                                the link that pairs the app with the issuer
//   forget                                                       drop the local grant and request
//
// Everywhere: --json for a machine-readable answer, --no-qr, --qr-svg <file>, --invert (QR for a light background).
//
// Nothing here knows a deployment: the issuer is whatever `setup` (or SHIPKEY_ISSUER) names. Tokens are kept in
// $SHIPKEY_AGENT_HOME (default ~/.shipkey/agent), readable by the user only, and are printed by `env --export` alone.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { qrSvg, qrText } from "./qr.mjs";

export const VERSION = "0.1.1";
const APP_SOURCE = "https://github.com/chekusu/shipkey-ios";
const DOCS = "https://github.com/chekusu/shipkey#keys-for-cloud-agents-gateway-and-issuer";

// How each gateway route is used by its SDKs: the base URL variable, the path under the route, the key variable.
// The routes a deployment serves and the ones a grant may call are its own; these are only the names.
export const PROVIDERS = {
  openai: { key: "OPENAI_API_KEY", base: "OPENAI_BASE_URL", path: "/v1" },
  xai: { key: "XAI_API_KEY", base: "XAI_BASE_URL", path: "/v1" },
  deepseek: { key: "DEEPSEEK_API_KEY", base: "DEEPSEEK_BASE_URL", path: "" },
  openrouter: { key: "OPENROUTER_API_KEY", base: "OPENROUTER_BASE_URL", path: "/v1" },
  gemini: { key: "GEMINI_API_KEY", base: "GOOGLE_GEMINI_BASE_URL", path: "" },
  elevenlabs: { key: "ELEVENLABS_API_KEY", base: "ELEVENLABS_BASE_URL", path: "" },
  ark: { key: "ARK_API_KEY", base: "ARK_BASE_URL", path: "/api/v3" },
  fish: { key: "FISH_AUDIO_KEY", base: "FISH_AUDIO_BASE_URL", path: "" },
  fal: { key: "FAL_KEY", base: "FAL_RUN_URL", path: "" },
  "fal-queue": { key: "FAL_KEY", base: "FAL_QUEUE_URL", path: "" },
  "fal-rest": { key: "FAL_KEY", base: "FAL_REST_URL", path: "" },
  runpod: { key: "RUNPOD_KEY", base: "RUNPOD_ENDPOINT_BASE_URL", path: "/v2" },
  "runpod-rest": { key: "RUNPOD_KEY", base: "RUNPOD_REST_BASE_URL", path: "" },
  "runpod-graphql": { key: "RUNPOD_KEY", base: "RUNPOD_API_BASE_URL", path: "" },
  browseruse: { key: "BROWSERUSE_API_KEY", base: "BROWSERUSE_BASE_URL", path: "" }
};

export class Failure extends Error {
  constructor(code, message, exit = 1) {
    super(message);
    this.code = code;
    this.exit = exit;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Links. The same rules as the app (shipkey-ios, Kit/Sources/ShipkeyKit/ApprovalLink.swift):
//
//   https://<host><base>#<CODE>          a grant request, by its check code (also <base>/#<CODE>)
//   https://<host><base>/deploy#<ID>     a deploy approval
//   https://<host><base>/pair            pairing a device with the issuer (no fragment)
//
// A link is never trusted beyond where it points: what is approved is read from the issuer itself.

const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/;

/** A check code as people type it: eight letters and digits, with or without the dash in the middle. */
export function checkCode(text) {
  const code = String(text ?? "").trim().toUpperCase();
  return /^[A-Z0-9]{4}-?[A-Z0-9]{4}$/.test(code) ? code : null;
}

export function parseLink(text, { loopback = false } = {}) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed || trimmed.length > 2048) return null;
  const match = /^(https?):\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(?:#(.*))?$/i.exec(trimmed);
  if (!match || match[4] !== undefined) return null;
  const scheme = match[1].toLowerCase();
  const host = match[2].toLowerCase();
  if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/.test(host) && !LOOPBACK.test(host)) return null;
  if (scheme !== "https" && !(loopback && LOOPBACK.test(host))) return null;
  let fragment;
  try { fragment = decodeURIComponent(match[5] ?? ""); } catch { return null; }
  let base = match[3];
  while (base.endsWith("/")) base = base.slice(0, -1);
  if (!/^(\/[A-Za-z0-9._~-]+)*$/.test(base) || base.split("/").some((part) => part === "." || part === "..")) return null;

  let kind;
  let value;
  if (base.endsWith("/deploy")) {
    if (!/^ca-[0-9a-f]{24}$/.test(fragment)) return null;
    [kind, value, base] = ["deploy", fragment, base.slice(0, -"/deploy".length)];
  } else if (base.endsWith("/pair")) {
    // The pairing page's fragment is for the page itself, never part of the link.
    [kind, value, base] = ["pair", null, base.slice(0, -"/pair".length)];
  } else {
    value = checkCode(fragment);
    if (!value) return null;
    kind = "grant";
  }
  const origin = `${scheme}://${host}`;
  const api = origin + base;
  return { kind, value, origin, api, host: host.replace(/:\d+$/, ""), url: linkFor(api, kind, value) };
}

/** The link for a request of the issuer at `api` (origin + base path). */
export function linkFor(api, kind, value) {
  const base = String(api).replace(/\/+$/, "");
  const bare = /^https?:\/\/[^/]+$/.test(base);
  if (kind === "deploy") return `${base}/deploy#${value}`;
  if (kind === "pair") return `${base}/pair`;
  return `${base}${bare ? "/" : ""}#${value}`;
}

/** The first approval link in any text: a CI log line, an email, a chat message. */
export function findLink(text, options) {
  for (const candidate of String(text ?? "").match(/https?:\/\/[^\s"'<>`]+/gi) ?? []) {
    for (let end = candidate.length; end > 0; end--) {
      if (!/[A-Za-z0-9]/.test(candidate[end - 1])) continue;   // drop trailing punctuation: ")", ".", ","
      const link = parseLink(candidate.slice(0, end), options);
      if (link) return link;
      break;
    }
  }
  return null;
}

/** An https URL without query, fragment or credentials (http only for this machine itself), without a trailing slash. */
export function baseUrl(text, what = "URL") {
  let url;
  try { url = new URL(String(text ?? "").trim()); } catch { throw new Failure("invalid_url", `${what}: not a URL`); }
  const local = LOOPBACK.test(url.host);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw new Failure("invalid_url", `${what}: must be https`);
  if (url.username || url.password || url.search || url.hash) throw new Failure("invalid_url", `${what}: no credentials, query or fragment`);
  return url.origin + url.pathname.replace(/\/+$/, "");
}

// ---------------------------------------------------------------------------------------------------------------
// State

const home = () => process.env.SHIPKEY_AGENT_HOME || path.join(os.homedir(), ".shipkey", "agent");
const file = (name) => path.join(home(), name);

function read(name) {
  try { return JSON.parse(fs.readFileSync(file(name), "utf8")); } catch { return null; }
}

function write(name, value) {
  fs.mkdirSync(home(), { recursive: true, mode: 0o700 });
  const target = file(name);
  const temp = `${target}.${process.pid}`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, target);
}

function remove(name) {
  fs.rmSync(file(name), { force: true });
}

function envName() {
  const host = os.hostname().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return `agent-${host || "machine"}`;
}

/** The deployment this agent uses: SHIPKEY_* variables over what `setup` saved. */
function config({ required = true } = {}) {
  const saved = read("config.json") ?? {};
  const issuer = process.env.SHIPKEY_ISSUER ? baseUrl(process.env.SHIPKEY_ISSUER, "SHIPKEY_ISSUER") : saved.issuer;
  if (!issuer && required) {
    throw new Failure("not_set_up", "No shipkey deployment is set up. Ask the person for their issuer's address and run: setup --issuer https://<their issuer>");
  }
  // What `setup` learned belongs to the issuer it asked; another issuer named by the environment starts clean.
  const same = issuer === saved.issuer;
  return {
    issuer,
    name: same ? saved.name ?? null : null,
    rpId: same ? saved.rpId ?? null : null,
    apps: same ? saved.apps ?? [] : [],
    deployApprovals: same ? saved.deployApprovals ?? null : null,
    gateway: process.env.SHIPKEY_GATEWAY ? baseUrl(process.env.SHIPKEY_GATEWAY, "SHIPKEY_GATEWAY") : same ? saved.gateway ?? null : null,
    env: process.env.SHIPKEY_ENV || saved.env || envName(),
    profile: process.env.SHIPKEY_PROFILE || saved.profile || null,
    appUrl: process.env.SHIPKEY_APP_URL || saved.appUrl || null
  };
}

// The grant and the waiting request in hand, when they are this deployment's and for the profile asked for now:
// another issuer's, or another profile's, is not what the person is being asked to approve or what a command may use.
const fits = (cfg, item) => Boolean(item) && item.issuer === cfg.issuer && (!cfg.profile || item.profile === cfg.profile);
const grantFor = (cfg) => {
  const grant = read("grant.json");
  return fits(cfg, grant) ? grant : null;
};
const waitingFor = (cfg) => {
  const pending = read("pending.json");
  return fits(cfg, pending) ? pending : null;
};

// ---------------------------------------------------------------------------------------------------------------
// The issuer

async function http(method, url, { headers = {}, body, timeout = 20_000 } = {}) {
  let response;
  try {
    response = await fetch(url, {
      method,
      redirect: "error",
      headers: { accept: "application/json", "user-agent": `shipkey-agent/${VERSION}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout)
    });
  } catch (error) {
    throw new Failure("unreachable", `Could not reach ${new URL(url).host}: ${error?.cause?.code ?? error?.name ?? "network error"}`);
  }
  const text = await response.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, data, text };
}

function refuse(answer, what) {
  const code = answer.data?.error ?? `http_${answer.status}`;
  const message = typeof answer.data?.message === "string" ? answer.data.message : `${what} answered ${answer.status}`;
  return new Failure(code, message);
}

const now = () => Date.now();
const left = (iso) => (iso ? Date.parse(iso) - now() : 0);
const live = (grant) => Boolean(grant?.token) && left(grant.expiresAt) > 0;

function duration(ms) {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 90) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} days`;
}

function approvalLink(cfg, pending) {
  // The issuer says where its owner approves (APPROVE_URL); otherwise it is the issuer's own page.
  if (pending.approveUrl) {
    const given = parseLink(`${String(pending.approveUrl).split("#")[0]}#${pending.code}`, { loopback: true });
    if (given) return given.url;
  }
  return linkFor(cfg.issuer, "grant", pending.code);
}

async function ask(cfg, { note, enrollCode, renewWith } = {}) {
  const headers = {};
  const envKey = process.env.SHIPKEY_ENV_KEY;
  if (envKey) headers["x-cloud-env-key"] = envKey;
  else if (renewWith) headers["x-cloud-grant-token"] = renewWith.token;
  if (enrollCode) headers["x-cloud-enroll-code"] = enrollCode;
  // A grant renews under the name the issuer gave its environment, which is not always the one asked for (a taken
  // name gets a number): under another name the issuer sees a stranger and asks the owner again.
  const env = !envKey && renewWith?.env ? renewWith.env : cfg.env;
  const answer = await http("POST", `${cfg.issuer}/grants`, {
    headers,
    body: { env, note: String(note ?? "").slice(0, 200), ...(cfg.profile ? { profile: cfg.profile } : {}) }
  });
  if (answer.status !== 201 || !answer.data?.id || !answer.data?.claim) throw refuse(answer, "The issuer");
  const { id, claim, code, status, profile, approveUrl, createdAt } = answer.data;
  const pending = { issuer: cfg.issuer, id, claim, code, env: answer.data.env, status, profile: profile ?? null, approveUrl: approveUrl ?? null, createdAt };
  write("pending.json", pending);
  return pending;
}

// Asks the issuer about the waiting request once. "issued" stores the grant; an ended request is forgotten.
async function collect(cfg) {
  const pending = waitingFor(cfg);
  if (!pending) return { state: "none" };
  const answer = await http("GET", `${cfg.issuer}/grants/${encodeURIComponent(pending.id)}`, {
    headers: { "x-grant-claim": pending.claim, "x-grant-partial": "1" }
  });
  if (answer.status === 200 && answer.data?.token) {
    write("grant.json", { issuer: cfg.issuer, ...answer.data, collectedAt: new Date().toISOString() });
    remove("pending.json");
    return { state: "issued", grant: answer.data };
  }
  if (answer.status === 200 && (answer.data?.status === "pending" || answer.data?.status === "approved")) {
    return { state: "pending", pending };
  }
  if (answer.status === 200 || [403, 404, 409].includes(answer.status)) {
    // Rejected, lapsed, revoked, superseded by a manifest change, or collected elsewhere: this request is over.
    remove("pending.json");
    return { state: "ended", status: answer.data?.status ?? answer.data?.error ?? "ended", message: answer.data?.message ?? null };
  }
  throw refuse(answer, "The issuer");
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(cfg, seconds) {
  const interval = Math.max(0.05, Number(process.env.SHIPKEY_POLL_SECONDS) || 3) * 1000;
  const until = now() + seconds * 1000;
  for (;;) {
    const result = await collect(cfg);
    if (result.state !== "pending" || now() + interval > until) return result;
    await sleep(interval);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Output

function opener(url) {
  const [command, args] = process.platform === "darwin" ? ["open", [url]]
    : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
    : ["xdg-open", [url]];
  const override = process.env.SHIPKEY_OPEN;
  const result = override ? spawnSync(override, [url], { stdio: "ignore" }) : spawnSync(command, args, { stdio: "ignore" });
  return !result.error && result.status === 0;
}

function qr(url, flags) {
  if (flags["qr-svg"]) {
    fs.writeFileSync(flags["qr-svg"], qrSvg(url));
  }
  if (flags["no-qr"]) return null;
  try {
    return qrText(url, { ansi: Boolean(process.stdout.isTTY) && !flags.json, invert: Boolean(flags.invert) });
  } catch {
    return null;
  }
}

// How a link reaches the phone, as the deployment allows it.
function opensIn(cfg, link) {
  const parsed = parseLink(link, { loopback: true });
  const named = cfg.apps?.length > 0 && parsed && cfg.issuer && new URL(cfg.issuer).host.replace(/:\d+$/, "") === parsed.host;
  return named ? "app" : "page";
}

function present(cfg, link, flags, lines) {
  const how = opensIn(cfg, link);
  const opened = flags.open ? opener(link) : null;
  const code = qr(link, flags);
  const text = [
    ...lines,
    "",
    `  ${link}`,
    "",
    how === "app"
      ? "On an iPhone with the shipkey app this link opens the app. In the app they can also scan the code below, or paste the link."
      : "This link opens the issuer's approval page. The shipkey app opens it too: scan the code below in the app, or paste the link.",
    ...(code ? ["", code] : []),
    ...(flags["qr-svg"] ? ["", `QR code image: ${flags["qr-svg"]}`] : []),
    ...(opened === true ? ["", "Opened on this computer."] : opened === false ? ["", "Could not open it on this computer; give the person the link."] : [])
  ];
  return { text: text.join("\n"), opensIn: how, opened };
}

function say(flags, value, text) {
  process.stdout.write(flags.json ? `${JSON.stringify(value, null, 2)}\n` : `${text}\n`);
}

function grantSummary(grant) {
  return {
    id: grant.id,
    env: grant.env,
    profile: grant.profile ?? null,
    expiresAt: grant.expiresAt,
    renewUntil: grant.renewUntil ?? null,
    live: live(grant),
    gatewayProviders: grant.gatewayProviders ?? [],
    gateway: grant.gatewayToken ? "issued" : grant.gateway ?? null,
    cloudflare: grant.cloudflareToken ? "issued" : grant.cloudflare ?? null,
    tailscale: grant.tailscaleAuthKey ? "issued" : grant.tailscale ?? null,
    jwtAudiences: Object.keys(grant.jwtTokens ?? {}),
    services: Object.keys(grant.read?.keys ?? {}),
    sealKeys: Object.keys(grant.sealKeys ?? {})
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The gateway

function gatewayRoutes(cfg, grant) {
  const providers = grant?.gatewayProviders ?? [];
  return providers.map((name) => {
    const known = Object.hasOwn(PROVIDERS, name) ? PROVIDERS[name] : null;
    const variable = known?.base ?? `SHIPKEY_GATEWAY_${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_URL`;
    return { provider: name, baseVariable: variable, baseUrl: cfg.gateway ? `${cfg.gateway}/${name}${known?.path ?? ""}` : null, keyVariable: known?.key ?? null };
  });
}

/** The variables a command needs: the gateway's, a minted Cloudflare token, and the values of `services`. */
async function variables(cfg, grant, services = []) {
  const values = {};
  if (grant.gatewayToken) {
    if (!cfg.gateway) throw new Failure("no_gateway", "The gateway's address is not set. Ask the person for it and run: setup --issuer <issuer> --gateway https://<their gateway>");
    for (const route of gatewayRoutes(cfg, grant)) {
      values[route.baseVariable] = route.baseUrl;
      if (route.keyVariable) values[route.keyVariable] = grant.gatewayToken;
    }
    values.SHIPKEY_GATEWAY_URL = cfg.gateway;
    values.SHIPKEY_GATEWAY_TOKEN = grant.gatewayToken;
  }
  if (grant.cloudflareToken) {
    values.CLOUDFLARE_API_TOKEN = grant.cloudflareToken;
    if (grant.cloudflareAccountId) values.CLOUDFLARE_ACCOUNT_ID = grant.cloudflareAccountId;
  }
  for (const service of services) {
    const answer = await http("GET", `${cfg.issuer}/services/${encodeURIComponent(service)}/env?format=json`, {
      headers: { "x-cloud-grant-token": grant.token, authorization: `Bearer ${grant.token}` }
    });
    if (answer.status !== 200 || !answer.data || typeof answer.data !== "object") throw refuse(answer, "The issuer");
    for (const [key, value] of Object.entries(answer.data)) if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) values[key] = String(value);
  }
  return values;
}

const shellQuote = (value) => `'${String(value).replaceAll("'", `'\\''`)}'`;
const isSecret = (name) => !/(_URL|_ACCOUNT_ID)$/.test(name);

function liveGrant(cfg) {
  const grant = grantFor(cfg);
  if (!live(grant)) {
    throw new Failure("no_grant", "There is no live grant. Run `ensure`; if it prints an approval link, give that to the person and run `wait`.", 3);
  }
  return grant;
}

// ---------------------------------------------------------------------------------------------------------------
// Commands

const commands = {
  async setup(flags) {
    if (!flags.issuer) throw new Failure("usage", "setup --issuer https://<issuer> [--gateway https://<gateway>] [--env <name>] [--profile <name>] [--app-url <url>]", 2);
    const given = baseUrl(flags.issuer, "--issuer");
    const origin = new URL(given).origin;
    const saved = read("config.json") ?? {};
    const next = { issuer: given, name: null, rpId: null, apps: [], deployApprovals: null, gatewayAudience: null };
    // The issuer says what it is at the root of its domain. One that does not (an older issuer) is asked directly.
    const about = await http("GET", `${origin}/.well-known/shipkey.json`);
    if (about.status === 200 && about.data?.version === 1 && typeof about.data.api === "string") {
      const api = baseUrl(about.data.api, "the issuer's api");
      if (new URL(api).origin !== origin) throw new Failure("issuer_mismatch", `${origin} says its API is at another origin (${new URL(api).origin}); use that address if you trust it`);
      Object.assign(next, {
        issuer: api,
        name: String(about.data.name ?? "").slice(0, 80) || null,
        rpId: about.data.rpId ?? null,
        apps: Array.isArray(about.data.apps) ? about.data.apps.filter((app) => typeof app === "string") : [],
        deployApprovals: Boolean(about.data.deployApprovals),
        gatewayAudience: about.data.gatewayAudience ?? null
      });
    } else {
      const health = await http("GET", `${given}/healthz`);
      if (health.status !== 200 || health.data?.service !== "shipkey-issuer") {
        throw new Failure("not_an_issuer", `${given} does not answer as a shipkey issuer. Check the address with the person (it is where they approve requests).`);
      }
    }
    // The gateway: named, kept from before, or the audience when that is a host that answers as a gateway.
    let gateway = flags.gateway ? baseUrl(flags.gateway, "--gateway") : saved.issuer === next.issuer ? saved.gateway ?? null : null;
    let gatewayFound = null;
    if (!gateway && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(next.gatewayAudience ?? "")) {
      const guess = `https://${next.gatewayAudience}`;
      const health = await http("GET", `${guess}/healthz`).catch(() => null);
      if (health?.status === 200 && health.data?.service === "shipkey-gateway") [gateway, gatewayFound] = [guess, "audience"];
    }
    if (gateway && !gatewayFound) {
      const health = await http("GET", `${gateway}/healthz`).catch(() => null);
      gatewayFound = health?.status === 200 && health.data?.service === "shipkey-gateway" ? "checked" : "unchecked";
    }
    const env = flags.env ?? (saved.issuer === next.issuer ? saved.env : undefined) ?? envName();
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(env)) throw new Failure("invalid_env", "--env: lowercase letters, digits and dashes");
    const appUrl = flags["app-url"] ? baseUrl(flags["app-url"], "--app-url") : saved.appUrl ?? null;
    const profile = flags.profile ?? (saved.issuer === next.issuer ? saved.profile : null) ?? null;
    if (saved.issuer && saved.issuer !== next.issuer) {
      remove("grant.json");
      remove("pending.json");
    }
    write("config.json", { ...next, gateway, env, profile, appUrl });
    say(flags, { ok: true, ...next, gateway, gatewayCheck: gatewayFound, env, profile, appUrl }, [
      `Issuer:   ${next.issuer}${next.name ? ` (${next.name})` : ""}`,
      `Gateway:  ${gateway ?? "not set (ask the person for its address: setup --issuer … --gateway https://…)"}${gatewayFound === "unchecked" ? " (it did not answer as a shipkey gateway; check the address)" : ""}`,
      `Environment name: ${env}${profile ? `, profile ${profile}` : ""}`,
      `Phone app: ${next.apps.length ? "this deployment's approval links open in the shipkey app" : "this deployment names no app; approvals happen on its page (the app opens that page)"}`,
      "",
      "Next: `ensure` asks for a grant and prints the approval link for the person."
    ].join("\n"));
  },

  async request(flags) {
    const cfg = config();
    let pending = waitingFor(cfg);
    let reused = false;
    if (pending && !flags.new) {
      const state = await collect(cfg);
      if (state.state === "issued") return commands.status(flags);
      reused = state.state === "pending";
      if (!reused) pending = null;
    } else pending = null;
    if (!pending) {
      const grant = grantFor(cfg);
      pending = await ask(cfg, {
        note: flags.note,
        enrollCode: flags["enroll-code"] ?? process.env.SHIPKEY_ENROLL_CODE,
        renewWith: live(grant) ? grant : undefined
      });
    }
    if (pending.status === "approved") {
      // Inside the window the owner already approved: nothing to ask.
      const state = await collect(cfg);
      if (state.state === "issued") return commands.status(flags);
    }
    return showPending(cfg, pending, flags, reused);
  },

  async wait(flags) {
    const cfg = config();
    const seconds = Number(flags.timeout ?? 300);
    const result = await waitFor(cfg, Number.isFinite(seconds) ? seconds : 300);
    return report(cfg, result, flags);
  },

  async ensure(flags) {
    const cfg = config();
    const mine = grantFor(cfg);
    const margin = Math.max(0, Number(process.env.SHIPKEY_RENEW_MINUTES ?? 60)) * 60_000;
    if (live(mine) && left(mine.expiresAt) > margin) return commands.status(flags);
    // Something already waits: its answer first.
    let result = await collect(cfg);
    const waited = result.state === "pending";
    // The person said no (or took the environment away): that is the answer, not a reason to ask once more.
    if (result.state === "ended" && ["rejected", "revoked"].includes(result.status)) return report(cfg, result, flags);
    if (result.state === "none" || result.state === "ended") {
      try {
        const pending = await ask(cfg, { note: flags.note, enrollCode: flags["enroll-code"] ?? process.env.SHIPKEY_ENROLL_CODE, renewWith: live(mine) ? mine : undefined });
        result = pending.status === "approved" ? await collect(cfg) : { state: "pending", pending };
      } catch (error) {
        // A grant renews once with its token. The one in hand still works until it expires.
        if (error instanceof Failure && error.code === "already_renewed" && live(mine)) return commands.status(flags);
        throw error;
      }
    }
    const seconds = Number(flags.wait ?? 0);
    if (result.state === "pending" && seconds > 0) {
      if (!flags.json) process.stdout.write(`${showPendingText(cfg, result.pending, flags, waited).text}\n\nWaiting up to ${seconds} s for the decision…\n`);
      result = await waitFor(cfg, seconds);
      if (result.state === "pending") {
        // Shown above already; the exit code says it still waits.
        if (flags.json) return showPending(cfg, result.pending, flags, true);
        process.stdout.write("Still waiting. Run `wait` again once the person approved.\n");
        return 2;
      }
    }
    return report(cfg, result, flags, waited);
  },

  async status(flags) {
    const cfg = config({ required: false });
    if (!cfg.issuer) {
      say(flags, { setUp: false }, "Not set up. Ask the person for their shipkey issuer's address, then: setup --issuer https://<issuer>");
      return 0;
    }
    const mine = grantFor(cfg);
    const waiting = waitingFor(cfg);
    const summary = mine ? grantSummary(mine) : null;
    const lines = [
      `Issuer:   ${cfg.issuer}${cfg.name ? ` (${cfg.name})` : ""}`,
      `Gateway:  ${cfg.gateway ?? "not set"}`,
      `Environment name: ${cfg.env}${cfg.profile ? `, profile ${cfg.profile}` : ""}`
    ];
    if (summary) {
      lines.push(summary.live
        ? `Grant:    ${summary.id} (${summary.env}), live for ${duration(left(summary.expiresAt))} more${summary.renewUntil && left(summary.renewUntil) > 0 ? `; renews without the person for ${duration(left(summary.renewUntil))}` : ""}`
        : `Grant:    ${summary.id} expired; run \`ensure\``);
      if (summary.live) {
        if (summary.gatewayProviders.length) lines.push(`  gateway: ${summary.gatewayProviders.join(" ")}`);
        if (summary.services.length) lines.push(`  values:  ${summary.services.join(" ")} (exec --service <name>)`);
        if (summary.cloudflare) lines.push(`  cloudflare token: ${summary.cloudflare}`);
        if (summary.jwtAudiences.length) lines.push(`  jwt for: ${summary.jwtAudiences.join(" ")}`);
        if (summary.sealKeys.length) lines.push(`  seal keys: ${summary.sealKeys.join(" ")}`);
      }
    } else lines.push("Grant:    none; run `ensure`");
    if (waiting) lines.push(`Waiting:  request ${waiting.id}, check code ${waiting.code}: ${approvalLink(cfg, waiting)}`);
    say(flags, {
      setUp: true, issuer: cfg.issuer, name: cfg.name, gateway: cfg.gateway, env: cfg.env, profile: cfg.profile,
      grant: summary,
      pending: waiting ? { id: waiting.id, code: waiting.code, link: approvalLink(cfg, waiting) } : null
    }, lines.join("\n"));
    return 0;
  },

  async gateway(flags, args) {
    const cfg = config();
    const grant = grantFor(cfg);
    const mine = live(grant) ? grant : null;
    const routes = gatewayRoutes(cfg, mine);
    let health = null;
    let token = null;
    if (args[0] === "check") {
      if (!cfg.gateway) throw new Failure("no_gateway", "The gateway's address is not set: setup --issuer <issuer> --gateway https://<gateway>");
      const answer = await http("GET", `${cfg.gateway}/healthz`).catch((error) => ({ status: 0, data: null, error }));
      health = answer.status === 200 && answer.data?.service === "shipkey-gateway" ? "up" : answer.status === 0 ? "unreachable" : "not_a_gateway";
      if (health === "up" && mine?.gatewayToken && routes.length) {
        // Any request tells whether the token passes: the gateway refuses a bad one itself, before any provider.
        const probe = await http("GET", `${cfg.gateway}/${routes[0].provider}/`, { headers: { authorization: `Bearer ${mine.gatewayToken}` } }).catch(() => null);
        const refused = ["grant_token_invalid", "grant_token_required", "grant_revoked"].includes(probe?.data?.error);
        token = !probe ? "unknown" : refused ? probe.data.error : "accepted";
      }
    }
    const lines = [`Gateway: ${cfg.gateway ?? "not set (setup --issuer <issuer> --gateway https://<gateway>)"}`];
    if (health) lines.push(`  ${health === "up" ? "it is up" : health === "unreachable" ? "it cannot be reached" : "this address does not answer as a shipkey gateway"}${token ? `; this grant's token: ${token}` : ""}`);
    if (!mine) lines.push("No live grant: run `ensure` first.");
    else if (!routes.length) lines.push("This grant has no gateway providers.");
    else {
      lines.push("", "Use the grant's gateway token as the API key and these as the base URLs (`exec -- <command>` sets them all):", "");
      for (const route of routes) lines.push(`  ${route.provider.padEnd(15)} ${route.baseVariable}=${route.baseUrl ?? "<gateway>/" + route.provider}${route.keyVariable ? `   key: ${route.keyVariable}` : ""}`);
    }
    say(flags, { gateway: cfg.gateway, health, token, routes }, lines.join("\n"));
    return health && health !== "up" ? 1 : token && token !== "accepted" && token !== "unknown" ? 1 : 0;
  },

  async env(flags) {
    const cfg = config();
    const grant = liveGrant(cfg);
    const values = await variables(cfg, grant, [flags.service].flat().filter(Boolean));
    const format = flags.format ?? "shell";
    const real = (name) => (flags.export || flags.write || !isSecret(name) ? values[name] : "<hidden>");
    const render = () => {
      if (format === "json") return `${JSON.stringify(Object.fromEntries(Object.keys(values).map((name) => [name, real(name)])), null, 2)}\n`;
      if (format === "dotenv") return Object.keys(values).map((name) => `${name}=${JSON.stringify(real(name))}\n`).join("");
      if (format === "shell") return Object.keys(values).map((name) => `export ${name}=${shellQuote(real(name))}\n`).join("");
      throw new Failure("usage", "--format shell, dotenv or json", 2);
    };
    if (flags.write) {
      const target = path.resolve(flags.write);
      fs.writeFileSync(target, render(), { mode: 0o600 });
      fs.chmodSync(target, 0o600);
      say(flags, { written: target, variables: Object.keys(values), expiresAt: grant.expiresAt }, `Wrote ${Object.keys(values).length} variables to ${target} (yours alone to read). They stop working at ${grant.expiresAt}; keep the file out of git.`);
      return 0;
    }
    process.stdout.write(render());
    if (!flags.export && format === "shell") process.stdout.write("# Values are hidden. Run a command with them: exec -- <command>   (or, in a shell: eval \"$(… env --export)\")\n");
    return 0;
  },

  async exec(flags, args) {
    const cfg = config();
    if (!args.length) throw new Failure("usage", "exec [--service <name>] -- <command> [arguments]", 2);
    const grant = liveGrant(cfg);
    const values = await variables(cfg, grant, [flags.service].flat().filter(Boolean));
    return new Promise((resolve) => {
      const child = spawn(args[0], args.slice(1), { stdio: "inherit", env: { ...process.env, ...values } });
      child.on("error", (error) => {
        process.stderr.write(`shipkey-agent: could not run ${args[0]}: ${error.code ?? error.message}\n`);
        resolve(127);
      });
      child.on("exit", (code, signal) => resolve(signal ? 128 : code ?? 1));
    });
  },

  async link(flags, args) {
    const cfg = config({ required: false });
    const text = args.join(" ");
    if (!text) throw new Failure("usage", "link <an approval link, a check code, a deploy approval id, or text that holds a link>", 2);
    let link = findLink(text, { loopback: true });
    if (!link && cfg.issuer) {
      const code = checkCode(text);
      const id = /^ca-[0-9a-f]{24}$/.test(text.trim()) ? text.trim() : null;
      if (code) link = parseLink(linkFor(cfg.issuer, "grant", code), { loopback: true });
      else if (id) link = parseLink(linkFor(cfg.issuer, "deploy", id), { loopback: true });
    }
    if (!link) {
      throw new Failure("not_a_link", cfg.issuer
        ? "That holds no shipkey approval link, check code or deploy approval id."
        : "That holds no shipkey approval link. (A bare check code or approval id needs `setup` first, to know the issuer.)");
    }
    const known = cfg.issuer ? { ...cfg } : { issuer: link.api, apps: [] };
    // Whether the app opens this link is the link's own issuer's to say, not the configured one's.
    if (!cfg.issuer || new URL(cfg.issuer).origin !== link.origin) {
      const about = await http("GET", `${link.origin}/.well-known/shipkey.json`).catch(() => null);
      known.issuer = link.api;
      known.apps = about?.status === 200 && Array.isArray(about.data?.apps) ? about.data.apps : [];
    }
    const what = link.kind === "grant" ? `A grant request, check code ${link.value}` : link.kind === "deploy" ? `A deploy approval, ${link.value}` : "A pairing link";
    const shown = present(known, link.url, flags, [`${what}, at ${link.api}.`, link.kind === "pair" ? "Give the person this link. Opened on their phone, it pairs the shipkey app with this issuer; they confirm with their passkey:" : "Give the person this link. They approve or reject it with their passkey:"]);
    say(flags, { kind: link.kind, value: link.value, issuer: link.api, link: link.url, opensIn: shown.opensIn, opened: shown.opened }, shown.text);
    return 0;
  },

  async deploy(flags, args) {
    const cfg = config({ required: false });
    const text = args.join(" ");
    let link = findLink(text, { loopback: true });
    if (!link && cfg.issuer && /^ca-[0-9a-f]{24}$/.test(text.trim())) link = parseLink(linkFor(cfg.issuer, "deploy", text.trim()), { loopback: true });
    if (!link || link.kind !== "deploy") throw new Failure("usage", "deploy <a deploy approval link (…/deploy#ca-…) or its id> [--wait <seconds>]", 2);
    const view = async () => {
      const answer = await http("POST", `${link.api}/ci/approvals/${link.value}`, { body: {} });
      if (answer.status !== 200 || !answer.data?.status) throw refuse(answer, "The issuer");
      return answer.data;
    };
    let approval = await view();
    const until = now() + Math.max(0, Number(flags.wait ?? 0)) * 1000;
    const interval = Math.max(0.05, Number(process.env.SHIPKEY_POLL_SECONDS) || 5) * 1000;
    while (approval.status === "pending" && now() + interval <= until) {
      await sleep(interval);
      approval = await view();
    }
    const words = {
      pending: "waits for the owner's passkey",
      approved: "is approved; the workflow gets its token the next time it asks",
      used: "was approved and its token was handed out",
      rejected: "was rejected; this commit gets no token (a new commit asks again)",
      lapsed: "lapsed without an answer; run the workflow again to ask again"
    };
    const lines = [
      `Deploy approval ${approval.id} ${words[approval.status] ?? `is ${approval.status}`}.`,
      `  rule ${approval.rule}, ${approval.repository}@${String(approval.sha ?? "").slice(0, 12)} (${approval.ref})${approval.actor ? `, started by ${approval.actor}` : ""}`
    ];
    let shown = null;
    if (approval.status === "pending") {
      const about = await http("GET", `${link.origin}/.well-known/shipkey.json`).catch(() => null);
      shown = present({ issuer: link.api, apps: about?.status === 200 && Array.isArray(about.data?.apps) ? about.data.apps : [] }, link.url, flags, [...lines, "", "Tell the person a deploy waits for them, with this link. Do not look for another way to deploy."]);
    }
    say(flags, { ...approval, link: link.url, opensIn: shown?.opensIn ?? null }, shown?.text ?? lines.join("\n"));
    return approval.status === "pending" ? 2 : approval.status === "approved" || approval.status === "used" ? 0 : 1;
  },

  async app(flags) {
    const cfg = config({ required: false });
    const named = cfg.apps ?? [];
    const install = cfg.appUrl ?? APP_SOURCE;
    const lines = [
      "shipkey for iOS: approve what your agents ask for on your phone, with a passkey and Face ID.",
      "",
      cfg.appUrl
        ? `Install it (this deployment's link): ${cfg.appUrl}`
        : `There is no public App Store listing yet. The deployment's owner invites testers through TestFlight; the source, and how to build your own, is at ${APP_SOURCE}`,
      "",
      !cfg.issuer ? "No deployment is set up here yet (`setup --issuer …`), so nothing can be said about its links."
        : named.length
          ? `Your issuer (${new URL(cfg.issuer).host}) names an app (${named.join(", ")}): with that build installed, approval links open in the app and it uses your passkey directly.`
          : `Your issuer (${new URL(cfg.issuer).host}) names no app, so its links open its approval page. The app still opens them (scan or paste): it shows the issuer's own page inside the app. To approve natively, set APPLE_APP_IDS on the issuer to your build of the app.`,
      "",
      "Once it is installed: open any approval link on the phone, scan its QR code in the app, or paste the link or the check code on the app's first screen."
    ];
    const opened = flags.open ? opener(install) : null;
    const code = qr(install, flags);
    say(flags, { install, source: APP_SOURCE, issuerNamesApp: named.length > 0, apps: named, opened }, [...lines, ...(code ? ["", code] : [])].join("\n"));
    return 0;
  },

  async pair(flags) {
    const cfg = config();
    const link = linkFor(cfg.issuer, "pair");
    const page = await http("GET", link, { headers: { accept: "text/html" } });
    if (page.status !== 200 || !/<html/i.test(page.text)) {
      throw new Failure("no_pairing", `${new URL(cfg.issuer).host} has no pairing page (it answered ${page.status}). Pairing needs a newer issuer; until then the app is opened by an approval link.`);
    }
    const shown = present(cfg, link, flags, [
      `Pairing the shipkey app with ${cfg.name ? `${cfg.name} (${new URL(cfg.issuer).host})` : new URL(cfg.issuer).host}.`,
      "A paired phone is told when a request waits and lists what is waiting; every decision still needs the passkey.",
      "Give the person this link. On the phone it opens the app (0.2.0 or later), which asks for their passkey once:"
    ]);
    say(flags, { kind: "pair", issuer: cfg.issuer, link, opensIn: shown.opensIn, opened: shown.opened }, shown.text);
    return 0;
  },

  async forget(flags) {
    remove("grant.json");
    remove("pending.json");
    say(flags, { ok: true }, "Dropped the local grant and request. The grant itself lives until it expires; only its owner can revoke it (the issuer's page, Grants).");
    return 0;
  }
};

function showPendingText(cfg, pending, flags, reused) {
  const link = approvalLink(cfg, pending);
  return {
    link,
    ...present(cfg, link, flags, [
      `${reused ? "A request already waits" : "Asked"} for a grant as "${pending.env}"${pending.profile ? ` (profile ${pending.profile})` : ""}. Check code: ${pending.code}`,
      "Give the person this link. They check that the code matches and approve with their passkey:"
    ])
  };
}

function showPending(cfg, pending, flags, reused) {
  const shown = showPendingText(cfg, pending, flags, reused);
  say(flags, { status: "pending", id: pending.id, env: pending.env, code: pending.code, link: shown.link, opensIn: shown.opensIn, opened: shown.opened }, `${shown.text}\n\nThen run \`wait\`. An unanswered request lapses (a new environment's after about 30 minutes).`);
  return 2;
}

function report(cfg, result, flags, reused = true) {
  if (result.state === "issued") return commands.status(flags);
  if (result.state === "pending") return showPending(cfg, result.pending, flags, reused);
  if (result.state === "none") {
    say(flags, { status: "none" }, "Nothing waits. Run `ensure` (or `request`).");
    return 1;
  }
  const why = { rejected: "The person rejected the request.", lapsed: "The request lapsed without an answer.", revoked: "The environment was revoked." }[result.status]
    ?? result.message ?? `The request ended (${result.status}).`;
  say(flags, { status: result.status, message: why }, `${why} Do not ask again by yourself unless the person wants you to.`);
  return 1;
}

// ---------------------------------------------------------------------------------------------------------------

const BOOLEAN = new Set(["json", "open", "no-qr", "invert", "export", "new", "help", "version"]);

export function parseArgs(argv) {
  const flags = {};
  const args = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      args.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith("--") || arg.length < 3) {
      args.push(arg);
      continue;
    }
    const [name, inline] = arg.slice(2).split(/=(.*)/s);
    if (BOOLEAN.has(name)) flags[name] = true;
    else {
      const value = inline ?? argv[++i];
      if (value === undefined) throw new Failure("usage", `--${name} needs a value`, 2);
      flags[name] = Object.hasOwn(flags, name) ? [flags[name], value].flat() : value;
    }
  }
  return { flags, args };
}

const USAGE = `shipkey-agent ${VERSION}: grants, approval links and the gateway of a shipkey deployment, for a coding agent.

  setup --issuer <url> [--gateway <url>] [--env <name>] [--profile <name>] [--app-url <url>]
  ensure [--wait <seconds>]      a live grant: reuse, renew, collect or ask (prints the approval link)
  request [--note <text>]        ask for a grant
  wait [--timeout <seconds>]     until the person decided
  status                         the deployment, the grant, what waits
  gateway [check]                the gateway's base URLs for this grant
  exec [--service <name>] -- <command>
  env [--export] [--format shell|dotenv|json] [--write <file>]
  link <link | check code | approval id | text>   an approval link the person can open, with a QR code
  deploy <link | id> [--wait <seconds>]            a deploy approval's state
  app                            how the person gets the shipkey app
  pair                           the link and QR code that pair the app with the issuer
  forget                         drop the local grant

  --json  --open  --no-qr  --qr-svg <file>  --invert
Exit codes: 0 done, 2 waiting for the person, 3 no live grant, 1 anything else.
${DOCS}
`;

export async function main(argv) {
  const [command, ...rest] = argv;
  let flags = {};
  try {
    // A command run by `exec` keeps its own flags: only what comes before the command is ours.
    const cut = command === "exec" ? rest.findIndex((arg, i) => arg === "--" || (!arg.startsWith("--") && rest[i - 1] !== "--service")) : -1;
    const parsed = parseArgs(cut >= 0 ? rest.slice(0, cut) : rest);
    flags = parsed.flags;
    const args = cut >= 0 ? rest.slice(rest[cut] === "--" ? cut + 1 : cut) : parsed.args;
    if (!command || command === "help" || command === "--help" || flags.help) {
      process.stdout.write(USAGE);
      return 0;
    }
    if (command === "--version" || command === "version") {
      process.stdout.write(`${VERSION}\n`);
      return 0;
    }
    if (!Object.hasOwn(commands, command)) throw new Failure("usage", `Unknown command "${command}". Run with --help.`, 2);
    return (await commands[command](flags, args)) ?? 0;
  } catch (error) {
    if (!(error instanceof Failure)) throw error;
    if (flags.json) process.stdout.write(`${JSON.stringify({ error: error.code, message: error.message })}\n`);
    else process.stderr.write(`shipkey-agent: ${error.message}\n`);
    return error.exit;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    process.stderr.write(`shipkey-agent: ${error?.stack ?? error}\n`);
    process.exitCode = 1;
  });
}
