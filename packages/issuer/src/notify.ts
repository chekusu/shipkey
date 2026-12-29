// Approval notices by email, through Cloudflare Email Sending. Only requests from environments approved before are
// mailed: they prove which environment asks (its environment key or grant token), so the notice links straight to the
// request (the approval page with its check code), and approving is one passkey touch. A stranger's request is never
// mailed: anyone can ask under any name, and only the asking session shows its code.

import { type MailParts, mailHtml, mailText } from "./brand";
import { type PermissionItem, agentAvatar } from "./permissions";

export interface Mailer {
  api: string;
  accountId: string;
  token: string;            // a token that may send email for the sender's domain
  from: string;
  fromName?: string;
  to: string[];
  locale?: "en" | "zh";     // the notices' language (NOTIFY_LOCALE)
  assets?: string;          // where the mails' PNGs are served (NOTIFY_ASSETS_URL); default MAIL_ASSETS
}

export interface Notice {
  id: string;
  code: string;
  env: string;
  note: string;
  requestedFrom: string;
  reason: string;           // why it waits (window over, manifest changed, ...)
  why?: string | null;      // why the agent asks, in its own words
  title?: string | null;    // what the agent calls its task
  spend?: { limitUsd: number; estimateUsd: number | null; services: string[] } | null;   // what it says it will spend, and where
  account?: string | null;  // the account the environment belongs to, as the agent names it
  again?: boolean;          // the agent explained a request that was mailed before
  // A capability request (manifest.ts capabilityInfo): what approving does and the worst case lead the mail, its tier
  // colours it. The manifest wrote them, not the agent.
  capability?: string;
  effect?: string;
  worst?: string;
  tier?: "green" | "yellow" | "red";
  items?: PermissionItem[]; // what approving gives, as the app's permission icons
}

const TIER_ZH = { green: "绿 · 只读或可撤回", yellow: "黄 · 有上限的写入或花费", red: "红 · 花钱、对外、不可撤回或改权限" } as const;
// The tier as a coloured dot in subjects and previews, where a mail's colours don't show.
const TIER_DOT = { green: "🟢", yellow: "🟡", red: "🔴" } as const;
const TIER_EN = { green: "green · read-only or undone easily", yellow: "yellow · writes or spends within a limit", red: "red · spends, publishes, cannot be undone or changes access" } as const;


// The approval page with the check code as its fragment, replacing any fragment the configured URL has.
export function approvalLink(approveUrl: string, code: string): string {
  try {
    const url = new URL(approveUrl);
    url.hash = code;
    return url.toString();
  } catch {
    return `${approveUrl.split("#")[0]}#${code}`;
  }
}

export const ENROLLED_REASON = "it came with an enrolment code you made";
// Followed by the member's name (people.ts).
export const CONFIRMED_REASON = "it needs an owner; confirmed by ";

const REASONS_ZH: Record<string, string> = {
  "its approval window is over or the manifest changed": "批准的有效期过了，或者授予的权限变了",
  "its grant cannot be renewed without a new approval": "它的授权不重新批准就续不了期",
  [ENROLLED_REASON]: "它带着你生成的登记码"
};

