// CI credentials from GitHub Actions OIDC (or a Hayabuild job's identity token), with no stored secret in the repository.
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
//
// A rule with "source": "hayabuild" matches a Hayabuild job token instead (oidc.ts verifyHayabuildToken), for a
// repository Hayabuild builds from another git server (a Forgejo): by its issuer (the Hayabuild API, the only issuers
// trusted are those a rule names), repository (`<source>:owner/name`), git server, ref, event "push" (a push webhook or
// Hayabuild's poll of the branch; never a job a person or agent started), the hayabuild.json check and the runner's
// isolation (vm, slot-user or none: on "none" other jobs of the machine could use the job's request token, so a rule
// that allows it should also ask for an approval).
//
// A rule is only as strong as the branch it names: whoever can change the workflow file on that ref decides what runs
// with the token. So a deploy token is scoped to the Workers it deploys (scope "worker"), never to every Worker of the
// account (a token that can overwrite any Worker can read every Worker's secrets, the issuer's included), and a rule
// can require what GitHub says about the run: a protected ref (protectedRef) and a deployment environment
// (environment, whose required reviewers approve each run). Where that is still not the owner's own yes (agents that
// merge under the owner's GitHub account), "approval": "passkey" makes each commit's token wait for a passkey (deploys.ts).

import { b64urlEncode, type SigningKey, utf8 } from "./crypto";
import type { D1Database } from "./db";
import { HttpError } from "./grants";
import type { ApprovalRow, Deploys } from "./deploys";
import { type CloudflareIssuer, deleteCloudflareToken, mintCloudflareToken } from "./minters";
import { type Mailer, sendAlert } from "./notify";
import { GITHUB_ISSUER, type GithubClaims, issuerOf, OidcError, verifyGithubToken, verifyHayabuildToken } from "./oidc";
import type { CloudflarePolicy } from "./manifest";

export interface CiRule {
  name: string;
  source: "github" | "hayabuild"; // whose token the run shows (default github)
  repository: string;        // owner/name, for logs and a sanity check; `<source>:owner/name` for a Hayabuild rule
  repositoryId: string;      // GitHub's numeric id: what actually matches ("" for a Hayabuild rule)
  issuer: string;            // the token's iss: GitHub Actions, or the Hayabuild API (default https://api.haya.build)
  gitServer: string | null;  // Hayabuild: the git server the repository is on (git_server claim)
  check: string | null;      // Hayabuild: the hayabuild.json check (check claim)
  isolation: string[];       // Hayabuild: runner_isolation values allowed (default vm, slot-user)
  ref: string;               // e.g. refs/heads/main
  workflow: string;          // e.g. .github/workflows/deploy.yml
  events: string[];          // default push, workflow_dispatch
  minutes: number;           // token lifetime, 5-60 (default 30)
  cloudflare: CiPolicy[];
  sign: string[];            // artifact names it may sign; a trailing * matches a prefix
  protectedRef: boolean;     // the run's ref must be protected (GitHub's ref_protected claim): default false
  environment: string | null; // the job must run in this GitHub deployment environment (the environment claim)
  approval: "passkey" | null; // "passkey": a token only for a commit an approver said yes to (deploys.ts)
}

export interface CiPolicy extends Omit<CloudflarePolicy, "scope"> {
  scope: CloudflarePolicy["scope"] | "custom" | "worker";
  resources?: Record<string, unknown>;   // scope "custom": the API token resources as they are
  workers?: string[];                    // scope "worker": the Workers' ids (script tags, 32 hex), not their names
  accountWide?: boolean;                 // scope "account": says that Workers write access to every Worker is meant
}

// Permission groups that let a token change any Worker of the account when the policy's scope is the account.
const WORKERS_WRITE = /^workers (scripts (write|edit)|editor|admin|platform admin)$/i;

