// Approval notices by email, through Cloudflare Email Sending. Only requests from environments approved before are
// mailed (a stranger's request is not: anyone can ask, and the owner would be mailed by anyone). A notice names the
// environment and links to the approval page; it never carries the check code, so it cannot be used to approve.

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
  env: string;
  note: string;
  requestedFrom: string;
  reason: string;           // why it waits (window over, manifest changed, ...)
}

const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function noticeMessage(notice: Notice, approveUrl: string | null) {
  const subject = `Grant request from ${notice.env}`;
  const lines = [
    `The environment ${notice.env} asks for a grant again (${notice.reason}).`,
    notice.note ? `Note: ${notice.note}` : "",
    notice.requestedFrom ? `From: ${notice.requestedFrom}` : "",
    "",
    "To approve, type the check code its session shows on the approval page.",
    approveUrl ?? "",
    "",
    `Request ${notice.id}`
  ].filter((line, i, all) => line || (i > 0 && all[i - 1]));
  const text = lines.join("\n");
  const html = `<p>${lines.map((line) => (line === approveUrl && approveUrl ? `<a href="${escape(approveUrl)}">${escape(approveUrl)}</a>` : escape(line))).join("<br>")}</p>`;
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
