// The backend part of a plan: what a new product needs on the TYO server (its key-store service deploy.<product> with a
// Cloudflare deploy token, the Clerk OAuth application, the runner group, the stage service, generated secrets, a
// Sandbank tenant). The provisioner cannot do any of it: it only records the plan, lets the owner approve it with the
// same passkey touch as the rest of the request, and hands the approved plan with the passkey assertion to the TYO
// runner (GET /backend/approved). The runner checks the assertion itself against its own pinned copy of the owner's
// passkey, so neither this Worker nor anyone who controls it can start a run (chekusu/cloud.sandbank.dev
// scripts/tyo-shipkey-backend).
//
// The rules are the same as scripts/product-request.mjs in chekusu/cloud.sandbank.dev (normalizeProductSpec), and so
// is the canonical form: JSON of the normalized spec in a fixed key order. The runner refuses a plan whose canonical
// form it would not have produced itself, so the two must stay in step (test/backend.test.ts holds the shared case).

export interface BackendSpec {
  product: string;
  repo: string | null;
  zones: string[];
  containers: boolean;
  stage: boolean;
  runner: string;
  sandbankCredit: number;
  copy: string[];
  generate: string[];
  oauthRedirects: string[];
  oauthName: string | null;
  stream: boolean;
  streamWorkers: string[];
  reason: string;
  workers?: string[];
}

export class BackendSpecError extends Error {}

export const MAX_SANDBANK_CREDIT_USD = 100;
const FIELDS = ["product", "repo", "zones", "containers", "stage", "runner", "sandbankCredit", "copy", "generate",
  "oauthRedirects", "oauthName", "stream", "streamWorkers", "reason", "workers"];
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const COPY = /^[A-Z][A-Z0-9_]{0,63}(=[a-z0-9][a-z0-9.-]{0,63})?$/;
const NEVER_COPIED = new Set(["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]);

const fail = (message: string): never => { throw new BackendSpecError(`backend: ${message}`); };

function list(value: unknown, field: string, max: number, check: (item: string) => boolean): string[] {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > max) fail(`${field} must be a list of at most ${max}`);
  const out = [...new Set((value as unknown[]).map(String))];
  for (const item of out) if (!check(item)) fail(`${field}: ${JSON.stringify(item).slice(0, 80)} is not allowed`);
  return out;
}

function bool(value: unknown, field: string): boolean {
  if (value == null) return false;
  if (typeof value !== "boolean") fail(`${field} must be true or false`);
  return value as boolean;
}

const copyKey = (entry: string) => entry.split("=")[0];

/** null when the request has no backend block. `defaults` fills product and reason from the request. */
export function parseBackendSpec(raw: unknown, defaults: { product: string; reason: string }): BackendSpec | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) fail("an object");
  const input = { ...(raw as Record<string, unknown>) };
  if (input.product == null) input.product = defaults.product;
  if (input.reason == null || String(input.reason).trim() === "") input.reason = defaults.reason;
  return normalizeBackendSpec(input);
}

// normalizeProductSpec, line for line.
export function normalizeBackendSpec(input: Record<string, unknown>): BackendSpec {
  const unknown = Object.keys(input).filter((key) => !FIELDS.includes(key));
  if (unknown.length) fail(`unknown fields: ${unknown.join(", ")}`);
  const product = String(input.product || "");
  if (!/^[a-z0-9][a-z0-9.-]{1,47}$/.test(product) || product.includes("..")) fail("product must be 2-48 of a-z 0-9 . -");
  const repo = input.repo == null ? null : String(input.repo);
  if (repo !== null && !/^chekusu\/[A-Za-z0-9._-]{1,100}$/.test(repo)) fail("repo must be chekusu/<repo>");
  const runner = input.runner == null ? "gha-deploy" : String(input.runner);
  if (!["gha-deploy", "gha-image"].includes(runner)) fail("runner must be gha-deploy or gha-image");
  const credit = input.sandbankCredit == null ? 0 : input.sandbankCredit;
  if (!Number.isInteger(credit) || (credit as number) < 0 || (credit as number) > MAX_SANDBANK_CREDIT_USD) {
    fail(`sandbankCredit must be a whole number of USD from 0 to ${MAX_SANDBANK_CREDIT_USD}`);
  }
  const oauthName = input.oauthName == null ? null : String(input.oauthName);
  if (oauthName !== null && !/^[\p{L}\p{N} ._-]{1,60}$/u.test(oauthName)) fail("oauthName must be 1-60 letters, digits, spaces, . _ -");
  const reason = String(input.reason || "").trim();
  if (!reason || reason.length > 500) fail("reason (why the product needs this) is required, at most 500 characters");
  const oauthRedirects = list(input.oauthRedirects, "oauthRedirects", 4, (url) => {
    try { const u = new URL(url); return u.protocol === "https:" && !u.username && !u.password && url.length <= 200; } catch { return false; }
  });
  const stream = bool(input.stream, "stream");
  const streamWorkers = list(input.streamWorkers, "streamWorkers", 10, (name) => /^[a-z0-9][a-z0-9-]{0,62}$/.test(name));
  if (streamWorkers.length && !stream) fail("streamWorkers needs stream: true");
  // The product's Workers that get every key the TYO run stores (copied, generated, OAuth, Sandbank) as secrets: a
  // product deployed from Hayabuild never reads the key store. Only in the canonical form when given, so plans without
  // it hash as before.
  const workers = list(input.workers, "workers", 4, (name) => /^[a-z0-9][a-z0-9-]{0,62}$/.test(name));
  return {
    product,
    repo,
    zones: list(input.zones, "zones", 10, (zone) => /^(?=.{3,253}$)[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(zone)),
    containers: bool(input.containers, "containers"),
    stage: bool(input.stage, "stage"),
    runner,
    sandbankCredit: credit as number,
    copy: list(Array.isArray(input.copy) ? (input.copy as unknown[]).map((entry) => String(entry).replace(/=workspace$/, "")) : input.copy, "copy", 20,
      (entry) => COPY.test(entry) && !NEVER_COPIED.has(copyKey(entry))),
    generate: list(input.generate, "generate", 20, (key) => ENV_NAME.test(key)),
    oauthRedirects,
    oauthName,
    stream,
    streamWorkers,
    reason,
    ...(workers.length ? { workers } : {})
  };
}

/** What the plan hash covers, and what the runner re-derives: JSON of the normalized spec. */
export const backendCanonical = (spec: BackendSpec) => JSON.stringify(normalizeBackendSpec(spec as unknown as Record<string, unknown>));
