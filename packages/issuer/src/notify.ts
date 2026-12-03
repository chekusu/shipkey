// Approval notices by email, through Cloudflare Email Sending. Only requests from environments approved before are
// mailed: they prove which environment asks (its environment key or grant token), so the notice links straight to the
// request (the approval page with its check code), and approving is one passkey touch. A stranger's request is never
// mailed: anyone can ask under any name, and only the asking session shows its code.

import { type MailParts, mailHtml, mailText } from "./brand";

export interface Mailer {
  api: string;
  accountId: string;
  token: string;            // a token that may send email for the sender's domain
  from: string;
  fromName?: string;
  to: string[];
  locale?: "en" | "zh";     // the notices' language (NOTIFY_LOCALE)
}

export interface Notice {
  id: string;
  code: string;
  env: string;
  note: string;
  requestedFrom: string;
  reason: string;           // why it waits (window over, manifest changed, ...)
}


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

const REASONS_ZH: Record<string, string> = {
  "its approval window is over or the manifest changed": "批准的有效期过了，或者授予的权限变了",
  "its grant cannot be renewed without a new approval": "它的授权不重新批准就续不了期"
};

export function noticeMessage(notice: Notice, approveUrl: string | null, locale: "en" | "zh" = "en") {
  const link = approveUrl ? approvalLink(approveUrl, notice.code) : null;
  const zh = locale === "zh";
  const reason = zh ? REASONS_ZH[notice.reason] ?? notice.reason : notice.reason;
  const parts: MailParts = zh ? {
    preheader: `${notice.env} 又来申请授权了（${reason}）。点一下用 passkey 批准。`,
    eyebrow: "授权申请",
    title: `${notice.env} 申请授权`,
    intro: `一个你之前批准过的环境又来申请了：${reason}。打开申请，用 passkey 批准。`,
    rows: [["环境", notice.env], ["备注", notice.note], ["来源", notice.requestedFrom], ["申请编号", notice.id]],
    ...(link ? { button: { href: link, label: "查看并批准" } } : {}),
    code: notice.code,
    codeLabel: "核对码",
    outro: "没在等这个申请？不用理它：你不批准就什么都不会发出去，申请过一段时间会自己失效。",
    footer: "shipkey 授权签发 · 邮件里没有任何密钥"
  } : {
    preheader: `${notice.env} asks for a grant again (${reason}). One passkey touch to approve.`,
    eyebrow: "grant request",
    title: `${notice.env} asks for a grant`,
    intro: `An environment you approved before asks again: ${reason}. Open the request and approve it with your passkey.`,
    rows: [["Environment", notice.env], ["Note", notice.note], ["From", notice.requestedFrom], ["Request", notice.id]],
    ...(link ? { button: { href: link, label: "Review and approve" } } : {}),
    code: notice.code,
    outro: "Not expecting this? Ignore it: nothing is granted until you approve, and the request lapses by itself.",
    footer: "shipkey grant issuer · this mail holds no key"
  };
  const subject = zh ? `授权申请：${notice.env}` : `Grant request from ${notice.env}`;
  return { subject, text: mailText(parts), html: mailHtml(parts, locale) };
}

// "sent", "off" (no mailer configured) or "failed_<status>". Never throws: a notice is a courtesy, not a step.
export async function sendNotice(mailer: Mailer | null, notice: Notice, approveUrl: string | null, fetchImpl: typeof fetch = fetch): Promise<string> {
  if (!mailer || !mailer.to.length) return "off";
  const { subject, text, html } = noticeMessage(notice, approveUrl, mailer.locale);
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
