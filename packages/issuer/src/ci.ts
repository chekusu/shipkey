// CI credentials from GitHub Actions OIDC, with no stored secret in the repository.
//
//   POST {base}/ci/token   Authorization: Bearer <GitHub OIDC token>
//       -> a short-lived Cloudflare API token with the matching rule's policies (e.g. deploy this repository's Worker)
//   POST {base}/ci/sign    Authorization: Bearer <GitHub OIDC token>, {"name", "sha256"}
//       -> an Ed25519 signature over "shipkey-sign:v1\n<name>\n<sha256>\n<signedAt>", for artifacts the rule may sign
//
// A token matches a rule only by repository id (a renamed or re-created repository does not inherit it), ref, and the
// exact workflow file, for push or workflow_dispatch runs; pull requests never get anything. Rules are configuration
// (CI_RULES), so adding one is a reviewed change. Nothing returns a secret's value; minted tokens expire within an hour
// and the sweep deletes them.

import { b64urlEncode, type SigningKey, utf8 } from "./crypto";
import type { D1Database } from "./db";
import { HttpError } from "./grants";
import { type CloudflareIssuer, deleteCloudflareToken, mintCloudflareToken } from "./minters";
import { type GithubClaims, OidcError, verifyGithubToken } from "./oidc";
import type { CloudflarePolicy } from "./manifest";

export interface CiRule {
  name: string;
  repository: string;        // owner/name, for logs and a sanity check
  repositoryId: string;      // GitHub's numeric id: what actually matches
  ref: string;               // e.g. refs/heads/main
  workflow: string;          // e.g. .github/workflows/deploy.yml
  events: string[];          // default push, workflow_dispatch
  minutes: number;           // token lifetime, 5-60 (default 30)
  cloudflare: CiPolicy[];
  sign: string[];            // artifact names it may sign; a trailing * matches a prefix
}

export interface CiPolicy extends Omit<CloudflarePolicy, "scope"> {
  scope: CloudflarePolicy["scope"] | "custom";
  resources?: Record<string, unknown>;   // scope "custom": the API token resources as they are
}

const NEVER = new Set(["pull_request", "pull_request_target", "pull_request_review", "pull_request_review_comment", "issue_comment"]);