export function noticeMessage(notice: Notice, approveUrl: string | null, locale: "en" | "zh" = "en", assets?: string) {
  const link = approveUrl ? approvalLink(approveUrl, notice.code) : null;
  const zh = locale === "zh";
  const capReason = /^it asks for the capability (.+)$/.exec(notice.reason);
  const reason = zh ? REASONS_ZH[notice.reason] ?? (capReason ? `它申请能力 ${capReason[1]}` : notice.reason.startsWith(CONFIRMED_REASON) ? `需要负责人批准，${notice.reason.slice(CONFIRMED_REASON.length)} 已确认` : notice.reason) : notice.reason;
  // A new environment that came with an enrolment code was never approved before.
  const fresh = notice.reason === ENROLLED_REASON;
  const why = (notice.why ?? "").trim();
  const who = notice.account ? `${notice.env}（${notice.account}）` : notice.env;
  const whoEn = notice.account ? `${notice.env} (${notice.account})` : notice.env;
  // A capability request leads with what approving does and the worst case, then the agent's reason.
  const effect = (notice.effect ?? "").trim();
  const worst = (notice.worst ?? "").trim();
  const tier = notice.capability ? notice.tier ?? "red" : null;
  // The cost, by the agent's own word: "$8 · runpod, fal".
  const cost = notice.spend ? ["$" + notice.spend.limitUsd, notice.spend.services.join(", ")].filter(Boolean).join(" · ") : "";
  const task = (notice.title ?? "").trim();
  const avatar = agentAvatar(notice.env);
  const agent = { claude: "Claude", codex: "Codex", gemini: "Gemini", terminal: "" }[avatar] || "Agent";
  const asker = { avatar, name: notice.env, detail: notice.account ?? (notice.note || undefined) };
  const items = notice.items?.length ? notice.items : undefined;
  const parts: MailParts = zh ? {
    preheader: effect && notice.capability ? `${TIER_DOT[tier!]} ${effect}` : why ? `${who}：${why}` : fresh ? `新环境 ${notice.env} 申请授权（${reason}）。点一下用 passkey 批准。` : `${notice.env} 又来申请授权了（${reason}）。点一下用 passkey 批准。`,
    eyebrow: notice.again ? "授权申请 · 补充了理由" : "授权申请",
    title: `${agent} 来申请，`,
    accent: "等你批准。",
    who: asker,
    ...(tier ? { tier: { level: tier, label: TIER_ZH[tier].split(" · ")[1] } } : {}),
    items,
    itemsLabel: notice.capability ? `能力 ${notice.capability} 会给它` : "批准后它能用",
    intro: fresh ? "一个新环境带着你生成的登记码来申请。看完下面几项，用 passkey 批准。" : "这个环境你之前批准过，现在又来申请。看完下面几项，用 passkey 批准。",
    facts: [
      ...(cost ? [{ icon: "effect", label: "最多花多少（Agent 自报，不会自动截停）", text: cost, tone: "warn" as const }] : []),
      ...(notice.capability && effect ? [{ icon: "effect", label: "批了会怎样", text: effect }] : []),
      ...(notice.capability && worst ? [{ icon: "worst", label: "最坏情况", text: worst, tone: "warn" as const }] : []),
      { icon: "why", label: "申请理由（Agent 自己写的）", text: why || "没有写", tone: "why" as const },
      ...(capReason ? [] : [{ icon: "reason", label: fresh ? "为什么能申请" : "为什么要重新批准", text: reason }])
    ],
    rows: [...(task ? [["任务", task, "note"]] as [string, string, string][] : []), ...(tier ? [["能力", notice.capability!, "capability"]] as [string, string, string][] : []), ["备注", notice.note, "note"], ["来源", notice.requestedFrom, "from"], ["申请编号", notice.id, "id"]],
    ...(link ? { button: { href: link, label: "查看并批准" } } : {}),
    code: notice.code,
    codeLabel: "核对码",
    outro: "没在等这个申请？不用理它：你不批准就什么都不会发出去，申请过一段时间会自己失效。",
    footer: "shipkey 授权签发 · 邮件里没有任何密钥"
  } : {
    preheader: effect && notice.capability ? `[${tier}] ${effect}` : why ? `${whoEn}: ${why}` : `${notice.env} asks for a grant${fresh ? "" : " again"} (${reason}). One passkey touch to approve.`,
    eyebrow: notice.again ? "grant request · reason added" : "grant request",
    title: `${agent} asks for a grant.`,
    accent: "You approve.",
    who: asker,
    ...(tier ? { tier: { level: tier, label: TIER_EN[tier].split(" · ")[1] } } : {}),
    items,
    itemsLabel: notice.capability ? `What the capability ${notice.capability} gives` : "What approving gives",
    intro: fresh ? "A new environment asks, with an enrolment code you made. Read the points below, then approve with your passkey." : "An environment you approved before asks again. Read the points below, then approve with your passkey.",
    facts: [
      ...(cost ? [{ icon: "effect", label: "Costs up to (the agent's own limit, not enforced)", text: cost, tone: "warn" as const }] : []),
      ...(notice.capability && effect ? [{ icon: "effect", label: "If you approve", text: effect }] : []),
      ...(notice.capability && worst ? [{ icon: "worst", label: "Worst case", text: worst, tone: "warn" as const }] : []),
      { icon: "why", label: "Why, in the agent's words", text: why || "No reason given", tone: "why" as const },
      ...(capReason ? [] : [{ icon: "reason", label: fresh ? "Why it may ask" : "Why it needs a new approval", text: reason }])
    ],
    rows: [...(task ? [["Task", task, "note"]] as [string, string, string][] : []), ...(tier ? [["Capability", notice.capability!, "capability"]] as [string, string, string][] : []), ["Note", notice.note, "note"], ["From", notice.requestedFrom, "from"], ["Request", notice.id, "id"]],
    ...(link ? { button: { href: link, label: "Review and approve" } } : {}),
    code: notice.code,
    outro: "Not expecting this? Ignore it: nothing is granted until you approve, and the request lapses by itself.",
    footer: "shipkey grant issuer · this mail holds no key"
  };
  // A capability request's subject says what it does and how risky, so the inbox alone shows what waits.
  // One that spends says how much, where and for what instead: its effect is the same line every time.
  const subject = tier && cost
    ? (zh ? `${TIER_DOT[tier]} 最多 ${cost}${task ? `：${task}` : ""}（${notice.env}）` : `${TIER_DOT[tier]} Up to ${cost}${task ? `: ${task}` : ""} (${notice.env})`)
    : tier && effect
    ? (zh ? `${TIER_DOT[tier]} ${effect}（${notice.env}）` : `${TIER_DOT[tier]} ${effect} (${notice.env})`)
    : zh ? `授权申请：${notice.env}` : `Grant request from ${notice.env}`;
  return { subject, text: mailText(parts), html: mailHtml(parts, locale, assets) };
}

