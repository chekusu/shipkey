// The deploy part of a plan: the product's Workers can be deployed from Hayabuild (a merge to main deploys production,
// a push to stage deploys stage), with no key in the repository or in Hayabuild. After the owner's approval the
// provisioner
//   1. creates each Worker that does not exist yet, as a placeholder that answers 503 until the first deploy (an
//      existing Worker is never changed);
//   2. adds the secrets the plan names that the Worker does not have yet, each a fresh random value that no one sees
//      (wrangler deploy keeps a Worker's secrets, so CI never needs to know them);
//   3. creates the D1 databases and R2 buckets the plan names, for production and (with "-stage") for stage, that do
//      not exist yet (an existing one is never changed);
//   4. looks up the zones the Workers' routes and custom domains are on;
//   5. signs the list of every approved deploy (the Workers' ids, the zones' ids) with this provisioner's key and
//      writes it into DEPLOY_RULES_STORE, a KV namespace the issuer reads. The issuer turns each entry into a CI rule
//      for a Hayabuild job token of that repository, branch and check (packages/issuer/src/provisioned.ts): a
//      Cloudflare token for those Workers and zones (and D1 and Containers, which Cloudflare grants only for the whole account),
//      always after the owner's passkey approves the commit.
// Each step looks first and only adds what is missing; what waits (a zone whose domain is still registering) is tried
// again by the cron.

import { b64urlEncode, randomB64, type SigningKey } from "../../issuer/src/crypto";

export class DeploySpecError extends Error {}

export interface DeploySpec {
  repo: string;            // the repository as asked: https://git.chekusu.com/chekusu/acme
  repository: string;      // the name Hayabuild's job token carries: forgejo:chekusu/acme (owner/name on GitHub)
  gitServer: string;       // the server it is on (the token's git_server): https://git.chekusu.com
  production: string;      // the Worker a merge to main deploys (hayabuild.json check "deploy")
  stage: string | null;    // the Worker a push to stage deploys (check "deploy-stage"); null: none
  zones: string[];         // zones the Workers' routes and custom domains are on
  d1: boolean;             // the deploy applies D1 migrations: D1 Write, which Cloudflare gives for the whole account only
  containers?: true;       // the deploy pushes container images: Containers Write, for the whole account only (absent: no)
  secrets: string[];       // secrets each Worker gets once, as a random value no one sees
  databases?: string[];    // D1 databases to create: each name for production, <name>-stage for stage (absent: none)
  buckets?: string[];      // R2 buckets to create, named the same way (absent: none)
}

export interface DeployStoreWriter {
  put(key: string, value: string): Promise<void>;
}

export interface DeployCloudflare {
  api: string;
  accountId: string;
  token: string;
}

// What each step did: per Worker "<worker>" (created | present | error: …) and "<worker>:secrets" (added N | present |
// error: …), and "zones" (found | waiting: … | error: …).
export type DeploySteps = Record<string, string>;

// What the setup found: the Workers' ids (script tags) and the zones' ids, by name.
export interface DeployResolved {
  workers: Record<string, string>;
  zones: Record<string, string>;
  databases?: Record<string, string>;   // D1 database name -> id, for wrangler.jsonc
}

// One CI rule as the issuer reads it: the issuer decides everything else (passkey approval, isolation, permissions).
export interface DeployRuleEntry {
  name: string;            // p-<worker>
  request: string;         // the request whose approval made it
  product: string;
  repository: string;
  gitServer: string;
  ref: string;             // refs/heads/main | refs/heads/stage
  check: string;           // deploy | deploy-stage
  worker: string;          // the Worker's name, for people
  workerId: string;        // its id (script tag): what the token is limited to
  zones: string[];         // zone ids
  d1: boolean;
  containers?: true;       // absent: no
}

export const DEPLOY_SIGNING_CONTEXT = "shipkey-deploy-rules:v1.";
export const DEPLOY_CHECKS = { production: { ref: "refs/heads/main", check: "deploy" }, stage: { ref: "refs/heads/stage", check: "deploy-stage" } } as const;

// At most 61 characters: the rule is named p-<worker>, and rule names have at most 63.
const NAME = /^[a-z0-9][a-z0-9-]{0,60}$/;
const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
// D1 and R2 names, with room for "-stage" (R2 bucket names have 3-63 characters).
const STORE_NAME = /^[a-z0-9][a-z0-9-]{1,55}[a-z0-9]$/;
const PATH_PART = /^[A-Za-z0-9_.-]{1,100}$/;
// The servers Hayabuild builds from, and the source id its job tokens put before owner/name there. GitHub has none.
export const DEFAULT_DEPLOY_SOURCES: Record<string, string> = { "https://github.com": "", "https://git.chekusu.com": "forgejo" };

