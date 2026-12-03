// Approval notices by email, through Cloudflare Email Sending. Only requests from environments approved before are
// mailed: they prove which environment asks (its environment key or grant token), so the notice links straight to the
// request (the approval page with its check code), and approving is one passkey touch. A stranger's request is never
// mailed: anyone can ask under any name, and only the asking session shows its code.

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

const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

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
  const lines = [
    `The environment ${notice.env} asks for a grant again (${notice.reason}).`,
    notice.note ? `Note: ${notice.note}` : "",
    notice.requestedFrom ? `From: ${notice.requestedFrom}` : "",
    "",
    link ? "Open this link and approve with your passkey:" : `Check code: ${notice.code}`,
    link ?? "",
    "",
    `Request ${notice.id}`
  ].filter((line, i, all) => line || (i > 0 && all[i - 1]));
  const text = lines.join("\n");
  const html = `<p>${lines.map((line) => (link && line === link ? `<a href="${escape(link)}">${escape(link)}</a>` : escape(line))).join("<br>")}</p>`;
  return { subject, text, html };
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