// Events that people without write access can start (on the default branch too) never get anything.
const NEVER = new Set([
  "pull_request", "pull_request_target", "pull_request_review", "pull_request_review_comment", "issue_comment",
  "issues", "discussion", "discussion_comment", "workflow_run", "fork", "watch"
]);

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
    const source = raw.source === undefined ? "github" : raw.source;
    if (source !== "github" && source !== "hayabuild") throw new Error(`${where}.source must be "github" or "hayabuild"`);
    const hayabuild = source === "hayabuild";
    const events = Array.isArray(raw.events) && raw.events.length ? raw.events.map(String) : hayabuild ? ["push"] : ["push", "workflow_dispatch"];
    if (events.some((e: string) => NEVER.has(e))) throw new Error(`${where}: pull request events never get credentials`);
    // A Hayabuild job is "push" only when a push started it; "manual" is anyone who can start a job on any ref.
    if (hayabuild && events.some((e: string) => e !== "push")) throw new Error(`${where}: a Hayabuild rule takes push events only`);
    const minutes = Number(raw.minutes ?? 30);
    if (!(minutes >= 5 && minutes <= 60)) throw new Error(`${where}.minutes must be 5-60`);
    const cloudflare: CiPolicy[] = (raw.cloudflare ?? []).map((p: any, j: number) => {
      const scope = p?.scope ?? "account";
      if (!["account", "zones", "r2-bucket", "custom", "worker"].includes(scope)) throw new Error(`${where}.cloudflare[${j}].scope`);
      if (!Array.isArray(p.permissions) || !p.permissions.length) throw new Error(`${where}.cloudflare[${j}] has no permissions`);
      const permissions: string[] = p.permissions.map(String);
      if (scope === "worker") {
        // Cloudflare takes a name here too, but a token keyed by name is refused on the Worker: only the id works.
        if (!Array.isArray(p.workers) || !p.workers.length || p.workers.some((w: unknown) => typeof w !== "string" || !/^[0-9a-f]{32}$/.test(w))) {
          throw new Error(`${where}.cloudflare[${j}] needs workers: the Workers' ids (32 hex characters), not their names`);
        }
        return { scope, permissions, workers: [...p.workers] };
      }
      // "custom" resources that are the whole account ("com.cloudflare.api.account.<id>": "*") count as the account.
      const wholeAccount = scope === "account"
        || (scope === "custom" && Object.entries(p.resources ?? {}).some(([key, value]) => /^com\.cloudflare\.api\.account\.[0-9a-f*]+$/.test(key) && value === "*"));
      if (wholeAccount && p.accountWide !== true && permissions.some((name) => WORKERS_WRITE.test(name))) {
        throw new Error(`${where}.cloudflare[${j}] could change every Worker of the account: use scope "worker", or set accountWide`);
      }
      if (scope === "custom" && (!p.resources || typeof p.resources !== "object")) throw new Error(`${where}.cloudflare[${j}] needs resources`);
      if (scope === "r2-bucket" && (typeof p.bucket !== "string" || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(p.bucket))) {
        throw new Error(`${where}.cloudflare[${j}] needs a valid bucket name`);
      }
      return { scope, permissions, ...(p.bucket ? { bucket: p.bucket } : {}), ...(p.resources ? { resources: p.resources } : {}) };
    });
    if (raw.protectedRef !== undefined && typeof raw.protectedRef !== "boolean") throw new Error(`${where}.protectedRef must be true or false`);
    if (hayabuild && (raw.protectedRef !== undefined || raw.environment !== undefined || raw.workflow !== undefined || raw.repositoryId !== undefined)) {
      throw new Error(`${where}: a Hayabuild rule has no workflow, repositoryId, protectedRef or environment (it names a check)`);
    }
    const isolation: string[] = hayabuild ? (Array.isArray(raw.isolation) && raw.isolation.length ? raw.isolation.map(String) : ["vm", "slot-user"]) : [];
    if (isolation.some((v) => !["vm", "slot-user", "none"].includes(v))) throw new Error(`${where}.isolation: vm, slot-user or none`);
    if (hayabuild && isolation.includes("none") && raw.approval !== "passkey") throw new Error(`${where}: isolation "none" needs "approval": "passkey"`);
    if (raw.environment !== undefined && (typeof raw.environment !== "string" || !/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,254}$/.test(raw.environment))) {
      throw new Error(`${where}.environment is malformed`);
    }
    const sign = Array.isArray(raw.sign) ? raw.sign.map(String) : [];
    if (!cloudflare.length && !sign.length) throw new Error(`${where} grants nothing`);
    if (raw.approval !== undefined && raw.approval !== "passkey") throw new Error(`${where}.approval must be "passkey"`);
    // Signatures are not gated: a rule that asks for an approval and only signs would look guarded and not be.
    if (raw.approval === "passkey" && (!cloudflare.length || sign.length)) throw new Error(`${where}: approval covers a Cloudflare token only; give signing a rule of its own`);
    const check = hayabuild ? str(raw.check, "check", /^[A-Za-z0-9._-]{1,40}$/) : null;
    return {
      name,
      source,
      repository: hayabuild
        ? str(raw.repository, "repository", /^([a-z][a-z0-9-]{0,30}:)?[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)
        : str(raw.repository, "repository", /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
      repositoryId: hayabuild ? "" : String(str(String(raw.repositoryId ?? ""), "repositoryId", /^\d+$/)),
      issuer: hayabuild ? str(raw.issuer ?? "https://api.haya.build", "issuer", /^https:\/\/[A-Za-z0-9.-]+(:\d+)?$/) : GITHUB_ISSUER,
      gitServer: hayabuild ? str(raw.gitServer, "gitServer", /^https:\/\/[A-Za-z0-9.-]+(:\d+)?(\/[A-Za-z0-9._~-]+)*$/) : null,
      check,
      isolation,
      ref: str(raw.ref, "ref", /^refs\/(heads|tags)\/.+$/),
      workflow: hayabuild ? `hayabuild.json#${check}` : str(raw.workflow, "workflow", /^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/),
      events,
      minutes,
      cloudflare,
      sign,
      protectedRef: raw.protectedRef === true,
      environment: raw.environment ?? null,
      approval: raw.approval === "passkey" ? "passkey" as const : null
    };
  });
}