// The deploy block of a request, normalized; null when there is none.
export function parseDeploySpec(raw: unknown, worker: string, opts: { sources?: Record<string, string>; protectedWorkers?: string[] } = {}): DeploySpec | null {
  if (raw === undefined || raw === null || raw === false) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new DeploySpecError("deploy: an object {repo, …}");
  const r = raw as Record<string, unknown>;
  let url: URL;
  try { url = new URL(String(r.repo ?? "")); } catch { throw new DeploySpecError("deploy.repo: the repository's https URL, e.g. https://git.chekusu.com/chekusu/acme"); }
  const parts = url.pathname.replace(/\.git$/, "").split("/").filter(Boolean);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || parts.length !== 2 || !parts.every((p) => PATH_PART.test(p))) {
    throw new DeploySpecError("deploy.repo: the repository's https URL, e.g. https://git.chekusu.com/chekusu/acme");
  }
  const sources = opts.sources ?? DEFAULT_DEPLOY_SOURCES;
  const gitServer = url.origin;
  if (!(gitServer in sources)) throw new DeploySpecError(`deploy.repo: Hayabuild deploys are offered for ${Object.keys(sources).join(", ")}`);
  const source = sources[gitServer];
  const path = `${parts[0]}/${parts[1]}`;
  const production = String(r.production ?? worker);
  if (!NAME.test(production)) throw new DeploySpecError("deploy.production: a Worker name of at most 61 characters");
  const stage = r.stage === null || r.stage === false ? null : String(r.stage ?? `${production}-stage`);
  if (stage !== null && (!NAME.test(stage) || stage === production)) throw new DeploySpecError("deploy.stage: a Worker name (at most 61 characters) other than production's, or null");
  const guarded = (opts.protectedWorkers ?? []).find((w) => w === production || w === stage);
  if (guarded) throw new DeploySpecError(`deploy: ${guarded} is not provisioned here`);
  const zones = [...new Set((Array.isArray(r.zones) ? r.zones : []).map((z) => String(z).trim().toLowerCase().replace(/\.$/, "")))].sort();
  if (zones.length > 5 || zones.some((z) => !HOST.test(z))) throw new DeploySpecError("deploy.zones: up to 5 zones (the domains the Workers' routes are on)");
  if (r.d1 !== undefined && typeof r.d1 !== "boolean") throw new DeploySpecError("deploy.d1: true or false");
  if (r.containers !== undefined && typeof r.containers !== "boolean") throw new DeploySpecError("deploy.containers: true or false");
  const secrets = [...new Set((Array.isArray(r.secrets) ? r.secrets : []).map(String))].sort();
  if (secrets.length > 10 || secrets.some((s) => !SECRET_NAME.test(s))) throw new DeploySpecError("deploy.secrets: up to 10 secret names (A-Z, 0-9, _)");
  if (secrets.some((s) => s.endsWith("GATEWAY_TOKEN"))) throw new DeploySpecError("deploy.secrets: the gateway token is written by the plan itself, not generated");
  const names = (field: "databases" | "buckets") => {
    const list = [...new Set((Array.isArray(r[field]) ? r[field] as unknown[] : []).map(String))].sort();
    if (r[field] !== undefined && !Array.isArray(r[field])) throw new DeploySpecError(`deploy.${field}: a list of names`);
    if (list.length > 4 || list.some((n) => !STORE_NAME.test(n) || n.endsWith("-stage"))) {
      throw new DeploySpecError(`deploy.${field}: up to 4 names of 3-57 a-z, 0-9 and -, without -stage (stage gets <name>-stage)`);
    }
    return list;
  };
  const databases = names("databases");
  const buckets = names("buckets");
  // A deploy that creates a database also applies its migrations.
  const d1 = r.d1 === true || databases.length > 0;
  return {
    repo: `${gitServer}/${path}`, repository: source ? `${source}:${path}` : path, gitServer, production, stage, zones, d1, secrets,
    ...(r.containers === true ? { containers: true as const } : {}),
    ...(databases.length ? { databases } : {}), ...(buckets.length ? { buckets } : {})
  };
}

