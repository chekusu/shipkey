// The weekly digest: once a week (Monday, the first scheduled run at or after DIGEST_HOUR_UTC) the owner gets one mail
// that looks back over what was asked and approved, so approvals are reviewed in one place instead of one at a time.
// It counts only what the issuer itself knows (its D1). Usage of what was granted (gateway calls, scout mail sent) is
// not here: the digest says so instead of guessing.

import type { D1Database } from "./db";
import { type MailParts, mailHtml, mailText } from "./brand";
import type { CapabilityTier } from "./manifest";
import type { Mailer } from "./notify";

const DAY = 86_400_000;
const WEEK = 7 * DAY;

// Monday 00:00 UTC is 09:00 in Tokyo.
export const DIGEST_HOUR_UTC = 0;

// The week a run at `now` reports on, as the date of its Monday (UTC), or null when no digest is due yet that day.
export function digestWeek(now: number, hourUtc = DIGEST_HOUR_UTC): string | null {
  const d = new Date(now);
  if (d.getUTCDay() !== 1 || d.getUTCHours() < hourUtc) return null;
  return d.toISOString().slice(0, 10);
}

export interface DigestCap { name: string; tier: CapabilityTier; effect: string }

export interface DigestData {
  from: number;
  to: number;
  asked: number;            // requests that waited for a person (mailed, pushed or not)
  approved: number;         // of those, approved with a passkey
  rejected: number;
  lapsed: number;           // nobody answered
  pending: number;          // still waiting now
  renewed: number;          // grants that renewed by themselves (environment key, grant token, held capability)
  byApprover: [string, number][];
  byTier: Record<CapabilityTier | "grant", number>;   // passkey approvals, by what was approved
  envs: { env: string; asked: number; approved: number }[];
  held: { env: string; cap: string; tier: CapabilityTier; effect: string; renewUntil: number }[];
}

type Row = Record<string, any>;

export async function collectDigest(db: D1Database, now: number, cap: (name: string) => DigestCap | null): Promise<DigestData> {
  const from = now - WEEK;
  // A request that waited for a person has `notified` set; the ones approved by a key or token are inserted approved.
  const rows = (await db.prepare(
    `SELECT env, profile, status, approved_by, approved_at, ended_by, notified, created_at FROM grants
     WHERE created_at >= ? AND created_at < ?`
  ).bind(from, now).all<Row>()).results;
  const waited = rows.filter((r) => r.notified !== null && r.notified !== undefined);
  // Approvals by when they were given, so a request asked last week and approved this week is counted this week.
  const passkey = (await db.prepare(
    `SELECT env, profile, approved_by FROM grants
     WHERE approved_at >= ? AND approved_at < ? AND approved_by LIKE 'passkey:%' AND notified IS NOT NULL`
  ).bind(from, now).all<Row>()).results;
  const tierOf = (profile: string): CapabilityTier | "grant" => {
    if (!profile.startsWith("cap:")) return "grant";
    return cap(profile.slice(4))?.tier ?? "red";
  };
  const byTier: DigestData["byTier"] = { grant: 0, green: 0, yellow: 0, red: 0 };
  for (const r of passkey) byTier[tierOf(String(r.profile ?? ""))]++;
  const approvers = new Map<string, number>();
  for (const r of passkey) approvers.set(r.approved_by.slice(8), (approvers.get(r.approved_by.slice(8)) ?? 0) + 1);
  const envs = new Map<string, { asked: number; approved: number }>();
  for (const r of waited) {
    const e = envs.get(r.env) ?? { asked: 0, approved: 0 };
    e.asked++;
    envs.set(r.env, e);
  }
  for (const r of passkey) {
    const e = envs.get(r.env) ?? { asked: 0, approved: 0 };
    e.approved++;
    envs.set(r.env, e);
  }
  const pending = await db.prepare("SELECT COUNT(*) AS n FROM grants WHERE status = 'pending'").first<Row>();
  const held = (await db.prepare("SELECT env, cap, renew_until FROM env_caps WHERE renew_until > ? ORDER BY env, cap").bind(now).all<Row>()).results;
  return {
    from, to: now,
    asked: waited.length,
    approved: passkey.length,
    rejected: waited.filter((r) => r.status === "rejected").length,
    lapsed: waited.filter((r) => r.status === "lapsed" && r.ended_by === "timeout").length,
    pending: Number(pending?.n ?? 0),
    renewed: rows.filter((r) => r.notified === null || r.notified === undefined).length,
    byApprover: [...approvers].sort((a, b) => b[1] - a[1]),
    byTier,
    envs: [...envs].map(([env, v]) => ({ env, ...v })).sort((a, b) => b.asked - a.asked),
    held: held.map((h) => {
      const info = cap(h.cap);
      return { env: h.env, cap: h.cap, tier: info?.tier ?? "red", effect: info?.effect ?? "", renewUntil: Number(h.renew_until) };
    })
  };
}

const TIER_ZH: Record<CapabilityTier, string> = { green: "绿", yellow: "黄", red: "红" };
const day = (ms: number) => new Date(ms + 9 * 3_600_000).toISOString().slice(0, 10);   // dates as seen in Tokyo

