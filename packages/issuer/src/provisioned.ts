// CI rules the provisioner adds when the owner approves a product's "deploy" block (packages/provisioner/src/deploy.ts):
// a Hayabuild job of the product's repository deploys its Workers, a merge to main the production Worker (check
// "deploy") and a push to stage the stage Worker (check "deploy-stage").
//
// The provisioner signs the list with its own key and writes it into a KV namespace this Worker reads
// (DEPLOY_RULES_STORE); only a list signed by a key in DEPLOY_RULES_KEYS counts. An entry names only what the
// approval resolved (the repository, its server, the Workers' and zones' ids, whether D1 or Containers are needed): the rule around it
// is fixed here, so a signed list can never ask for more. Every such rule:
//   - takes a Hayabuild token of that repository, server, branch and check, from a push;
//   - waits for the owner's passkey on each commit ("approval": "passkey"), on any runner, shared ones included, until
//     the owner decides otherwise in CI_RULES;
//   - gives a 30-minute Cloudflare token for those Workers (by id), routes and zone reads on those zones, and D1 Write
//     (which Cloudflare gives for the whole account only) when the deploy applies migrations, and Containers and
//     Cloudchamber Write (account-wide too) when it pushes container images.
// A rule of CI_RULES with the same name wins.

import { b64urlDecode } from "./crypto";
import { type CiRule, parseCiRules } from "./ci";

export const DEPLOY_SIGNING_CONTEXT = "shipkey-deploy-rules:v1.";
export const PROVISIONED_PREFIX = "p-";
const ID = /^[0-9a-f]{32}$/;
const CACHE_MS = 60_000;

export interface DeployRuleStore {
  get(key: string): Promise<string | null>;
}

export interface ProvisionedEntry {
  name: string;
  request?: string;
  product?: string;
  repository: string;
  gitServer: string;
  ref: string;
  check: string;
  worker?: string;
  workerId: string;
  zones: string[];
  d1: boolean;
  containers?: boolean;
}

const enc = new TextEncoder();
const keyCache = new Map<string, Promise<CryptoKey>>();
function importKey(raw: string): Promise<CryptoKey> {
  let key = keyCache.get(raw);
  if (!key) {
    key = crypto.subtle.importKey("raw", b64urlDecode(raw), { name: "Ed25519" }, false, ["verify"]);
    keyCache.set(raw, key);
  }
  return key;
}

// The entries of a stored list, or null when it is missing, malformed, unsigned or signed by a key not listed.
export async function verifyDeployRules(text: string | null, publicKeys: string[]): Promise<{ at: number; entries: unknown[] } | null> {
  if (!text || !publicKeys.length) return null;
  let envelope: { doc?: unknown; sig?: unknown };
  try { envelope = JSON.parse(text); } catch { return null; }
  if (typeof envelope?.doc !== "string" || typeof envelope.sig !== "string") return null;
  let signature: Uint8Array;
  try { signature = b64urlDecode(envelope.sig); } catch { return null; }
  const signed = enc.encode(`${DEPLOY_SIGNING_CONTEXT}${envelope.doc}`);
  let ok = false;
  for (const key of publicKeys) {
    try {
      if (await crypto.subtle.verify({ name: "Ed25519" }, await importKey(key), signature as BufferSource, signed)) { ok = true; break; }
    } catch { /* a malformed key does not stop the others */ }
  }
  if (!ok) return null;
  let doc: { v?: unknown; at?: unknown; rules?: unknown };
  try { doc = JSON.parse(new TextDecoder().decode(b64urlDecode(envelope.doc))); } catch { return null; }
  if (doc?.v !== 1 || typeof doc.at !== "number" || !Array.isArray(doc.rules)) return null;
  return { at: doc.at, entries: doc.rules };
}