// The form the plan hash covers. containers, databases and buckets only when there are any, so earlier plans hash as before.
export const deployCanonical = (d: DeploySpec) =>
  JSON.stringify({
    repo: d.repo, repository: d.repository, gitServer: d.gitServer, production: d.production, stage: d.stage, zones: d.zones, d1: d.d1, secrets: d.secrets,
    ...(d.containers ? { containers: true } : {}),
    ...(d.databases?.length ? { databases: d.databases } : {}), ...(d.buckets?.length ? { buckets: d.buckets } : {})
  });

// The D1 databases and R2 buckets of a plan by their final names: production's as named, stage's with "-stage".
export const deployStores = (d: DeploySpec) => {
  const both = (names: string[]) => names.flatMap((n) => [n, ...(d.stage ? [`${n}-stage`] : [])]);
  return { databases: both(d.databases ?? []), buckets: both(d.buckets ?? []) };
};

export const deployWorkers = (d: DeploySpec) => [{ worker: d.production, ...DEPLOY_CHECKS.production }, ...(d.stage ? [{ worker: d.stage, ...DEPLOY_CHECKS.stage }] : [])];

// ---- Cloudflare ----------------------------------------------------------------------------------------------------

async function call(f: typeof fetch, cf: DeployCloudflare, method: string, path: string, body?: BodyInit, type?: string): Promise<{ status: number; data: any }> {
  const res = await f(`${cf.api}${path}`, {
    method, headers: { authorization: `Bearer ${cf.token}`, ...(type ? { "content-type": type } : {}) }, body, redirect: "manual",
    signal: AbortSignal.timeout(20_000)
  });
  if (res.status >= 300 && res.status < 400) throw new Error(`Cloudflare answered a redirect (HTTP ${res.status})`);
  let data: any = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  return { status: res.status, data };
}

const failure = (what: string, r: { status: number; data: any }) => {
  const message = (r.data?.errors ?? []).map((e: any) => e?.message).filter(Boolean).join("; ");
  return new Error(`${what}: HTTP ${r.status}${message ? ` ${message}` : ""}`.slice(0, 200));
};

// The Workers of the account by name -> id (script tag).
async function workerTags(f: typeof fetch, cf: DeployCloudflare): Promise<Map<string, string>> {
  const r = await call(f, cf, "GET", `/accounts/${cf.accountId}/workers/scripts`);
  if (r.status !== 200 || !Array.isArray(r.data?.result)) throw failure("listing Workers", r);
  return new Map(r.data.result.filter((s: any) => s?.id && s?.tag).map((s: any) => [String(s.id), String(s.tag)]));
}

export const PLACEHOLDER = `export default { fetch() { return new Response("Not deployed yet", { status: 503, headers: { "content-type": "text/plain" } }); } };\n`;

async function createPlaceholder(f: typeof fetch, cf: DeployCloudflare, worker: string): Promise<void> {
  const form = new FormData();
  form.append("metadata", new Blob([JSON.stringify({ main_module: "index.js", compatibility_date: "2026-12-01" })], { type: "application/json" }));
  form.append("index.js", new Blob([PLACEHOLDER], { type: "application/javascript+module" }), "index.js");
  const r = await call(f, cf, "PUT", `/accounts/${cf.accountId}/workers/scripts/${encodeURIComponent(worker)}`, form);
  if (r.status < 200 || r.status > 299 || r.data?.success === false) throw failure(`creating ${worker}`, r);
}

async function secretNames(f: typeof fetch, cf: DeployCloudflare, worker: string): Promise<Set<string>> {
  const r = await call(f, cf, "GET", `/accounts/${cf.accountId}/workers/scripts/${encodeURIComponent(worker)}/secrets`);
  if (r.status !== 200 || !Array.isArray(r.data?.result)) throw failure(`listing the secrets of ${worker}`, r);
  return new Set(r.data.result.map((s: any) => String(s?.name ?? "")));
}

async function putSecret(f: typeof fetch, cf: DeployCloudflare, worker: string, name: string, value: string): Promise<void> {
  const r = await call(f, cf, "PUT", `/accounts/${cf.accountId}/workers/scripts/${encodeURIComponent(worker)}/secrets`,
    JSON.stringify({ name, text: value, type: "secret_text" }), "application/json");
  // Cloudflare answers 201 for a secret it adds and 200 for one it replaces.
  if (r.status < 200 || r.status > 299 || r.data?.success === false) throw failure(`adding ${name} to ${worker}`, r);
}

