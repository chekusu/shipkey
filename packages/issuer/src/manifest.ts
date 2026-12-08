// The grant manifest: what a grant gives. One manifest for all environments, so they all hold the same permissions,
// unless it has profiles: named manifests of their own, for environments that need more or less than the others. An
// approval signs the hash of the manifest it is for: a changed manifest needs a new approval, and a renewal is only
// automatic while the manifest is the one that was approved. Changing one profile leaves the others' approvals alone.
//
// {
//   "tokenHours": 12,                 // how long one grant's credentials live (1-72)
//   "renewDays": 7,                   // how long an approval renews without a new one (1-30)
//   "read": { "keys": { "<service>": ["NAME", ...] } },   // values handed out in plaintext (GET /services/<service>/env)
//   "gateway": { "providers": ["openai", ...] },          // a gateway token for these providers
//   "jwt": { "audiences": ["registry.example.com"] },     // an EdDSA JWT for services that trust this issuer
//   "cloudflare": [...], "tailscale": {...}               // minted credentials (README)
//   "seal": { "names": ["notes"],                          // an encryption key per name (derived, never stored)
//             "keys": [{ "name": "browser-profile", "version": 2,          // ... with a version: raising it rotates the key
//                        "previous": [{ "version": 1, "until": "2027-01-10" }],   // older ones, to open old data until a date
//                        "scope": "env" }] }                                // "env": each environment gets its own key;
//                                                                           // "project": one per project (SEAL_PROJECTS), shared by its environments
//   "profiles": { "browser": { ...a whole manifest... } }  // what a request with {"profile": "browser"} is for
//   "capabilities": { "email-send": {                      // what a request with {"capability": "email-send"} adds
//       "mode": "standing",                                 // standing: approved once per environment, renews with it;
//                                                           // once: this grant only, no renewal
//       "description": "Send mail from the product domains", // shown on the approval page and in the mail
//       "default": true,                                     // standing only: ticked on the approval page for a new environment
//       "effect": "Sends mail as hello@ for the products",    // what approving does: the first line the approver reads
//       "worst": "A wrong mail goes out under our name",      // the worst that can happen with it
//       "tier": "red",                                       // green | yellow | red (unset = red): how it is approved
//       ...a whole manifest... } }
// }
//
// A capability is a grant of its own next to the environment's grant: asking for one needs the environment's key or a
// live grant token of it, the approval is per environment and per capability, and its hash is its own. Adding or
// changing one capability never makes an environment ask again for its grant or its other capabilities.
// The standing capabilities are also chosen on the approval page of an environment's grant (grants.ts choices()): the
// owner ticks which the environment holds, and its grant carries those folded into its own credentials (mergeManifests).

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
  seal?: { names: string[]; keys?: SealKeySpec[] };
}

// One seal key of the manifest. `names` entries are version 1, shared, with no previous versions.
export interface SealKeySpec {
  name: string;
  version: number;                                  // raised to rotate: a new key, which earlier grants never held
  scope: "shared" | "env" | "project";              // shared: the same key in every environment; env: one per environment;
                                                    // project: one per project (the issuer's SEAL_PROJECTS), the env's own if in none
  previous: { version: number; until: string }[];   // handed out too, for opening only, until that time (ISO)
}

export class ManifestError extends Error {}
// The profile asked for is not in the manifest (any more).
export class ProfileError extends ManifestError {}

function fail(message: string): never {
  throw new ManifestError(`manifest: ${message}`);
}

const SERVICE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const KEY_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const MAX_SEAL_VERSION = 9999;
const MAX_SEAL_PREVIOUS = 4;
const R2_BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

function names(value: unknown, label: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item)) fail(`${label} must be a list of names`);
  return [...new Set(value as string[])].sort();
}

