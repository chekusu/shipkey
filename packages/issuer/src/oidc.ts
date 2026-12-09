// GitHub Actions OIDC tokens: a workflow with `permissions: id-token: write` asks GitHub for a short-lived JWT naming
// its repository, ref and workflow file, signed by GitHub (RS256). The issuer checks it against GitHub's published
// keys and matches it against the deployment's CI rules (ci.ts). No stored secret in the repository.

import { b64urlDecode } from "./crypto";

export const GITHUB_ISSUER = "https://token.actions.githubusercontent.com";

export interface GithubClaims {
  iss: string;
  aud: string | string[];
  exp: number;
  iat?: number;
  nbf?: number;
  repository: string;
  repository_id: string;
  repository_owner: string;
  ref: string;
  event_name: string;
  workflow_ref: string;      // owner/repo/.github/workflows/file.yml@refs/heads/main: the caller
  job_workflow_ref?: string; // the workflow that runs the job (differs for reusable workflows; may be absent)
  jti?: string;
  [claim: string]: unknown;
}

export class OidcError extends Error {}

type Fetch = typeof fetch;
interface JwksCache { keys: Map<string, CryptoKey>; fetchedAt: number }
let cache: JwksCache | null = null;

export function resetJwksCache(): void {
  cache = null;
}

