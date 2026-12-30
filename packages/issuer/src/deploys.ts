// Deploy approvals: a CI rule with "approval": "passkey" gets its Cloudflare token only for a commit an approver said
// yes to with a passkey.
//
// A CI rule trusts a branch: whoever can change the workflow file there decides what runs with the rule's token. Where
// the token reaches something an approval is meant to guard (the issuer's own Worker, the gateway holding provider
// keys), "it was merged" is not enough: an agent that can push and merge is not the owner. So the run asks, the owner
// is mailed a link, looks at the commit (and what changed since the last one approved for this rule) and approves it
// with a passkey; the waiting run then collects the token. GitHub's own review rules cannot say this when agents act
// under the owner's GitHub account; a passkey can.
//
//   POST {base}/ci/token                              202 {"status":"approval_pending", approval, approveUrl} until approved
//   POST {base}/ci/approvals/<id>                     what is asked: rule, repository, commit, what the token may do
//   POST {base}/ci/approvals/<id>/<action>/options    WebAuthn options for approve | reject
//   POST {base}/ci/approvals/<id>/<action>            {"credential"}: the passkey assertion
//
// An approval is for one rule (as configured when asked), one repository and one commit, and buys one token: a second
// deploy of the same commit asks again. A rejected commit stays rejected. Nothing here is a secret: the id in the
// link only shows what is asked, and only a passkey decides.

import type { PushNote } from "./devices";
import { type MailParts, mailHtml, mailText } from "./brand";
import { cloudflareItems, type PermissionItem } from "./permissions";
import type { CiRule } from "./ci";
import { randomB64, randomHex, sha256b64 } from "./crypto";
import type { D1Database } from "./db";
import { HttpError } from "./grants";
import { approvalLink, type Mailer } from "./notify";
import type { GithubClaims } from "./oidc";
import { type Approver, AssertionError, type AssertionCredential, clientDataOf, verifyAssertion } from "./webauthn";

export const APPROVAL_ID = /^ca-[0-9a-f]{24}$/;
export type DeployAction = "approve" | "reject";
export const DEPLOY_ACTIONS: DeployAction[] = ["approve", "reject"];

const PENDING_TTL_MS = 24 * 3_600_000;     // an ask nobody answers
const APPROVED_TTL_MS = 60 * 60_000;       // an approval no run collects
const CHALLENGE_TTL_MS = 5 * 60_000;
const MAX_PENDING_PER_RULE = 5;
const RETRY_SECONDS = 15;

export interface ApprovalRow {
  id: string;
  rule: string;
  rule_hash: string;
  repository: string;
  ref: string;
  sha: string;
  workflow: string;
  run_id: string;
  actor: string;
  status: string;
  created_at: number;
  expires_at: number;
  decided_by: string | null;
  decided_at: number | null;
  used_at: number | null;
  used_run: string | null;
  notified: string | null;
}

export interface DeploysConfig {
  db: D1Database;
  rules: CiRule[];
  approvers: Approver[];
  rpId: string;
  origin: string;
  appOrigins?: string[];               // the origins of the Android apps the deployment names (app.ts)
  approveUrl?: string;                 // the deploy approval page ({issuer}/deploy), mailed and shown to the run
  mailer?: Mailer | null;
  push?: (note: PushNote) => Promise<string>;   // tells the paired devices (devices.ts)
  fetchImpl?: typeof fetch;
  now?: () => number;
}

// The rule as it is configured: what an approval is tied to besides the commit.
export function ruleHash(rule: CiRule): Promise<string> {
  return sha256b64(JSON.stringify(rule));
}

// What a passkey signs for a deploy: the action, the ask, its rule (as configured), repository and commit, and a
// one-time nonce. Not a grant challenge (another prefix), so neither can stand in for the other.
export function deployChallenge(action: DeployAction, row: Pick<ApprovalRow, "id" | "rule" | "rule_hash" | "repository" | "sha">, nonce: string): Promise<string> {
  return sha256b64(`shipkey-issuer:deploy:v1\n${action}\n${row.id}\n${row.rule}\n${row.rule_hash}\n${row.repository}\n${row.sha}\n${nonce}`);
}