export function parseCiRules(value: unknown): CiRule[] {
  let list = value;
  if (typeof list === "string") {
    if (!list.trim()) return [];
    try { list = JSON.parse(list); } catch { throw new Error("CI_RULES is not JSON"); }
  }
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new Error("CI_RULES must be a list");
  const names = new Set<string>();
  return list.map((raw: any, i) => {
    const where = `CI_RULES[${i}]`;
    const str = (v: unknown, field: string, re?: RegExp) => {
      if (typeof v !== "string" || !v || (re && !re.test(v))) throw new Error(`${where}.${field} is missing or malformed`);
      return v;
    };
    const name = str(raw?.name, "name", /^[a-z0-9][a-z0-9-]{0,62}$/);
    if (names.has(name)) throw new Error(`${where}: duplicate name ${name}`);
    names.add(name);
    const events = Array.isArray(raw.events) && raw.events.length ? raw.events.map(String) : ["push", "workflow_dispatch"];
    if (events.some((e: string) => NEVER.has(e))) throw new Error(`${where}: pull request events never get credentials`);
    const minutes = Number(raw.minutes ?? 30);
    if (!(minutes >= 5 && minutes <= 60)) throw new Error(`${where}.minutes must be 5-60`);
    const cloudflare: CiPolicy[] = (raw.cloudflare ?? []).map((p: any, j: number) => {
      const scope = p?.scope ?? "account";
      if (!["account", "zones", "r2-bucket", "custom"].includes(scope)) throw new Error(`${where}.cloudflare[${j}].scope`);
      if (!Array.isArray(p.permissions) || !p.permissions.length) throw new Error(`${where}.cloudflare[${j}] has no permissions`);
      if (scope === "custom" && (!p.resources || typeof p.resources !== "object")) throw new Error(`${where}.cloudflare[${j}] needs resources`);
      if (scope === "r2-bucket" && typeof p.bucket !== "string") throw new Error(`${where}.cloudflare[${j}] needs bucket`);
      return { scope, permissions: p.permissions.map(String), ...(p.bucket ? { bucket: p.bucket } : {}), ...(p.resources ? { resources: p.resources } : {}) };
    });
    const sign = Array.isArray(raw.sign) ? raw.sign.map(String) : [];
    if (!cloudflare.length && !sign.length) throw new Error(`${where} grants nothing`);
    return {
      name,
      repository: str(raw.repository, "repository", /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
      repositoryId: String(str(String(raw.repositoryId ?? ""), "repositoryId", /^\d+$/)),
      ref: str(raw.ref, "ref", /^refs\/(heads|tags)\/.+$/),
      workflow: str(raw.workflow, "workflow", /^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/),
      events,
      minutes,
      cloudflare,
      sign
    };
  });
}

export function matchRule(rules: CiRule[], c: GithubClaims): CiRule | null {
  if (NEVER.has(c.event_name)) return null;
  return rules.find((rule) => {
    const workflowRef = `${c.repository}/${rule.workflow}@${rule.ref}`;
    return rule.repositoryId === c.repository_id
      && rule.repository.toLowerCase() === c.repository.toLowerCase()
      && rule.ref === c.ref
      && rule.events.includes(c.event_name)
      // The calling workflow and the one running the job must both be this file on this ref (no reusable workflows
      // from elsewhere).
      && c.workflow_ref === workflowRef
      && c.job_workflow_ref === workflowRef;
  }) ?? null;
}

function mayRequest(request: Request): string {
  const auth = request.headers.get("authorization") ?? "";
  if (!auth.startsWith("Bearer ")) throw new HttpError(401, "oidc_token_required", "Send the GitHub Actions OIDC token as a Bearer token");
  return auth.slice(7);
}

export interface CiConfig {
  db: D1Database;
  rules: CiRule[];
  audience: string;
  cloudflare: CloudflareIssuer | null;
  signingKey: SigningKey | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export class Ci {
  private readonly now: () => number;
  constructor(private readonly config: CiConfig) {
    this.now = config.now ?? Date.now;
  }

  private async caller(request: Request): Promise<{ claims: GithubClaims; rule: CiRule }> {
    let claims: GithubClaims;
    try {
      claims = await verifyGithubToken(mayRequest(request), this.config.audience, { now: this.now(), fetchImpl: this.config.fetchImpl });
    } catch (err) {
      if (err instanceof OidcError) throw new HttpError(401, "oidc_token_invalid", err.message);
      throw err;
    }
    const rule = matchRule(this.config.rules, claims);
    if (!rule) {
      console.log(JSON.stringify({ event: "ci_refused", repository: claims.repository, ref: claims.ref, workflow: claims.workflow_ref, eventName: claims.event_name }));
      throw new HttpError(403, "no_ci_rule", "No CI rule matches this repository, ref and workflow");
    }
    return { claims, rule };
  }

  async token(request: Request) {
    const { claims, rule } = await this.caller(request);
    if (!rule.cloudflare.length) throw new HttpError(403, "no_cloudflare_policy", "This CI rule grants no Cloudflare token");
    const cf = this.config.cloudflare;
    if (!cf) throw new HttpError(503, "cloudflare_not_configured", "The issuer cannot mint Cloudflare tokens");
    const now = this.now();
    const expiresAt = now + rule.minutes * 60_000;
    const runId = String(claims.run_id ?? "");
    let minted: { id: string; value: string; missing: string[] };
    try {
      minted = await mintCloudflareToken({
        cf, name: `ci ${rule.name} ${runId}`.trim(), policies: rule.cloudflare as CloudflarePolicy[], expiresAt, fetchImpl: this.config.fetchImpl
      });
    } catch (err) {
      console.error(`ci ${rule.name}: Cloudflare token failed: ${(err as Error).message}`);
      throw new HttpError(502, "cloudflare_failed", "Could not mint the Cloudflare token");
    }
    await this.config.db.prepare(
      "INSERT INTO ci_tokens (cf_token_id, cf_account_id, rule, repository, run_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).bind(minted.id, cf.accountId, rule.name, claims.repository, runId, now, expiresAt).run();
    console.log(JSON.stringify({ event: "ci_token", rule: rule.name, repository: claims.repository, ref: claims.ref, run: runId, until: new Date(expiresAt).toISOString() }));
    return {
      rule: rule.name,
      cloudflareToken: minted.value,
      cloudflareAccountId: cf.accountId,
      expiresAt: new Date(expiresAt).toISOString(),
      missing: minted.missing
    };
  }

  async sign(request: Request, body: { name?: unknown; sha256?: unknown }) {
    const { claims, rule } = await this.caller(request);
    const name = String(body?.name ?? "");
    const sha256 = String(body?.sha256 ?? "").toLowerCase();
    if (!/^[A-Za-z0-9][A-Za-z0-9._\/-]{0,200}$/.test(name) || name.includes("..")) throw new HttpError(400, "bad_name", "name is malformed");
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new HttpError(400, "bad_sha256", "sha256 must be 64 hex characters");
    const allowed = rule.sign.some((p) => (p.endsWith("*") ? name.startsWith(p.slice(0, -1)) : name === p));
    if (!allowed) throw new HttpError(403, "sign_not_allowed", "This CI rule may not sign that name");
    const key = this.config.signingKey;
    if (!key) throw new HttpError(503, "signing_not_configured", "The issuer has no signing key");
    const signedAt = Math.floor(this.now() / 1000);
    const message = signedMessage(name, sha256, signedAt);
    const signature = b64urlEncode(await crypto.subtle.sign({ name: "Ed25519" }, key.privateKey, utf8(message)));
    console.log(JSON.stringify({ event: "ci_sign", rule: rule.name, repository: claims.repository, run: String(claims.run_id ?? ""), name, sha256 }));
    return { name, sha256, signedAt, kid: key.kid, publicKey: key.x, signature };
  }

  // Deletes the Cloudflare tokens of expired CI credentials (they stay listed in Cloudflare until deleted).
  async sweep(): Promise<string[]> {
    const cf = this.config.cloudflare;
    const { results } = await this.config.db.prepare(
      "SELECT cf_token_id, cf_account_id FROM ci_tokens WHERE deleted_at IS NULL AND expires_at <= ? LIMIT 200"
    ).bind(this.now()).all<{ cf_token_id: string; cf_account_id: string }>();
    const failed: string[] = [];
    for (const row of results) {
      try {
        if (!cf) throw new Error("no Cloudflare issuer token");
        await deleteCloudflareToken({ cf: { ...cf, accountId: row.cf_account_id }, tokenId: row.cf_token_id, fetchImpl: this.config.fetchImpl });
        await this.config.db.prepare("UPDATE ci_tokens SET deleted_at = ? WHERE cf_token_id = ?").bind(this.now(), row.cf_token_id).run();
      } catch (err) {
        failed.push(row.cf_token_id);
        console.error(`ci token: delete failed: ${(err as Error).message}`);
      }
    }
    return failed;
  }
}

// What /ci/sign signs. Verifiers rebuild it from the artifact's name, its sha256 and signedAt; the prefix keeps it from
// ever being a gateway token ("sk1.") or a JWT.
export function signedMessage(name: string, sha256: string, signedAt: number): string {
  return `shipkey-sign:v1\n${name}\n${sha256}\n${signedAt}`;
}