function sealKeySpecs(value: unknown): SealKeySpec[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail("seal.keys must be a list");
  const version = (v: unknown, label: string): number => {
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > MAX_SEAL_VERSION) fail(`${label} must be a whole number from 1 to ${MAX_SEAL_VERSION}`);
    return v as number;
  };
  const specs = (value as any[]).map((item, index): SealKeySpec => {
    const label = `seal.keys[${index}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) fail(`${label} must be an object`);
    for (const field of Object.keys(item)) if (!["name", "version", "scope", "previous"].includes(field)) fail(`${label}.${field} is not supported`);
    if (typeof item.name !== "string" || !SERVICE.test(item.name)) fail(`${label}.name must be a lowercase name`);
    const current = version(item.version ?? 1, `${label}.version`);
    const scope = item.scope ?? "shared";
    if (scope !== "shared" && scope !== "env" && scope !== "project") fail(`${label}.scope must be shared, env or project`);
    if (item.previous !== undefined && !Array.isArray(item.previous)) fail(`${label}.previous must be a list`);
    const previous = ((item.previous ?? []) as any[]).map((old, at) => {
      const where = `${label}.previous[${at}]`;
      if (!old || typeof old !== "object" || Array.isArray(old)) fail(`${where} must be { version, until }`);
      for (const field of Object.keys(old)) if (!["version", "until"].includes(field)) fail(`${where}.${field} is not supported`);
      const v = version(old.version, `${where}.version`);
      if (v >= current) fail(`${where}.version must be lower than the current version`);
      // A previous key always has an end: it exists to re-seal old data, and while it is accepted, whoever held it
      // can still forge data that opens.
      const until = typeof old.until === "string" ? Date.parse(old.until) : NaN;
      if (!Number.isFinite(until)) fail(`${where}.until must be a date (ISO 8601)`);
      return { version: v, until: new Date(until).toISOString() };
    }).sort((a, b) => b.version - a.version);
    if (previous.length > MAX_SEAL_PREVIOUS) fail(`${label}.previous lists more than ${MAX_SEAL_PREVIOUS} versions`);
    if (new Set(previous.map((old) => old.version)).size !== previous.length) fail(`${label}.previous lists a version twice`);
    return { name: item.name, version: current, scope, previous };
  }).sort((a, b) => a.name.localeCompare(b.name));
  if (new Set(specs.map((spec) => spec.name)).size !== specs.length) fail("seal.keys lists a name twice");
  return specs;
}

// Every seal key of a manifest, by name: seal.names (version 1, shared) and seal.keys.
export function sealSpecs(manifest: Manifest): SealKeySpec[] {
  if (!manifest.seal) return [];
  return [
    ...manifest.seal.names.map((name): SealKeySpec => ({ name, version: 1, scope: "shared", previous: [] })),
    ...(manifest.seal.keys ?? [])
  ].sort((a, b) => a.name.localeCompare(b.name));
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
  const sealKeys = sealKeySpecs(o.seal?.keys);
  for (const spec of sealKeys) if (seals.includes(spec.name)) fail(`seal: "${spec.name}" is in both names and keys`);
  if (o.seal && !seals.length && !sealKeys.length) fail("seal needs at least one name");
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
    // `keys` is left out when unused for the same reason: a manifest with only seal.names keeps its hash.
    ...(seals.length || sealKeys.length ? { seal: { names: seals, ...(sealKeys.length ? { keys: sealKeys } : {}) } } : {})
  };
}

export const PROFILE_NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;
export const CAPABILITY_NAME = /^[a-z0-9][a-z0-9.-]{0,40}$/;
// The profile a capability grant is recorded under (grants.profile): "cap:<name>". PROFILE_NAME never matches it.
export const CAP_PREFIX = "cap:";
export type CapabilityMode = "standing" | "once";
// How much a capability can do, which decides how it is approved (page.ts, notify.ts). The manifest says it, never the
// agent: green = read-only or undone without leaving the company; yellow = writes or spends within a limit and can be
// undone; red = spends without a limit, publishes outside, cannot be undone, deploys or changes permissions. A
// capability that names no tier is red, so a forgotten one is only stricter.
export type CapabilityTier = "green" | "yellow" | "red";
export const CAPABILITY_TIERS: CapabilityTier[] = ["green", "yellow", "red"];

function manifestObject(input: unknown): Record<string, any> {
  let m = input;
  if (typeof m === "string") {
    try { m = JSON.parse(m); } catch { fail("not JSON"); }
  }
  if (!m || typeof m !== "object" || Array.isArray(m)) fail("not an object");
  return m as Record<string, any>;
}

// The profiles a manifest names (besides itself, the profile "").
export function profileNames(input: unknown): string[] {
  const profiles = manifestObject(input).profiles;
  if (profiles === undefined || profiles === null) return [];
  if (typeof profiles !== "object" || Array.isArray(profiles)) fail("profiles must be an object");
  const names = Object.keys(profiles);
  for (const name of names) if (!PROFILE_NAME.test(name)) fail(`profiles: "${name}" is not a profile name`);
  return names.sort();
}

function capabilityObject(input: unknown, name: string): Record<string, any> {
  const o = manifestObject(input);
  if (!CAPABILITY_NAME.test(name) || !capabilityNames(o).includes(name)) throw new ProfileError(`manifest: no capability "${name.slice(0, 41)}"`);
  const cap = o.capabilities[name];
  if (!cap || typeof cap !== "object" || Array.isArray(cap)) fail(`capabilities.${name} must be an object`);
  if (cap.profiles !== undefined || cap.capabilities !== undefined) fail(`capabilities.${name} cannot have profiles or capabilities of its own`);
  if (cap.mode !== undefined && cap.mode !== "standing" && cap.mode !== "once") fail(`capabilities.${name}.mode must be standing or once`);
  if (cap.description !== undefined && typeof cap.description !== "string") fail(`capabilities.${name}.description must be text`);
  if (cap.default !== undefined && typeof cap.default !== "boolean") fail(`capabilities.${name}.default must be true or false`);
  if (cap.default === true && (cap.mode ?? "once") !== "standing") fail(`capabilities.${name}.default is only for standing capabilities`);
  for (const field of ["effect", "worst"]) {
    if (cap[field] !== undefined && typeof cap[field] !== "string") fail(`capabilities.${name}.${field} must be text`);
  }
  if (cap.tier !== undefined && !CAPABILITY_TIERS.includes(cap.tier)) fail(`capabilities.${name}.tier must be green, yellow or red`);
  return cap;
}

// The capabilities a manifest names.
export function capabilityNames(input: unknown): string[] {
  const caps = manifestObject(input).capabilities;
  if (caps === undefined || caps === null) return [];
  if (typeof caps !== "object" || Array.isArray(caps)) fail("capabilities must be an object");
  const list = Object.keys(caps);
  for (const name of list) if (!CAPABILITY_NAME.test(name)) fail(`capabilities: "${name}" is not a capability name`);
  return list.sort();
}

// How a capability is approved and what the approval page says about it.
// `default`: ticked on the approval page for an environment that has not decided about it yet.
// `effect`: what approving it does, in plain words, the first line the approver reads ("reads Tuwa revenue, read-only");
// `worst`: the worst that can happen with it; `tier`: green, yellow or red (red when unset). None of these is part of the
// capability's hash: they change how it is shown, not what it gives.
export interface CapabilityInfo {
  name: string; mode: CapabilityMode; description: string; default: boolean;
  effect: string; worst: string; tier: CapabilityTier;
}
export function capabilityInfo(input: unknown, name: string): CapabilityInfo {
  const cap = capabilityObject(input, name);
  const text = (value: unknown) => String(value ?? "").slice(0, 200);
  return {
    name, mode: cap.mode ?? "once", description: text(cap.description), default: cap.default === true,
    effect: text(cap.effect), worst: text(cap.worst), tier: cap.tier ?? "red"
  };
}

// A grant's manifest with the standing capabilities its environment holds folded in: every credential of each, in the
// grant's own tokens. Lifetimes stay the grant's (tokenHours, renewDays); lists are joined, Cloudflare policies added.
// A seal key both name gets the grant's own version (the capability cannot change what the grant's key is).
export function mergeManifests(base: Manifest, extras: Manifest[]): Manifest {
  if (!extras.length) return base;
  const join = (lists: (string[] | undefined)[]) => [...new Set(lists.flatMap((list) => list ?? []))].sort();
  const all = [base, ...extras];
  const keys: Record<string, string[]> = {};
  for (const m of all) for (const [service, list] of Object.entries(m.read.keys)) keys[service] = join([keys[service], list]);
  // One spec per seal name, the first manifest's that names it (the grant's own first).
  const seals = new Map<string, SealKeySpec>();
  for (const m of all) for (const spec of sealSpecs(m)) if (!seals.has(spec.name)) seals.set(spec.name, spec);
  const plain = (spec: SealKeySpec) => spec.version === 1 && spec.scope === "shared" && !spec.previous.length;
  const sealKeys = [...seals.values()].filter((spec) => !plain(spec));
  return normalizeManifest({
    tokenHours: base.tokenHours,
    renewDays: base.renewDays,
    read: { keys },
    cloudflare: all.flatMap((m) => m.cloudflare),
    ...(all.some((m) => m.tailscale) ? { tailscale: { tags: join(all.map((m) => m.tailscale?.tags)) } } : {}),
    ...(all.some((m) => m.jwt) ? { jwt: { audiences: join(all.map((m) => m.jwt?.audiences)) } } : {}),
    ...(all.some((m) => m.gateway) ? { gateway: { providers: join(all.map((m) => m.gateway?.providers)) } } : {}),
    ...(seals.size ? { seal: {
      names: [...seals.values()].filter(plain).map((spec) => spec.name),
      ...(sealKeys.length ? { keys: sealKeys } : {})
    } } : {})
  });
}

// The manifest of a profile: "" is the manifest itself; "cap:<name>" a capability (without its mode and description); a name, the whole manifest under profiles.<name> (nothing is
// inherited, so what a profile gives is all in one place).
export function profileManifest(input: unknown, profile = ""): Manifest {
  if (!profile) return normalizeManifest(input);
  if (profile.startsWith(CAP_PREFIX)) {
    const { mode: _mode, description: _description, default: _default, effect: _effect, worst: _worst, tier: _tier, ...rest } = capabilityObject(input, profile.slice(CAP_PREFIX.length));
    return normalizeManifest(rest);
  }
  const o = manifestObject(input);
  if (!PROFILE_NAME.test(profile) || !profileNames(o).includes(profile)) throw new ProfileError(`manifest: no profile "${profile.slice(0, 41)}"`);
  if (o.profiles[profile]?.profiles !== undefined) fail(`profiles.${profile} cannot have profiles of its own`);
  return normalizeManifest(o.profiles[profile]);
}

// What an approval signs. For a profile the name is part of it, so an approval for one profile is never one for
// another that happens to give the same; the manifest itself (profile "") hashes as it always did.
export async function manifestHash(manifest: Manifest, profile = ""): Promise<string> {
  const text = JSON.stringify(normalizeManifest(manifest));
  return sha256b64(profile ? `profile:${profile}\n${text}` : text);
}
