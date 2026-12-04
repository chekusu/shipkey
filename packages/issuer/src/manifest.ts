// The grant manifest: what every grant gives. One manifest for all environments, so they all hold the same
// permissions. An approval signs the manifest's hash: a changed manifest needs a new approval, and a renewal is
// only automatic while the manifest is the one that was approved.
//
// {
//   "tokenHours": 12,                 // how long one grant's credentials live (1-72)
//   "renewDays": 7,                   // how long an approval renews without a new one (1-30)
//   "read": { "keys": { "<service>": ["NAME", ...] } },   // values handed out in plaintext (GET /services/<service>/env)
//   "gateway": { "providers": ["openai", ...] },          // a gateway token for these providers
//   "jwt": { "audiences": ["registry.example.com"] },     // an EdDSA JWT for services that trust this issuer
//   "cloudflare": [...], "tailscale": {...}               // minted credentials (README)
//   "seal": { "names": ["browser-profile"] }               // a stable encryption key per name (derived, never stored)
// }

import { sha256b64 } from "./crypto";

export interface CloudflarePolicy {
  scope: "account" | "zones" | "r2-bucket";
  bucket?: string;
  permissions: string[];
}

export interface Manifest {
  version: 1;
  tokenHours: number;
  renewDays: number;
  read: { keys: Record<string, string[]> };
  cloudflare: CloudflarePolicy[];
  tailscale?: { tags: string[] };
  jwt?: { audiences: string[] };
  gateway?: { providers: string[] };
  seal?: { names: string[] };
}

export class ManifestError extends Error {}

function fail(message: string): never {
  throw new ManifestError(`manifest: ${message}`);
}

const SERVICE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const KEY_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const R2_BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

function names(value: unknown, label: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item)) fail(`${label} must be a list of names`);
  return [...new Set(value as string[])].sort();
}

export function normalizeManifest(input: unknown): Manifest {
  let m = input;
  if (typeof m === "string") {
    try { m = JSON.parse(m); } catch { fail("not JSON"); }
  }
  if (!m || typeof m !== "object" || Array.isArray(m)) fail("not an object");
  const o = m as Record<string, any>;
  const hours = Number(o.tokenHours ?? 12);
  const days = Number(o.renewDays ?? 7);
  if (!(hours > 0 && hours <= 72)) fail("tokenHours must be 1-72");
  if (!(days > 0 && days <= 30)) fail("renewDays must be 1-30");
  const read = o.read ?? {};
  if (typeof read !== "object" || Array.isArray(read)) fail("read must be an object");
  for (const field of Object.keys(read)) if (field !== "keys") fail(`read.${field} is not supported (list key names under read.keys)`);
  const keys: Record<string, string[]> = {};
  for (const [service, list] of Object.entries(read.keys ?? {})) {
    if (!SERVICE.test(service)) fail(`read.keys: "${service}" is not a service name`);
    const items = names(list, `read.keys.${service}`);
    if (items.some((name) => !KEY_NAME.test(name))) fail(`read.keys.${service} must be variable names`);
    if (items.length) keys[service] = items;
  }
  const policies = Array.isArray(o.cloudflare) ? o.cloudflare : o.cloudflare?.policies ?? [];
  const cloudflare = (policies as any[]).map((policy, index): CloudflarePolicy => {
    const scope = policy?.scope ?? "account";
    if (!["account", "zones", "r2-bucket"].includes(scope)) fail(`cloudflare.policies[${index}].scope must be account, zones or r2-bucket`);
    const permissions = names(policy.permissions, `cloudflare.policies[${index}].permissions`);
    if (!permissions.length) fail(`cloudflare.policies[${index}] has no permissions`);
    if (scope !== "r2-bucket") return { scope, permissions };
    const bucket = String(policy.bucket ?? "");
    if (!R2_BUCKET.test(bucket)) fail(`cloudflare.policies[${index}].bucket must be an R2 bucket name`);
    return { scope, bucket, permissions };
  });
  const tags = names(o.tailscale?.tags, "tailscale.tags");
  if (tags.some((tag) => !/^tag:[a-z0-9-]+$/.test(tag))) fail("tailscale.tags must look like tag:name");
  if (o.tailscale && !tags.length) fail("tailscale needs at least one tag");
  const audiences = names(o.jwt?.audiences, "jwt.audiences");
  if (o.jwt && !audiences.length) fail("jwt needs at least one audience");
  const providers = names(o.gateway?.providers, "gateway.providers");
  if (providers.some((name) => !/^[a-z0-9][a-z0-9-]{0,40}$/.test(name))) fail("gateway.providers must be provider names");
  if (o.gateway && !providers.length) fail("gateway needs at least one provider");
  const seals = names(o.seal?.names, "seal.names");
  if (seals.some((name) => !SERVICE.test(name))) fail("seal.names must be lowercase names");
  if (o.seal && !seals.length) fail("seal needs at least one name");
  return {
    version: 1,
    tokenHours: hours,
    renewDays: days,
    read: { keys: Object.fromEntries(Object.entries(keys).sort(([a], [b]) => a.localeCompare(b))) },
    cloudflare,
    // Left out when unused, so adding a section later does not change the hash of manifests without it.
    ...(tags.length ? { tailscale: { tags } } : {}),
    ...(audiences.length ? { jwt: { audiences } } : {}),
    ...(providers.length ? { gateway: { providers } } : {}),
    ...(seals.length ? { seal: { names: seals } } : {})
  };
}

export async function manifestHash(manifest: Manifest): Promise<string> {
  return sha256b64(JSON.stringify(normalizeManifest(manifest)));
}