// "sent", "off" (no mailer configured) or "failed_<status>". Never throws: a notice is a courtesy, not a step.
export async function sendNotice(mailer: Mailer | null, notice: Notice, approveUrl: string | null, fetchImpl: typeof fetch = fetch): Promise<string> {
  if (!mailer || !mailer.to.length) return "off";
  const { subject, text, html } = noticeMessage(notice, approveUrl, mailer.locale, mailer.assets);
  try {
    const res = await fetchImpl(`${mailer.api}/accounts/${mailer.accountId}/email/sending/send`, {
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

// Alerts: things the owner should hear about without reading the Worker's logs. Each kind can be switched off
// (ALERT_EVENTS); the same alert (its key) is mailed at most once per quiet time, counted in the alerts table.
export const ALERT_KINDS = ["environment_approved", "renewal_refused", "limit_reached", "cleanup_pending", "ci_refused", "ci_token", "agent_name_taken"] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];
// ci_token is off unless asked for: every deploy would mail.
export const DEFAULT_ALERTS: AlertKind[] = ["environment_approved", "renewal_refused", "limit_reached", "cleanup_pending", "ci_refused", "agent_name_taken"];

export interface Alert {
  kind: AlertKind;
  key: string;                 // what makes this alert the same as an earlier one (an environment, a rule)
  rows: [string, string][];    // details, label and value
  quietMs?: number;            // default one hour
}

const ALERT_TEXT: Record<"en" | "zh", Record<AlertKind, { title: string; intro: string }>> = {
  en: {
    environment_approved: { title: "A new environment was approved", intro: "A request from an environment not approved before was approved with a passkey. If that was not you, revoke it on the approval page." },
    renewal_refused: { title: "A grant token tried to renew twice", intro: "A grant renews once with its token, and its token gets each standing capability once at a time. A second ask was refused: either a container retried, or the token is used in two places. If you do not recognise it, revoke the environment." },
    limit_reached: { title: "An environment reached a limit", intro: "Requests of this environment are being refused until its waiting requests or live grants go down." },
    cleanup_pending: { title: "Minted credentials could not be deleted", intro: "The sweep could not delete these credentials of ended grants. They expire by themselves; the sweep keeps trying." },
    ci_refused: { title: "A CI run was refused", intro: "A GitHub Actions run with a valid OIDC token asked for credentials and matched no CI rule." },
    ci_token: { title: "A CI run got a Cloudflare token", intro: "A GitHub Actions run matched a CI rule and was given its short-lived Cloudflare token." },
    agent_name_taken: { title: "An agent's environment name is taken", intro: "An agent with a workload authorization grant asked for keys, and an environment of its name was approved earlier without one. The agent is refused until you revoke that environment on the approval page; it then asks as a new one." }
  },
  zh: {
    environment_approved: { title: "批准了一个新环境", intro: "一个之前没批准过的环境的申请，被 passkey 批准了。如果不是你批的，到审批页吊销它。" },
    renewal_refused: { title: "有授权 token 想续期两次", intro: "一个授权只能用自己的 token 续期一次，同一项常驻能力也只能同时拿一份。第二次申请被拒绝了：要么是容器重试，要么是 token 同时在两个地方用。认不出来就吊销这个环境。" },
    limit_reached: { title: "一个环境到了上限", intro: "这个环境的申请现在会被拒绝，直到它的待批申请或有效授权降下来。" },
    cleanup_pending: { title: "有铸出的凭据没删掉", intro: "清理任务没能删掉这些已结束授权的凭据。它们到期会自己失效，清理任务会继续重试。" },
    ci_refused: { title: "一次 CI 运行被拒绝", intro: "一次带有效 OIDC token 的 GitHub Actions 运行来要凭据，但没有匹配任何 CI 规则。" },
    ci_token: { title: "一次 CI 运行拿到了 Cloudflare token", intro: "一次 GitHub Actions 运行匹配了 CI 规则，拿到了它的短期 Cloudflare token。" },
    agent_name_taken: { title: "一个 agent 的环境名被占用了", intro: "一个带 workload authorization grant 的 agent 来申请密钥，但同名的环境之前已经在没有这种凭证的情况下被批准过。在你到审批页吊销那个环境之前，这个 agent 的申请都会被拒绝；吊销后它会作为新环境重新申请。" }
  }
};

// An icon in front of each detail of an alert, by its label.
const ALERT_ROW_ICONS: Record<string, string> = {
  Environment: "env", Limit: "limit", From: "from", Grant: "id", "Renewed by": "renew", "Given by": "renew", Capability: "capability", Agent: "people", Request: "id", "Approved by": "people",
  Note: "note", "Cloudflare tokens": "cloud", "Tailscale keys": "key", Orphans: "waiting", Repository: "repo", Ref: "ref",
  Workflow: "workflow", Event: "activity", Run: "run", Rule: "capability", Until: "time"
};

// The one thing an alert is about, as a tile.
const ALERT_ICONS: Partial<Record<AlertKind, PermissionItem[]>> = {
  ci_refused: [{ icon: "github", label: "GitHub Actions" }],
  ci_token: [{ icon: "github", label: "GitHub Actions" }, { icon: "cf.cloudflare", label: "Cloudflare" }],
  cleanup_pending: [{ icon: "cf.cloudflare", label: "Cloudflare" }]
};

export function alertMessage(alert: Alert, locale: "en" | "zh" = "en", assets?: string) {
  const text = ALERT_TEXT[locale][alert.kind];
  const zh = locale === "zh";
  const parts: MailParts = {
    preheader: text.intro,
    eyebrow: zh ? "提醒" : "alert",
    title: text.title,
    ...(ALERT_ICONS[alert.kind] ? { items: ALERT_ICONS[alert.kind] } : {}),
    intro: text.intro,
    rows: alert.rows.map(([k, v]) => (ALERT_ROW_ICONS[k] ? [k, v, ALERT_ROW_ICONS[k]] : [k, v])) as MailParts["rows"],
    footer: zh ? "shipkey 授权签发 · 邮件里没有任何密钥" : "shipkey grant issuer · this mail holds no key"
  };
  return { subject: `${text.title}${alert.key ? `: ${alert.key}` : ""}`.slice(0, 160), text: mailText(parts), html: mailHtml(parts, locale, assets) };
}

interface AlertDb {
  prepare(sql: string): { bind(...values: unknown[]): { run(): Promise<{ meta: { changes?: number } }> } };
}

// "sent", "off" (no mailer, or the kind is switched off), "quiet" (sent within its quiet time) or "failed[_<status>]".
// Never throws: an alert must not fail what it reports on.
export async function sendAlert(args: {
  db: AlertDb; mailer: Mailer | null; kinds?: readonly string[]; alert: Alert; now: number; fetchImpl?: typeof fetch;
}): Promise<string> {
  const { db, mailer, alert, now } = args;
  try {
    console.log(JSON.stringify({ event: "alert", kind: alert.kind, key: alert.key }));
    if (!mailer || !mailer.to.length || !(args.kinds ?? DEFAULT_ALERTS).includes(alert.kind)) return "off";
    const { meta } = await db.prepare(
      `INSERT INTO alerts (key, sent_at) VALUES (?, ?)
       ON CONFLICT (key) DO UPDATE SET sent_at = excluded.sent_at WHERE alerts.sent_at <= ?`
    ).bind(`${alert.kind}:${alert.key}`, now, now - (alert.quietMs ?? 3_600_000)).run();
    if (meta.changes !== 1) return "quiet";
    const { subject, text, html } = alertMessage(alert, mailer.locale, mailer.assets);
    const res = await (args.fetchImpl ?? fetch)(`${mailer.api}/accounts/${mailer.accountId}/email/sending/send`, {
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