// D1 databases by name -> id (uuid).
async function databaseIds(f: typeof fetch, cf: DeployCloudflare): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let page = 1; page <= 20; page++) {
    const r = await call(f, cf, "GET", `/accounts/${cf.accountId}/d1/database?per_page=100&page=${page}`);
    if (r.status !== 200 || !Array.isArray(r.data?.result)) throw failure("listing D1 databases", r);
    for (const db of r.data.result) if (db?.name && db?.uuid) out.set(String(db.name), String(db.uuid));
    if (r.data.result.length < 100) break;
  }
  return out;
}

async function createDatabase(f: typeof fetch, cf: DeployCloudflare, name: string): Promise<string> {
  const r = await call(f, cf, "POST", `/accounts/${cf.accountId}/d1/database`, JSON.stringify({ name, primary_location_hint: "apac" }), "application/json");
  if (r.status < 200 || r.status > 299 || r.data?.success === false || !r.data?.result?.uuid) throw failure(`creating D1 ${name}`, r);
  return String(r.data.result.uuid);
}

async function bucketExists(f: typeof fetch, cf: DeployCloudflare, name: string): Promise<boolean> {
  const r = await call(f, cf, "GET", `/accounts/${cf.accountId}/r2/buckets/${encodeURIComponent(name)}`);
  if (r.status === 200) return true;
  if (r.status === 404) return false;
  throw failure(`looking up R2 ${name}`, r);
}

async function createBucket(f: typeof fetch, cf: DeployCloudflare, name: string): Promise<void> {
  const r = await call(f, cf, "POST", `/accounts/${cf.accountId}/r2/buckets`, JSON.stringify({ name, locationHint: "apac" }), "application/json");
  if (r.status < 200 || r.status > 299 || r.data?.success === false) throw failure(`creating R2 ${name}`, r);
}

async function zoneId(f: typeof fetch, cf: DeployCloudflare, name: string): Promise<string | null> {
  const r = await call(f, cf, "GET", `/zones?name=${encodeURIComponent(name)}&account.id=${encodeURIComponent(cf.accountId)}`);
  if (r.status !== 200 || !Array.isArray(r.data?.result)) throw failure(`looking up ${name}`, r);
  const zone = r.data.result.find((z: any) => z?.name === name);
  return zone?.id ? String(zone.id) : null;
}

// Runs every step once. Never throws: a step that fails says so in its entry and is tried again later.
export async function runDeploySetup(f: typeof fetch, cf: DeployCloudflare, spec: DeploySpec, before: DeployResolved | null): Promise<{ steps: DeploySteps; resolved: DeployResolved; done: boolean }> {
  const steps: DeploySteps = {};
  const resolved: DeployResolved = { workers: { ...(before?.workers ?? {}) }, zones: { ...(before?.zones ?? {}) } };
  let tags: Map<string, string> | null = null;
  try { tags = await workerTags(f, cf); } catch (err) {
    for (const { worker } of deployWorkers(spec)) steps[worker] = `error: ${(err as Error).message}`;
  }
  for (const { worker } of tags ? deployWorkers(spec) : []) {
    try {
      if (tags!.has(worker)) steps[worker] = "present";
      else {
        await createPlaceholder(f, cf, worker);
        tags = await workerTags(f, cf);
        if (!tags.has(worker)) throw new Error(`${worker} was created but is not listed yet`);
        steps[worker] = "created";
      }
      resolved.workers[worker] = tags!.get(worker)!;
    } catch (err) {
      steps[worker] = `error: ${(err as Error).message}`;
      continue;
    }
    if (!spec.secrets.length) continue;
    try {
      const have = await secretNames(f, cf, worker);
      const missing = spec.secrets.filter((name) => !have.has(name));
      // 32 random bytes each, written straight into the Worker: the value is in no log, row or answer.
      for (const name of missing) await putSecret(f, cf, worker, name, randomB64(32));
      steps[`${worker}:secrets`] = missing.length ? `added ${missing.length}` : "present";
    } catch (err) {
      steps[`${worker}:secrets`] = `error: ${(err as Error).message}`;
    }
  }
  const stores = deployStores(spec);
  if (stores.databases.length) {
    try {
      const ids = await databaseIds(f, cf);
      resolved.databases = { ...(resolved.databases ?? {}) };
      for (const name of stores.databases) {
        try {
          if (ids.has(name)) { resolved.databases[name] = ids.get(name)!; steps[`d1:${name}`] = "present"; continue; }
          resolved.databases[name] = await createDatabase(f, cf, name);
          steps[`d1:${name}`] = "created";
        } catch (err) {
          steps[`d1:${name}`] = `error: ${(err as Error).message}`;
        }
      }
    } catch (err) {
      for (const name of stores.databases) steps[`d1:${name}`] = `error: ${(err as Error).message}`;
    }
  }
  for (const name of stores.buckets) {
    try {
      if (await bucketExists(f, cf, name)) steps[`r2:${name}`] = "present";
      else { await createBucket(f, cf, name); steps[`r2:${name}`] = "created"; }
    } catch (err) {
      steps[`r2:${name}`] = `error: ${(err as Error).message}`;
    }
  }
  if (spec.zones.length) {
    try {
      const missing: string[] = [];
      for (const name of spec.zones) {
        if (resolved.zones[name]) continue;
        const id = await zoneId(f, cf, name);
        if (id) resolved.zones[name] = id;
        else missing.push(name);
      }
      steps.zones = missing.length ? `waiting: ${missing.join(", ")} not on Cloudflare yet` : "found";
    } catch (err) {
      steps.zones = `error: ${(err as Error).message}`;
    }
  }
  const done = Object.values(steps).every((s) => !s.startsWith("error") && !s.startsWith("waiting"));
  return { steps, resolved, done };
}