const iso = (ms: number | null | undefined) => (typeof ms === "number" ? new Date(ms).toISOString() : null);

export function deployNotice(row: ApprovalRow, link: string | null, locale: "en" | "zh" = "en", rule?: Pick<CiRule, "cloudflare"> & Partial<Pick<CiRule, "source" | "gitServer">> | null, assets?: string) {
  const zh = locale === "zh";
  // The deploy token's permissions, as the app shows them; the repository first.
  const hayabuild = rule?.source === "hayabuild";
  const items: PermissionItem[] = [hayabuild ? { icon: "package", label: "Hayabuild", sub: row.workflow } : { icon: "github", label: "GitHub", sub: "Actions" }, ...cloudflareItems(rule?.cloudflare ?? [])];
  const who = { avatar: "package", name: row.repository, detail: `${row.ref.replace("refs/heads/", "")} · ${row.sha.slice(0, 7)}` };
  // A Hayabuild rule's repository is `<source>:owner/name` on its git server (Forgejo's commit URL is the same shape).
  const commit = hayabuild && rule?.gitServer
    ? `${rule.gitServer}/${row.repository.replace(/^[a-z][a-z0-9-]*:/, "")}/commit/${row.sha}`
    : `https://github.com/${row.repository}/commit/${row.sha}`;
  const parts: MailParts = zh ? {
    preheader: `${row.repository} 的一次部署在等你批准（规则 ${row.rule}）。`,
    eyebrow: "部署审批",
    title: `${row.rule} 要上线，`,
    accent: "等你点头。",
    who,
    items,
    itemsLabel: "批准后这次运行拿到",
    intro: (hayabuild ? "一次 Hayabuild 任务" : "一次 GitHub Actions 运行") + "想拿这条规则的部署 token。先看这次提交改了什么，没问题再用 passkey 批准；你不批准就不会发 token。",
    rows: [["规则", row.rule, "capability"], ["仓库", row.repository, "repo"], ["分支", row.ref, "ref"], ["提交", row.sha, "commit"], ["提交链接", commit, "link"], ["workflow", row.workflow, "workflow"], ["触发人", row.actor, "actor"], ["运行", row.run_id, "run"]],
    ...(link ? { button: { href: link, label: "查看并批准" } } : {}),
    outro: "不是你在等的部署？打开链接拒绝它：这次提交之后就再也拿不到 token。什么都不做的话，申请 24 小时后失效。",
    footer: "shipkey 授权签发 · 邮件里没有任何密钥"
  } : {
    preheader: `A deploy of ${row.repository} waits for your approval (rule ${row.rule}).`,
    eyebrow: "deploy approval",
    title: `${row.rule} wants to ship.`,
    accent: "Production waits for your yes.",
    who,
    items,
    itemsLabel: "What this run gets once you approve",
    intro: (hayabuild ? "A Hayabuild job" : "A GitHub Actions run") + " asks for this rule's deploy token. Look at what the commit changes, then approve it with your passkey; no token is handed out until you do.",
    rows: [["Rule", row.rule, "capability"], ["Repository", row.repository, "repo"], ["Ref", row.ref, "ref"], ["Commit", row.sha, "commit"], ["Commit link", commit, "link"], ["Workflow", row.workflow, "workflow"], ["Actor", row.actor, "actor"], ["Run", row.run_id, "run"]],
    ...(link ? { button: { href: link, label: "Review and approve" } } : {}),
    outro: "Not a deploy you expect? Open the link and reject it: this commit then never gets a token. Left alone, the ask lapses in 24 hours.",
    footer: "shipkey grant issuer · this mail holds no key"
  };
  const subject = (zh ? `部署审批：${row.rule} ${row.sha.slice(0, 7)}` : `Deploy approval: ${row.rule} ${row.sha.slice(0, 7)}`).slice(0, 160);
  return { subject, text: mailText(parts), html: mailHtml(parts, locale, assets) };
}