async function githubKey(kid: string, f: Fetch, now: number): Promise<CryptoKey> {
  // Keys are re-read at most every 10 minutes, and at once for a kid we do not know (GitHub rotates).
  if (!cache || now - cache.fetchedAt > 600_000 || (!cache.keys.has(kid) && now - cache.fetchedAt > 30_000)) {
    const res = await f(`${GITHUB_ISSUER}/.well-known/jwks`, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new OidcError(`GitHub JWKS: HTTP ${res.status}`);
    const data: any = await res.json().catch(() => null);
    const keys = new Map<string, CryptoKey>();
    for (const jwk of data?.keys ?? []) {
      if (jwk?.kty !== "RSA" || typeof jwk.kid !== "string") continue;
      try {
        keys.set(jwk.kid, await crypto.subtle.importKey("jwk", { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
          { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
      } catch { /* a key we cannot use is skipped */ }
    }
    cache = { keys, fetchedAt: now };
  }
  const key = cache.keys.get(kid);
  if (!key) throw new OidcError("unknown signing key");
  return key;
}

// The claims of a valid GitHub Actions OIDC token for `audience`, or OidcError.
export async function verifyGithubToken(token: string, audience: string, opts: { now?: number; fetchImpl?: Fetch } = {}): Promise<GithubClaims> {
  const now = opts.now ?? Date.now();
  const parts = String(token || "").split(".");
  if (parts.length !== 3) throw new OidcError("not a JWT");
  let header: any;
  let claims: GithubClaims;
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
    claims = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
  } catch {
    throw new OidcError("not a JWT");
  }
  if (header?.alg !== "RS256" || typeof header.kid !== "string") throw new OidcError("not an RS256 token");
  const key = await githubKey(header.kid, opts.fetchImpl ?? fetch, now);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlDecode(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) throw new OidcError("bad signature");
  if (claims.iss !== GITHUB_ISSUER) throw new OidcError("not issued by GitHub Actions");
  const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!auds.includes(audience)) throw new OidcError("wrong audience");
  const seconds = Math.floor(now / 1000);
  if (typeof claims.exp !== "number" || claims.exp <= seconds) throw new OidcError("expired");
  if (typeof claims.nbf === "number" && claims.nbf > seconds + 60) throw new OidcError("not valid yet");
  for (const name of ["repository", "repository_id", "ref", "event_name", "workflow_ref"]) {
    if (typeof claims[name] !== "string" || !claims[name]) throw new OidcError(`missing ${name}`);
  }
  return claims;
}

// Hayabuild job identity tokens (chekusu/haya.build app/src/ci/id-token.ts): a job on a Hayabuild runner asks
// `hayabuild-id-token <audience>` for an EdDSA JWT naming its repository (`<source>:owner/name` off GitHub), the git
// server, ref, event (push only for a webhook or poll of the branch; manual for anything a person or agent started),
// the hayabuild.json check and how the runner keeps it apart from other jobs (runner_isolation). Keys at
// <iss>/.well-known/jwks. Only issuers that a CI rule names are trusted (ci.ts).

interface EdCache { keys: Map<string, CryptoKey>; fetchedAt: number }
const edCaches = new Map<string, EdCache>();

export function resetHayabuildJwksCache(): void {
  edCaches.clear();
}

async function hayabuildKey(issuer: string, kid: string, f: Fetch, now: number): Promise<CryptoKey> {
  let entry = edCaches.get(issuer);
  if (!entry || now - entry.fetchedAt > 600_000 || (!entry.keys.has(kid) && now - entry.fetchedAt > 30_000)) {
    const res = await f(`${issuer}/.well-known/jwks`, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new OidcError(`Hayabuild JWKS: HTTP ${res.status}`);
    const data: any = await res.json().catch(() => null);
    const keys = new Map<string, CryptoKey>();
    for (const jwk of data?.keys ?? []) {
      if (jwk?.kty !== "OKP" || jwk.crv !== "Ed25519" || typeof jwk.kid !== "string" || typeof jwk.x !== "string") continue;
      try {
        keys.set(jwk.kid, await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x: jwk.x }, { name: "Ed25519" }, false, ["verify"]));
      } catch { /* a key we cannot use is skipped */ }
    }
    entry = { keys, fetchedAt: now };
    edCaches.set(issuer, entry);
  }
  const key = entry.keys.get(kid);
  if (!key) throw new OidcError("unknown signing key");
  return key;
}

// The unverified issuer of a JWT, to pick the verifier; null when it is not a JWT.
export function issuerOf(token: string): string | null {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return null;
  try {
    const claims = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
    return typeof claims?.iss === "string" ? claims.iss : null;
  } catch {
    return null;
  }
}

// A valid Hayabuild job token from one of `issuers`, in the shape the CI rules read (GithubClaims): event_name is its
// event, workflow_ref "hayabuild.json#<check>", run_id its job id, repository_id empty. Or OidcError.
export async function verifyHayabuildToken(token: string, audience: string, issuers: readonly string[], opts: { now?: number; fetchImpl?: Fetch } = {}): Promise<GithubClaims> {
  const now = opts.now ?? Date.now();
  const parts = String(token || "").split(".");
  if (parts.length !== 3) throw new OidcError("not a JWT");
  let header: any;
  let claims: any;
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
    claims = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
  } catch {
    throw new OidcError("not a JWT");
  }
  if (header?.alg !== "EdDSA" || typeof header.kid !== "string") throw new OidcError("not an EdDSA token");
  if (typeof claims?.iss !== "string" || !issuers.includes(claims.iss)) throw new OidcError("not issued by a trusted Hayabuild");
  const key = await hayabuildKey(claims.iss, header.kid, opts.fetchImpl ?? fetch, now);
  const ok = await crypto.subtle.verify({ name: "Ed25519" }, key, b64urlDecode(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) throw new OidcError("bad signature");
  const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!auds.includes(audience)) throw new OidcError("wrong audience");
  const seconds = Math.floor(now / 1000);
  if (typeof claims.exp !== "number" || claims.exp <= seconds) throw new OidcError("expired");
  if (typeof claims.nbf === "number" && claims.nbf > seconds + 60) throw new OidcError("not valid yet");
  for (const name of ["repository", "ref", "event", "job_id"]) {
    if (typeof claims[name] !== "string" || !claims[name]) throw new OidcError(`missing ${name}`);
  }
  const check = typeof claims.check === "string" ? claims.check : "";
  return {
    ...claims,
    repository_id: "",
    repository_owner: String(claims.repository_owner ?? ""),
    event_name: claims.event,
    workflow_ref: `hayabuild.json#${check}`,
    run_id: claims.job_id,
    check,
    git_server: typeof claims.git_server === "string" ? claims.git_server : "",
    runner_isolation: typeof claims.runner_isolation === "string" ? claims.runner_isolation : "none"
  };
}
