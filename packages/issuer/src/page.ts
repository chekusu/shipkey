// GET {base}/: the approval page. Type the check code a session shows, see what it asks for, approve or reject with
// a passkey; approving shows the environment key once. "Grants" lists every grant (behind a passkey too) and revokes
// an environment. The page holds no session: every action is its own passkey assertion.

export function approvalPage(base: string, title: string): string {
  const config = JSON.stringify({ base, title }).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Grants</title>
<style>
  :root { color-scheme: light dark; --line: #8884; --muted: #888; --accent: #2563eb; --bad: #dc2626; font-family: system-ui, sans-serif; }
  body { max-width: 44rem; margin: 2rem auto; padding: 0 1rem; line-height: 1.5; }
  h1 { font-size: 1.4rem; margin: 0 0 1rem; }
  nav button { margin-right: .5rem; }
  section { border: 1px solid var(--line); border-radius: .75rem; padding: 1rem; margin: 1rem 0; }
  input, button { font: inherit; padding: .5rem .75rem; border-radius: .5rem; border: 1px solid var(--line); }
  input { width: 12rem; letter-spacing: .1em; text-transform: uppercase; }
  button { cursor: pointer; background: transparent; }
  button.primary { background: var(--accent); color: #fff; border-color: var(--accent); }
  button.danger { color: var(--bad); border-color: var(--bad); }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: .25rem 1rem; margin: .5rem 0 1rem; }
  dt { color: var(--muted); } dd { margin: 0; word-break: break-word; }
  pre { white-space: pre-wrap; word-break: break-all; padding: .75rem; border: 1px solid var(--line); border-radius: .5rem; }
  table { width: 100%; border-collapse: collapse; font-size: .9rem; }
  td, th { text-align: left; padding: .35rem .25rem; border-bottom: 1px solid var(--line); vertical-align: top; }
  .muted { color: var(--muted); } .error { color: var(--bad); }
</style>
</head>
<body>
<h1 id="title"></h1>
<nav><button id="tab-approve" class="primary">Approve a request</button><button id="tab-list">Grants</button></nav>

<section id="approve">
  <p>Type the check code the requesting session shows.</p>
  <form id="find"><input id="code" autocomplete="off" placeholder="XXXX-XXXX" maxlength="12"> <button>Look up</button></form>
  <div id="request" hidden>
    <dl id="details"></dl>
    <button id="yes" class="primary">Approve with passkey</button> <button id="no" class="danger">Reject</button>
  </div>
  <div id="result"></div>
</section>

<section id="list" hidden>
  <p><button id="load">Show grants (passkey)</button></p>
  <div id="grants"></div>
</section>

<script>
const CONFIG = ${config};
const $ = (id) => document.getElementById(id);
$("title").textContent = CONFIG.title;
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
const text = (el, value, cls) => { el.textContent = value; el.className = cls || ""; };

async function api(path, body) {
  const res = await fetch(CONFIG.base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || ("HTTP " + res.status));
  return data;
}

async function sign(options) {
  const pk = options.publicKey;
  const credential = await navigator.credentials.get({ publicKey: {
    challenge: unb64(pk.challenge),
    rpId: pk.rpId, timeout: pk.timeout, userVerification: pk.userVerification,
    allowCredentials: pk.allowCredentials.map((c) => ({ type: c.type, id: unb64(c.id), transports: c.transports }))
  } });
  return {
    id: credential.id, rawId: b64(credential.rawId), type: credential.type,
    response: {
      clientDataJSON: b64(credential.response.clientDataJSON),
      authenticatorData: b64(credential.response.authenticatorData),
      signature: b64(credential.response.signature)
    }
  };
}

function rows(dl, pairs) {
  dl.replaceChildren();
  for (const [k, v] of pairs) {
    if (v === null || v === undefined || v === "") continue;
    const dt = document.createElement("dt"); dt.textContent = k;
    const dd = document.createElement("dd"); dd.textContent = String(v);
    dl.append(dt, dd);
  }
}

function summary(m) {
  if (!m) return "(manifest unavailable)";
  const out = ["credentials for " + m.tokenHours + " h, renewing without approval for " + m.renewDays + " days"];
  if (m.gateway) out.push("gateway: " + m.gateway.providers.join(", "));
  if (m.jwt) out.push("JWT for: " + m.jwt.audiences.join(", "));
  for (const p of m.cloudflare || []) out.push("Cloudflare " + p.scope + (p.bucket ? " " + p.bucket : "") + ": " + p.permissions.join(", "));
  if (m.tailscale) out.push("Tailscale: " + m.tailscale.tags.join(", "));
  for (const [svc, keys] of Object.entries((m.read && m.read.keys) || {})) out.push("reads " + svc + ": " + keys.join(", "));
  return out.join("\\n");
}

let current = null;
$("find").onsubmit = async (event) => {
  event.preventDefault();
  $("request").hidden = true; text($("result"), "");
  try {
    current = await api("/approvals/find", { code: $("code").value });
    rows($("details"), [
      ["Environment", current.env + (current.requestedEnv ? " (asked for " + current.requestedEnv + ")" : "")],
      ["Known", current.anonymous ? "no: a new environment" : "yes: approved before"],
      ["Note", current.note], ["From", current.requestedFrom], ["Asked", current.createdAt],
      ["Grants", summary(current.manifest)],
      ["Manifest", current.manifestCurrent ? null : "changed since this request: it must ask again"]
    ]);
    $("request").hidden = false;
  } catch (err) { text($("result"), err.message, "error"); }
};

async function act(action) {
  const code = $("code").value;
  try {
    const options = await api("/grants/" + current.id + "/" + action + "/options", { code });
    const done = await api("/grants/" + current.id + "/" + action, { code, credential: await sign(options) });
    $("request").hidden = true;
    const box = $("result"); box.replaceChildren();
    const p = document.createElement("p"); p.textContent = current.env + ": " + done.status + ".";
    box.append(p);
    if (done.envKeyValue) {
      const note = document.createElement("p");
      note.textContent = "Environment key, shown only now. Store it as this environment's secret (header x-cloud-env-key); new containers renew with it:";
      const pre = document.createElement("pre"); pre.textContent = done.envKeyValue;
      const copy = document.createElement("button"); copy.textContent = "Copy";
      copy.onclick = () => navigator.clipboard.writeText(done.envKeyValue).then(() => { copy.textContent = "Copied"; });
      box.append(note, pre, copy);
    }
  } catch (err) { text($("result"), err.message, "error"); }
}
$("yes").onclick = () => act("approve");
$("no").onclick = () => act("reject");

$("load").onclick = async () => {
  const box = $("grants");
  try {
    const options = await api("/admin/list/options");
    const data = await api("/admin/list", { credential: await sign(options) });
    const table = document.createElement("table");
    table.innerHTML = "<tr><th>Environment</th><th>Status</th><th>Asked</th><th>Until</th><th></th></tr>";
    for (const g of data.grants) {
      const tr = document.createElement("tr");
      for (const v of [g.env, g.status, (g.createdAt || "").slice(0, 16), (g.expiresAt || g.renewUntil || "").slice(0, 16)]) {
        const td = document.createElement("td"); td.textContent = v; tr.append(td);
      }
      const td = document.createElement("td");
      if (g.status === "issued" || g.status === "approved") {
        const b = document.createElement("button"); b.className = "danger"; b.textContent = "Revoke";
        b.onclick = async () => {
          if (!confirm("Revoke every grant of " + g.env + " and its environment key?")) return;
          try {
            const options = await api("/grants/" + g.id + "/revoke/options");
            const done = await api("/grants/" + g.id + "/revoke", { credential: await sign(options) });
            b.replaceWith(document.createTextNode("revoked " + done.revoked.length + (done.cloudflarePending.length ? ", Cloudflare token pending" : "")));
          } catch (err) { alert(err.message); }
        };
        td.append(b);
      }
      tr.append(td); table.append(tr);
    }
    const info = document.createElement("p"); info.className = "muted";
    info.textContent = "Manifest " + (data.manifestHash || "missing").slice(0, 12) + " · signing key " + (data.signingPublicKey ? data.signingPublicKey.slice(0, 12) + "…" : "missing")
      + " · Cloudflare " + (data.cloudflare ? "on" : "off") + " · Tailscale " + (data.tailscale ? "on" : "off") + " · mail " + (data.mail ? "on" : "off");
    box.replaceChildren(table, info);
  } catch (err) { text(box, err.message, "error"); }
};

const show = (tab) => {
  $("approve").hidden = tab !== "approve"; $("list").hidden = tab !== "list";
  $("tab-approve").className = tab === "approve" ? "primary" : ""; $("tab-list").className = tab === "list" ? "primary" : "";
};
$("tab-approve").onclick = () => show("approve");
$("tab-list").onclick = () => show("list");
// A link with the check code (the session prints one; a notice for a known environment mails one) opens the request.
const fromHash = decodeURIComponent(location.hash.slice(1));
if (/^[A-Za-z0-9]{4}-?[A-Za-z0-9]{4}$/.test(fromHash)) {
  $("code").value = fromHash;
  history.replaceState(null, "", location.pathname);
  $("find").requestSubmit();
}
</script>
</body>
</html>
`;
}