export function matchRule(rules: CiRule[], c: GithubClaims): CiRule | null {
  if (NEVER.has(c.event_name)) return null;
  return rules.find((rule) => {
    if (rule.issuer !== c.iss) return false;
    if (rule.source === "hayabuild") {
      return rule.repository === c.repository
        && rule.gitServer === c.git_server
        && rule.ref === c.ref
        && rule.events.includes(c.event_name)
        && rule.check === c.check
        && rule.isolation.includes(String(c.runner_isolation));
    }
    const workflowRef = `${c.repository}/${rule.workflow}@${rule.ref}`;
    return rule.repositoryId === c.repository_id
      && rule.repository.toLowerCase() === c.repository.toLowerCase()
      && rule.ref === c.ref
      && rule.events.includes(c.event_name)
      // What GitHub says about the run. ref_protected is the string "true" for a ref under a branch protection rule
      // or ruleset; environment is set only for a job that names one (and has passed its protection rules).
      && (!rule.protectedRef || String(c.ref_protected) === "true")
      && (rule.environment === null || c.environment === rule.environment)
      // The calling workflow and the one running the job must both be this file on this ref (no reusable workflows
      // from elsewhere).
      && c.workflow_ref === workflowRef
      // GitHub may leave job_workflow_ref out for a job that is not a reusable workflow; when present it must match.
      && (c.job_workflow_ref === undefined || c.job_workflow_ref === workflowRef);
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
  deploys?: Deploys | null;             // passkey approvals for rules that ask for one
  mailer?: Mailer | null;               // alerts: a refused run, and (when asked for) every token handed out
  alerts?: readonly string[];
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export class Ci {
  private readonly now: () => number;
  constructor(private readonly config: CiConfig) {
    this.now = config.now ?? Date.now;
  }

  private async caller(request: Request): Promise<{ claims: GithubClaims; rule: CiRule }> {
    if (!this.config.audience) throw new HttpError(503, "ci_audience_not_configured", "The issuer has no OIDC audience");
    let claims: GithubClaims;
    try {
      const token = mayRequest(request);
      const iss = issuerOf(token);
      // A Hayabuild issuer is trusted only when a rule names it; anything else goes to GitHub's check.
      const hayabuild = [...new Set(this.config.rules.filter((rule) => rule.source === "hayabuild").map((rule) => rule.issuer))];
      claims = iss && iss !== GITHUB_ISSUER && hayabuild.includes(iss)
        ? await verifyHayabuildToken(token, this.config.audience, hayabuild, { now: this.now(), fetchImpl: this.config.fetchImpl })
        : await verifyGithubToken(token, this.config.audience, { now: this.now(), fetchImpl: this.config.fetchImpl });
    } catch (err) {
      if (err instanceof OidcError) throw new HttpError(401, "oidc_token_invalid", err.message);
      throw err;
    }
    const rule = matchRule(this.config.rules, claims);
    if (!rule) {
      console.log(JSON.stringify({ event: "ci_refused", repository: claims.repository, ref: claims.ref, workflow: claims.workflow_ref, eventName: claims.event_name, refProtected: String(claims.ref_protected ?? ""), environment: String(claims.environment ?? "") }));
      await sendAlert({
        db: this.config.db, mailer: this.config.mailer ?? null, kinds: this.config.alerts, now: this.now(), fetchImpl: this.config.fetchImpl,
        alert: { kind: "ci_refused", key: String(claims.repository), rows: [["Repository", String(claims.repository)], ["Ref", String(claims.ref)], ["Workflow", String(claims.workflow_ref)], ["Event", String(claims.event_name)], ["Run", String(claims.run_id ?? "")]] }
      });
      throw new HttpError(403, "no_ci_rule", "No CI rule matches this repository, ref and workflow (or the rule's protected ref or environment)");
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
    // A rule that needs the owner's yes: until this commit has it, the run is told to wait (and its OIDC token is not
    // used up, so it can ask again with a fresh one).
    let approval: ApprovalRow | null = null;
    if (rule.approval) {
      const deploys = this.config.deploys;
      if (!deploys) throw new HttpError(503, "approvals_not_configured", "This CI rule needs an approval and the issuer cannot ask for one");
      const gate = await deploys.gate(rule, claims);
      if ("pending" in gate) return gate.pending;
      approval = gate.approved;
    }
    // One Cloudflare token per OIDC token: a step that can read the OIDC token cannot mint tokens in a loop.
    const jti = typeof claims.jti === "string" && claims.jti ? claims.jti : null;
    if (!jti) throw new HttpError(401, "oidc_token_invalid", "The OIDC token has no jti");
    const used = await this.config.db.prepare("INSERT OR IGNORE INTO ci_used (jti, expires_at) VALUES (?, ?)")
      .bind(jti, Math.max(now, Number(claims.exp) * 1000)).run();
    if (!used.meta?.changes) throw new HttpError(409, "oidc_token_used", "This OIDC token was used already; request a new one");
    // One token per approval: of two runs that come for it at once, one gets it and the other asks again.
    if (approval && !(await this.config.deploys!.take(approval, runId))) {
      throw new HttpError(409, "approval_used", "This commit's approval was used already; ask again for a new one");
    }
    let minted: { id: string; value: string; missing: string[] };
    try {
      minted = await mintCloudflareToken({
        cf, name: `ci ${rule.name} ${runId}`.trim(), policies: rule.cloudflare, expiresAt, fetchImpl: this.config.fetchImpl
      });
    } catch (err) {
      console.error(`ci ${rule.name}: Cloudflare token failed: ${(err as Error).message}`);
      if (approval) await this.config.deploys!.giveBack(approval).catch(() => {});
      throw new HttpError(502, "cloudflare_failed", "Could not mint the Cloudflare token");
    }
    try {
      await this.config.db.prepare(
        "INSERT INTO ci_tokens (cf_token_id, cf_account_id, rule, repository, run_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
      ).bind(minted.id, cf.accountId, rule.name, claims.repository, runId, now, expiresAt).run();
    } catch (err) {
      // Unrecorded, the sweep would never delete it: take it back before failing.
      await deleteCloudflareToken({ cf, tokenId: minted.id, fetchImpl: this.config.fetchImpl }).catch(() => {});
      throw err;
    }
    console.log(JSON.stringify({ event: "ci_token", rule: rule.name, repository: claims.repository, ref: claims.ref, run: runId, until: new Date(expiresAt).toISOString(), ...(approval ? { approval: approval.id, sha: approval.sha, by: approval.decided_by } : {}) }));
    await sendAlert({
      db: this.config.db, mailer: this.config.mailer ?? null, kinds: this.config.alerts, now, fetchImpl: this.config.fetchImpl,
      alert: { kind: "ci_token", key: rule.name, rows: [["Rule", rule.name], ["Repository", String(claims.repository)], ["Ref", String(claims.ref)], ["Run", runId], ["Until", new Date(expiresAt).toISOString()]] }
    });
    return {
      status: "issued" as const,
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
    const now = this.now();
    const failed: string[] = [];
    for (let batch = 0; batch < 20; batch++) {
      // Deleted rows drop out of the selection; failed ones stay, so the offset skips them.
      const { results } = await this.config.db.prepare(
        "SELECT cf_token_id, cf_account_id FROM ci_tokens WHERE deleted_at IS NULL AND expires_at <= ? ORDER BY expires_at, cf_token_id LIMIT 50 OFFSET ?"
      ).bind(now, failed.length).all<{ cf_token_id: string; cf_account_id: string }>();
      if (!results.length) break;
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
      if (results.length < 50) break;
    }
    await this.config.db.prepare("DELETE FROM ci_used WHERE expires_at <= ?").bind(now).run();
    return failed;
  }
}

// What /ci/sign signs. Verifiers rebuild it from the artifact's name, its sha256 and signedAt; the prefix keeps it from
// ever being a gateway token ("sk1.") or a JWT.
export function signedMessage(name: string, sha256: string, signedAt: number): string {
  return `shipkey-sign:v1\n${name}\n${sha256}\n${signedAt}`;
}
