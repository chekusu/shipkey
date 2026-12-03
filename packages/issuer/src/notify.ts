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

export function noticeMessage(notice: Notice, approveUrl: string | null) {
  const subject = `Grant request from ${notice.env}`;
  const link = approveUrl ? approvalLink(approveUrl, notice.code) : null;
  const parts: MailParts = {
    preheader: `${notice.env} asks for a grant again (${notice.reason}). One passkey touch to approve.`,
    eyebrow: "grant request",
    title: `${notice.env} asks for a grant`,
    intro: `An environment you approved before asks again: ${notice.reason}. Open the request and approve it with your passkey.`,
    rows: [["Environment", notice.env], ["Note", notice.note], ["From", notice.requestedFrom], ["Request", notice.id]],
    ...(link ? { button: { href: link, label: "Review and approve" } } : {}),
    code: notice.code,
    outro: "Not expecting this? Ignore it: nothing is granted until you approve, and the request lapses by itself.",
    footer: "shipkey grant issuer · this mail holds no key"
  };
  return { subject, text: mailText(parts), html: mailHtml(parts) };
}

// "sent", "off" (no mailer configured) or "failed_<status>". Never throws: a notice is a courtesy, not a step.
export async function sendNotice(mailer: Mailer | null, notice: Notice, approveUrl: string | null, fetchImpl: typeof fetch = fetch): Promise<string> {
  if (!mailer || !mailer.to.length) return "off";
  const { subject, text, html } = noticeMessage(notice, approveUrl);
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