export class Deploys {
  private readonly db: D1Database;
  private readonly now: () => number;
  constructor(private readonly config: DeploysConfig) {
    this.db = config.db;
    this.now = config.now ?? Date.now;
  }

  private link(id: string): string | null {
    return this.config.approveUrl ? approvalLink(this.config.approveUrl, id) : null;
  }

  private async lapse(): Promise<void> {
    await this.db.prepare("UPDATE ci_approvals SET status = 'lapsed' WHERE status IN ('pending', 'approved') AND expires_at <= ?").bind(this.now()).run();
  }

  private async row(id: string): Promise<ApprovalRow> {
    if (!APPROVAL_ID.test(id)) throw new HttpError(404, "approval_not_found", "No such deploy approval");
    await this.lapse();
    const row = await this.db.prepare("SELECT * FROM ci_approvals WHERE id = ?").bind(id).first<ApprovalRow>();
    if (!row) throw new HttpError(404, "approval_not_found", "No such deploy approval");
    return row;
  }

  private pendingAnswer(row: ApprovalRow) {
    return {
      status: "approval_pending" as const,
      rule: row.rule,
      approval: row.id,
      approveUrl: this.link(row.id),
      sha: row.sha,
      expiresAt: iso(row.expires_at),
      retryAfterSeconds: RETRY_SECONDS
    };
  }