export function digestMessage(d: DigestData, approveUrl: string | null, locale: "en" | "zh" = "en", assets?: string) {
  const zh = locale === "zh";
  const range = `${day(d.from)} – ${day(d.to - 1)}`;
  const soon = d.held.filter((h) => h.renewUntil - d.to < WEEK);
  const heldText = (h: DigestData["held"][number]) =>
    `${h.env} · ${h.cap}${zh ? `（${TIER_ZH[h.tier]}${h.effect ? `，${h.effect}` : ""}）` : ` (${h.tier}${h.effect ? `, ${h.effect}` : ""})`}${zh ? `，到 ${day(h.renewUntil)}` : `, until ${day(h.renewUntil)}`}`;
  const rows: [string, string, string][] = zh ? [
    ["本周批准", `${d.approved} 次（授权 ${d.byTier.grant}，绿 ${d.byTier.green}，黄 ${d.byTier.yellow}，红 ${d.byTier.red}）`, "approved"],
    ["等人处理的申请", `${d.asked} 个：拒绝 ${d.rejected}，没人理过期 ${d.lapsed}，现在还在等 ${d.pending}`, "waiting"],
    ["自动续期", `${d.renewed} 次（环境密钥、授权令牌或已持有的能力，没打扰你）`, "renew"],
    ["谁批的", d.byApprover.map(([who, n]) => `${who} ${n}`).join("，") || "无", "people"],
    ["申请最多的环境", d.envs.slice(0, 5).map((e) => `${e.env} ${e.asked}（批 ${e.approved}）`).join("，") || "无", "activity"],
    ["持有的常驻能力", d.held.map(heldText).join("；") || "无", "held"],
    ["一周内到期", soon.map(heldText).join("；") || "无", "ending"],
    ["用量", "未知：网关和 Scout 的调用量还没接进摘要", "limit"]
  ] : [
    ["Approved this week", `${d.approved} (grants ${d.byTier.grant}, green ${d.byTier.green}, yellow ${d.byTier.yellow}, red ${d.byTier.red})`, "approved"],
    ["Requests that waited", `${d.asked}: rejected ${d.rejected}, lapsed unanswered ${d.lapsed}, still waiting ${d.pending}`, "waiting"],
    ["Renewed by themselves", `${d.renewed} (environment key, grant token or a held capability)`, "renew"],
    ["Approved by", d.byApprover.map(([who, n]) => `${who} ${n}`).join(", ") || "none", "people"],
    ["Busiest environments", d.envs.slice(0, 5).map((e) => `${e.env} ${e.asked} (approved ${e.approved})`).join(", ") || "none", "activity"],
    ["Standing capabilities held", d.held.map(heldText).join("; ") || "none", "held"],
    ["Ending within a week", soon.map(heldText).join("; ") || "none", "ending"],
    ["Usage", "unknown: gateway and Scout usage is not in the digest yet", "limit"]
  ];
  const parts: MailParts = zh ? {
    preheader: `本周批准 ${d.approved} 次，红色 ${d.byTier.red} 次，还在等 ${d.pending} 个。`,
    eyebrow: `每周授权回看 · ${range}`,
    title: "这一周，",
    accent: `你批准了 ${d.approved} 次。`,
    intro: "过去 7 天谁申请了什么、你批了什么、哪些能力还在生效。哪项不该再有，打开批准页撤掉。",
    rows,
    ...(approveUrl ? { button: { href: approveUrl, label: "打开批准页" } } : {}),
    footer: "shipkey 授权签发 · 每周一 09:00（东京）· 邮件里没有任何密钥"
  } : {
    preheader: `${d.approved} approvals this week, ${d.byTier.red} red, ${d.pending} still waiting.`,
    eyebrow: `weekly grant review · ${range}`,
    title: "This week,",
    accent: `you approved ${d.approved}.`,
    intro: "Who asked for what in the last 7 days, what you approved, and which capabilities are still held. Revoke on the approval page what should not stay.",
    rows,
    ...(approveUrl ? { button: { href: approveUrl, label: "Open the approval page" } } : {}),
    footer: "shipkey grant issuer · Mondays 09:00 Tokyo · this mail holds no key"
  };
  const subject = zh ? `授权周报 ${range}：批准 ${d.approved} 次（红 ${d.byTier.red}）` : `Grants ${range}: ${d.approved} approved (${d.byTier.red} red)`;
  return { subject, text: mailText(parts), html: mailHtml(parts, locale, assets) };
}

// Sends the digest for this week once: "sent", "off", "not_due", "already_sent" or "failed_<status>".
export async function sendDigest(args: {
  db: D1Database; mailer: Mailer | null; now: number; approveUrl: string | null;
  cap: (name: string) => DigestCap | null; fetchImpl?: typeof fetch;
}): Promise<string> {
  const week = digestWeek(args.now);
  if (!week) return "not_due";
  if (!args.mailer || !args.mailer.to.length) return "off";
  // Claim the week first, so two overlapping runs do not both mail.
  const claimed = await args.db.prepare("INSERT INTO digests (week, sent_at, result) VALUES (?, ?, 'sending') ON CONFLICT (week) DO NOTHING")
    .bind(week, args.now).run();
  if (!claimed.meta.changes) return "already_sent";
  let result: string;
  try {
    const { subject, text, html } = digestMessage(await collectDigest(args.db, args.now, args.cap), args.approveUrl, args.mailer.locale, args.mailer.assets);
    const res = await (args.fetchImpl ?? fetch)(`${args.mailer.api}/accounts/${args.mailer.accountId}/email/sending/send`, {
      method: "POST",
      headers: { authorization: `Bearer ${args.mailer.token}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ from: { address: args.mailer.from, name: args.mailer.fromName ?? "Grant issuer" }, to: args.mailer.to, subject, text, html }),
      redirect: "manual",
      signal: AbortSignal.timeout(15_000)
    });
    result = res.ok ? "sent" : `failed_${res.status}`;
  } catch (err) {
    console.error(`issuer: weekly digest failed: ${(err as Error).message}`);
    result = "failed";
  }
  // A failed send gives the week back, so the next run tries again.
  if (result === "sent") await args.db.prepare("UPDATE digests SET result = ? WHERE week = ?").bind(result, week).run();
  else await args.db.prepare("DELETE FROM digests WHERE week = ?").bind(week).run();
  return result;
}