// The rules of one approved deploy whose Workers (and zones) are known; a Worker not found yet has no rule.
export function deployEntries(request: string, product: string, spec: DeploySpec, resolved: DeployResolved): DeployRuleEntry[] {
  const zones = spec.zones.map((z) => resolved.zones[z]).filter(Boolean);
  if (zones.length !== spec.zones.length) return [];
  return deployWorkers(spec).filter(({ worker }) => resolved.workers[worker]).map(({ worker, ref, check }) => ({
    name: `p-${worker}`, request, product, repository: spec.repository, gitServer: spec.gitServer, ref, check, worker,
    workerId: resolved.workers[worker], zones, d1: spec.d1,
    ...(spec.containers ? { containers: true as const } : {})
  }));
}

// The issuer's envelope: {"doc": base64url(JSON {v, at, rules}), "sig": Ed25519 over "shipkey-deploy-rules:v1." + doc}.
export async function signDeployRules(key: SigningKey, rules: DeployRuleEntry[], at: number): Promise<string> {
  const enc = new TextEncoder();
  const doc = b64urlEncode(enc.encode(JSON.stringify({ v: 1, at, rules })));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key.privateKey, enc.encode(`${DEPLOY_SIGNING_CONTEXT}${doc}`)));
  return JSON.stringify({ doc, sig: b64urlEncode(sig) });
}

// Rows of the request mail and the approval page that describe the deploy part.
export function deployRows(d: DeploySpec | null, zh: boolean): [string, string][] {
  if (!d) return [];
  const rows: [string, string][] = [
    [zh ? "从 Hayabuild 部署" : "Deploys from Hayabuild", d.repo],
    [zh ? "生产" : "Production", zh ? `${d.production}（main 上的 deploy 检查）` : `${d.production} (check "deploy" on main)`]
  ];
  if (d.stage) rows.push([zh ? "预发" : "Stage", zh ? `${d.stage}（stage 上的 deploy-stage 检查）` : `${d.stage} (check "deploy-stage" on stage)`]);
  rows.push([zh ? "部署权限" : "Deploy access", [
    zh ? "只这些 Worker" : "these Workers only",
    ...(d.zones.length ? [zh ? `${d.zones.join("、")} 的路由` : `routes on ${d.zones.join(", ")}`] : []),
    ...(d.d1 ? [zh ? "D1（整个账户，Cloudflare 只能这样给）" : "D1 (the whole account: Cloudflare grants it no narrower)"] : []),
    ...(d.containers ? [zh ? "容器（整个账户，Cloudflare 只能这样给）" : "Containers (the whole account: Cloudflare grants it no narrower)"] : []),
    zh ? "每次部署都要你的 passkey 批准" : "each deploy waits for your passkey"
  ].join(zh ? "；" : "; ")]);
  const stores = deployStores(d);
  if (stores.databases.length) rows.push([zh ? "建 D1 数据库" : "Creates D1 databases", zh ? `${stores.databases.join("、")}（已有的不动）` : `${stores.databases.join(", ")} (existing ones stay)`]);
  if (stores.buckets.length) rows.push([zh ? "建 R2 桶" : "Creates R2 buckets", zh ? `${stores.buckets.join("、")}（已有的不动）` : `${stores.buckets.join(", ")} (existing ones stay)`]);
  if (d.secrets.length) rows.push([zh ? "生成的 secret" : "Generated secrets", zh ? `${d.secrets.join("、")}（随机值，谁都看不到）` : `${d.secrets.join(", ")} (random values no one sees)`]);
  return rows;
}