// The CI rule of one entry, or null (and a log line) when the entry is not one this issuer accepts.
export function provisionedRule(raw: unknown, issuer = "https://api.haya.build"): CiRule | null {
  const e = raw as ProvisionedEntry;
  try {
    if (!e || typeof e !== "object") throw new Error("not an object");
    if (typeof e.name !== "string" || !e.name.startsWith(PROVISIONED_PREFIX)) throw new Error(`the name must start with ${PROVISIONED_PREFIX}`);
    if (!ID.test(String(e.workerId))) throw new Error("workerId: a Worker's id (32 hex characters)");
    if (!Array.isArray(e.zones) || e.zones.length > 5 || e.zones.some((z) => !ID.test(String(z)))) throw new Error("zones: up to 5 zone ids");
    if (!["refs/heads/main", "refs/heads/stage"].includes(e.ref)) throw new Error("ref: main or stage");
    const cloudflare: unknown[] = [{ scope: "worker", permissions: ["Individual Workers Editor"], workers: [e.workerId] }];
    if (e.zones.length) {
      cloudflare.push({ scope: "custom", permissions: ["Workers Routes Write", "Zone Read"], resources: Object.fromEntries(e.zones.map((z) => [`com.cloudflare.api.account.zone.${z}`, "*"])) });
    }
    if (e.d1 === true) cloudflare.push({ scope: "account", permissions: ["D1 Write"] });
    if (e.containers === true) cloudflare.push({ scope: "account", permissions: ["Containers Write", "Cloudchamber Write"] });
    const [rule] = parseCiRules([{
      name: e.name, source: "hayabuild", issuer, repository: e.repository, gitServer: e.gitServer, ref: e.ref, check: e.check,
      events: ["push"], isolation: ["vm", "slot-user", "none"], minutes: 30, approval: "passkey", cloudflare
    }]);
    return rule;
  } catch (err) {
    console.error(`issuer: provisioned deploy rule ${String((e as any)?.name ?? "?").slice(0, 70)} skipped: ${(err as Error).message}`);
    return null;
  }
}

let cached: { text: string | null; keys: string; at: number; rules: CiRule[] } | null = null;

export function resetProvisionedCache(): void {
  cached = null;
}

// The provisioned rules, read at most once a minute per isolate. Never throws: without a store, a key or a valid list
// there are none.
export async function provisionedRules(store: DeployRuleStore | null | undefined, key: string, publicKeys: string[], opts: { issuer?: string; now?: number } = {}): Promise<CiRule[]> {
  if (!store || typeof store.get !== "function" || !publicKeys.length) return [];
  const now = opts.now ?? Date.now();
  const keys = `${opts.issuer ?? ""}|${key}|${publicKeys.join(",")}`;
  if (cached && cached.keys === keys && now - cached.at < CACHE_MS) return cached.rules;
  let text: string | null = null;
  try { text = await store.get(key); } catch (err) {
    console.error(`issuer: the deploy rule store could not be read: ${(err as Error).message}`);
    return cached?.keys === keys ? cached.rules : [];
  }
  if (cached && cached.keys === keys && cached.text === text) {
    cached.at = now;
    return cached.rules;
  }
  const verified = await verifyDeployRules(text, publicKeys);
  if (text && !verified) console.error("issuer: the deploy rule store holds no list signed by DEPLOY_RULES_KEYS");
  const seen = new Set<string>();
  const rules: CiRule[] = [];
  for (const entry of verified?.entries ?? []) {
    const rule = provisionedRule(entry, opts.issuer);
    if (!rule || seen.has(rule.name)) continue;
    seen.add(rule.name);
    rules.push(rule);
  }
  cached = { text, keys, at: now, rules };
  return rules;
}

// CI_RULES first; a provisioned rule whose name CI_RULES already has is left out.
export function mergeRules(configured: CiRule[], provisioned: CiRule[]): CiRule[] {
  const names = new Set(configured.map((r) => r.name));
  return [...configured, ...provisioned.filter((r) => !names.has(r.name))];
}