  // Called by /ci/token for a rule that needs an approval. Answers the approval to use (not yet used up: `take` does
  // that once the run's OIDC token is accepted), or what to tell the run while it waits; throws when the commit will
  // not get a token.
  async gate(rule: CiRule, claims: GithubClaims): Promise<{ approved: ApprovalRow } | { pending: ReturnType<Deploys["pendingAnswer"]> }> {
    const sha = String(claims.sha ?? "");
    // Without the commit there is nothing to approve.
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new HttpError(401, "oidc_token_invalid", "The OIDC token names no commit");
    if (!this.config.approvers.length) throw new HttpError(503, "no_approvers", "No approvers are configured");
    const hash = await ruleHash(rule);
    const now = this.now();
    await this.lapse();
    // A changed rule is not what was asked for or approved: its asks end here and the run asks again.
    await this.db.prepare("UPDATE ci_approvals SET status = 'lapsed' WHERE rule = ? AND status IN ('pending', 'approved') AND rule_hash <> ?").bind(rule.name, hash).run();
    const live = () => this.db.prepare("SELECT * FROM ci_approvals WHERE rule = ? AND sha = ? AND status IN ('pending', 'approved')").bind(rule.name, sha).first<ApprovalRow>();
    let row = await live();
    if (row?.status === "approved") return { approved: row };
    if (row) return { pending: this.pendingAnswer(row) };
    // "No" is about the commit: asking again does not bring the question back.
    const rejected = await this.db.prepare("SELECT id FROM ci_approvals WHERE rule = ? AND sha = ? AND status = 'rejected' LIMIT 1").bind(rule.name, sha).first();
    if (rejected) throw new HttpError(403, "approval_rejected", "This commit's deploy was rejected; it needs a new commit");
    const waiting = await this.db.prepare("SELECT COUNT(*) AS n FROM ci_approvals WHERE rule = ? AND status = 'pending'").bind(rule.name).first<{ n: number }>();
    if (Number(waiting?.n ?? 0) >= MAX_PENDING_PER_RULE) throw new HttpError(429, "too_many_pending_approvals", "Too many deploys of this rule wait for an approval");
    const id = `ca-${randomHex(12)}`;
    const inserted = await this.db.prepare(
      `INSERT OR IGNORE INTO ci_approvals (id, rule, rule_hash, repository, ref, sha, workflow, run_id, actor, status, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
    ).bind(id, rule.name, hash, String(claims.repository), String(claims.ref), sha, rule.workflow, String(claims.run_id ?? ""), String(claims.actor ?? ""), now, now + PENDING_TTL_MS).run();
    row = await live();
    if (!row) throw new HttpError(409, "approval_conflict", "Ask again");
    if (row.status === "approved") return { approved: row };
    // Only the run whose insert made the ask mails about it.
    if (inserted.meta?.changes === 1 && row.id === id) {
      let notified = await this.notify(row);
      if (this.config.push) {
        const pushed = await this.config.push({ kind: "deploy", id, subject: rule.name, detail: `${row.repository} ${sha.slice(0, 7)}`, urgent: true });
        if (pushed === "sent" && notified !== "sent") notified = "pushed";
      }
      await this.db.prepare("UPDATE ci_approvals SET notified = ? WHERE id = ?").bind(notified, id).run();
      console.log(JSON.stringify({ event: "deploy_asked", approval: id, rule: rule.name, repository: row.repository, sha, run: row.run_id, notified }));
    }
    return { pending: this.pendingAnswer(row) };
  }

  // Uses an approval up: true for exactly one caller.
  async take(row: ApprovalRow, runId: string): Promise<boolean> {
    const done = await this.db.prepare("UPDATE ci_approvals SET status = 'used', used_at = ?, used_run = ? WHERE id = ? AND status = 'approved' AND expires_at > ?")
      .bind(this.now(), runId, row.id, this.now()).run();
    return done.meta?.changes === 1;
  }

  // The token could not be minted after all: the approval is good again for what is left of its time.
  async giveBack(row: ApprovalRow): Promise<void> {
    await this.db.prepare("UPDATE ci_approvals SET status = 'approved', used_at = NULL, used_run = NULL WHERE id = ? AND status = 'used'").bind(row.id).run();
  }

  private async notify(row: ApprovalRow): Promise<string> {
    const mailer = this.config.mailer;
    if (!mailer || !mailer.to.length) return "off";
    const { subject, text, html } = deployNotice(row, this.link(row.id), mailer.locale, this.config.rules.find((r) => r.name === row.rule), mailer.assets);
    try {
      const res = await (this.config.fetchImpl ?? fetch)(`${mailer.api}/accounts/${mailer.accountId}/email/sending/send`, {
        method: "POST",
        headers: { authorization: `Bearer ${mailer.token}`, "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ from: { address: mailer.from, name: mailer.fromName ?? "Grant issuer" }, to: mailer.to, subject, text, html }),
        redirect: "manual",
        signal: AbortSignal.timeout(15_000)
      });
      return res.ok ? "sent" : `failed_${res.status}`;
    } catch {
      return "failed";
    }
  }

  // What the approval page shows. The previous commit a token was handed out for gives the page its "what changed"
  // link; the first time there is none and the commit itself is the thing to read.
  async view(id: string) {
    const row = await this.row(id);
    const rule = this.config.rules.find((item) => item.name === row.rule) ?? null;
    const current = rule ? (await ruleHash(rule)) === row.rule_hash : false;
    const previous = await this.db.prepare(
      "SELECT sha FROM ci_approvals WHERE rule = ? AND repository = ? AND status = 'used' AND sha <> ? ORDER BY used_at DESC LIMIT 1"
    ).bind(row.rule, row.repository, row.sha).first<{ sha: string }>();
    return {
      id: row.id,
      status: row.status,
      rule: row.rule,
      ruleCurrent: current,
      repository: row.repository,
      // Where the commit links go: GitHub, or the git server a Hayabuild rule names (from the rule, never the job).
      repoUrl: rule?.source === "hayabuild" && rule.gitServer ? `${rule.gitServer}/${row.repository.replace(/^[a-z][a-z0-9-]*:/, "")}` : null,
      ref: row.ref,
      sha: row.sha,
      previousSha: previous?.sha ?? null,
      workflow: row.workflow,
      runId: row.run_id,
      actor: row.actor,
      createdAt: iso(row.created_at),
      expiresAt: iso(row.expires_at),
      decidedBy: row.decided_by,
      decidedAt: iso(row.decided_at),
      usedAt: iso(row.used_at),
      // What the token may do, as the rule says it now (shown only while that is what was asked).
      minutes: current && rule ? rule.minutes : null,
      cloudflare: current && rule ? rule.cloudflare : null
    };
  }

  private async pendingRow(id: string): Promise<ApprovalRow> {
    const row = await this.row(id);
    if (row.status !== "pending") throw new HttpError(409, "approval_not_pending", `This deploy approval is already ${row.status}`);
    return row;
  }

  private async sameRule(row: ApprovalRow): Promise<void> {
    const rule = this.config.rules.find((item) => item.name === row.rule);
    if (!rule || (await ruleHash(rule)) !== row.rule_hash) throw new HttpError(409, "rule_changed", "The CI rule changed after this ask; the run must ask again");
  }

  async actionOptions(id: string, action: DeployAction) {
    const row = await this.pendingRow(id);
    if (action === "approve") await this.sameRule(row);
    if (!this.config.approvers.length) throw new HttpError(503, "no_approvers", "No approvers are configured");
    const now = this.now();
    const nonce = randomB64(32);
    const challenge = await deployChallenge(action, row, nonce);
    await this.db.batch([
      this.db.prepare("DELETE FROM challenges WHERE expires_at <= ?").bind(now),
      this.db.prepare("INSERT INTO challenges (challenge, nonce, action, grant_id, expires_at) VALUES (?, ?, ?, ?, ?)")
        .bind(challenge, nonce, `deploy-${action}`, id, now + CHALLENGE_TTL_MS)
    ]);
    return {
      publicKey: {
        challenge,
        rpId: this.config.rpId,
        timeout: 120_000,
        userVerification: "required",
        allowCredentials: this.config.approvers.map((item) => ({ type: "public-key", id: item.id, transports: ["internal", "hybrid"] }))
      }
    };
  }

  // The signed assertion. The challenge is used up whether or not the signature verifies.
  async act(id: string, action: DeployAction, body: { credential?: AssertionCredential }) {
    const row = await this.pendingRow(id);
    if (action === "approve") await this.sameRule(row);
    const credential = body?.credential ?? (body as AssertionCredential);
    let signed: string;
    try {
      signed = String(clientDataOf(credential).challenge ?? "");
    } catch (err) {
      throw new HttpError(400, "passkey_invalid", (err as Error).message);
    }
    const now = this.now();
    const pending = await this.db.prepare(
      "DELETE FROM challenges WHERE challenge = ? AND action = ? AND grant_id = ? AND expires_at > ? RETURNING nonce"
    ).bind(signed, `deploy-${action}`, id, now).first<{ nonce: string }>();
    if (!pending) throw new HttpError(400, "challenge_invalid", "Ask for a new passkey challenge");
    let approver: Approver;
    try {
      approver = await verifyAssertion({
        credential, challenge: await deployChallenge(action, row, pending.nonce), rpId: this.config.rpId, origin: [this.config.origin, ...(this.config.appOrigins ?? [])], approvers: this.config.approvers
      });
    } catch (err) {
      if (err instanceof AssertionError) throw new HttpError(401, "passkey_invalid", err.message);
      throw err;
    }
    const by = `passkey:${approver.name || approver.id.slice(0, 12)}`;
    const done = await this.db.prepare(
      "UPDATE ci_approvals SET status = ?, decided_by = ?, decided_at = ?, expires_at = ? WHERE id = ? AND status = 'pending'"
    ).bind(action === "approve" ? "approved" : "rejected", by, now, action === "approve" ? now + APPROVED_TTL_MS : row.expires_at, id).run();
    if (done.meta?.changes !== 1) throw new HttpError(409, "approval_not_pending", "This deploy approval is no longer waiting");
    console.log(JSON.stringify({ event: action === "approve" ? "deploy_approved" : "deploy_rejected", approval: id, rule: row.rule, repository: row.repository, sha: row.sha, by }));
    return this.view(id);
  }

  async sweep(): Promise<void> {
    await this.lapse();
    // Lapsed asks go after three months. Rejections stay: they are what keeps a rejected commit from asking again.
    // Used ones stay too (the last gives the next ask its "what changed").
    await this.db.prepare("DELETE FROM ci_approvals WHERE status = 'lapsed' AND created_at <= ?").bind(this.now() - 90 * 86_400_000).run();
  }
}
