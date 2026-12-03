// GET {base}/: the approval page. Open the link a session or a notice gives (the check code is the URL fragment), see
// what the environment asks for, approve or reject with a passkey; approving shows the environment key once. "Grants"
// lists every grant (behind a passkey too) and revokes an environment. The page holds no session: every action is its
// own passkey assertion.

import { PAGE_FOOTER, pageHead, topBar } from "./brand";

export function approvalPage(base: string, title: string): string {
  const config = JSON.stringify({ base, title }).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
${pageHead("Grants")}
</head>
<body>
<main>
${topBar("grant issuer")}

<div class="tabs" role="tablist">
  <button id="tab-approve" role="tab" aria-selected="true">Approve</button>
  <button id="tab-list" role="tab" aria-selected="false">Grants</button>
</div>

<section id="approve">
  <div id="lookup">
    <p class="prompt">cloud-keys ensure</p>
    <h1>Approve a request</h1>
    <p class="lead">Open the link the session or the notice gives you, or type the check code the session shows.</p>
    <div class="card">
      <form id="find" class="row"><input id="code" autocomplete="off" spellcheck="false" placeholder="XXXX-XXXX" maxlength="12" aria-label="Check code"><button>Look up</button></form>
    </div>
  </div>

  <div id="request" class="card" hidden>
    <div class="head-row">
      <span class="prompt">grant request</span><span id="known" class="badge"></span>
    </div>
    <p class="subject" id="env"></p>
    <dl class="kv" id="details"></dl>
    <div class="actions">
      <button id="yes" class="go">Approve with passkey</button>
      <button id="no" class="danger">Reject</button>
    </div>
    <p class="hint">Your passkey signs this request and exactly these permissions; it cannot approve anything else.</p>
  </div>

  <div id="result"></div>
</section>

<section id="list" hidden>
  <p class="prompt">grants --all</p>
  <h1>Grants</h1>
  <p class="lead">Every environment and what it holds. Revoking ends its grants and its environment key at once.</p>
  <div class="card">
    <button id="load" class="go">Show grants with passkey</button>
    <div id="grants"></div>
  </div>
</section>
${PAGE_FOOTER}
</main>

<script>
const CONFIG = ${config};
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
const notice = (box, text, kind) => { box.replaceChildren(el("div", "notice " + (kind || ""), text)); };
const when = (iso) => iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "";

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

function chips(items) {
  const box = el("div", "chips");
  for (const item of items) box.append(el("span", "chip", item));
  return box;
}

// What the grant gives: one group per kind of credential, the items as chips.
function grantsOf(m) {
  if (!m) return el("span", "muted", "(the manifest is unavailable)");
  const box = el("div", "groups");
  const group = (label, items) => { const row = el("div"); row.append(el("div", "group-label", label), chips(items)); box.append(row); };
  box.append(el("div", "", m.tokenHours + " h at a time, renewing without you for " + m.renewDays + " days"));
  if (m.gateway) group("Model gateway", m.gateway.providers);
  if (m.jwt) group("JWT for", m.jwt.audiences);
  for (const p of m.cloudflare || []) group("Cloudflare " + p.scope + (p.bucket ? " " + p.bucket : ""), p.permissions);
  if (m.tailscale) group("Tailscale", m.tailscale.tags);
  for (const [svc, keys] of Object.entries((m.read && m.read.keys) || {})) group("Reads " + svc, keys);
  return box;
}

function rows(dl, pairs) {
  dl.replaceChildren();
  for (const [k, v] of pairs) {
    if (v === null || v === undefined || v === "") continue;
    dl.append(el("dt", "", k));
    const dd = el("dd");
    if (v instanceof Node) dd.append(v); else dd.textContent = String(v);
    dl.append(dd);
  }
}

let current = null;
$("find").onsubmit = async (event) => {
  event.preventDefault();
  $("request").hidden = true; $("result").replaceChildren();
  try {
    current = await api("/approvals/find", { code: $("code").value });
    $("env").textContent = current.env;
    const known = $("known");
    known.textContent = current.anonymous ? "new environment" : "approved before";
    known.className = "badge " + (current.anonymous ? "warn" : "ok");
    rows($("details"), [
      ["Asked for", current.requestedEnv && current.requestedEnv !== current.env ? current.requestedEnv : null],
      ["Note", current.note],
      ["From", current.requestedFrom],
      ["Asked", when(current.createdAt)],
      ["Check code", el("span", "mono", $("code").value.toUpperCase())],
      ["Grants", grantsOf(current.manifest)],
      ["Manifest", current.manifestCurrent ? null : "changed since this request: it must ask again"]
    ]);
    $("yes").disabled = $("no").disabled = !current.manifestCurrent;
    $("lookup").hidden = true;
    $("request").hidden = false;
  } catch (err) { notice($("result"), err.message, "bad"); }
};

async function act(action) {
  const code = $("code").value;
  $("yes").disabled = $("no").disabled = true;
  try {
    const options = await api("/grants/" + current.id + "/" + action + "/options", { code });
    const done = await api("/grants/" + current.id + "/" + action, { code, credential: await sign(options) });
    $("request").hidden = true;
    const box = $("result"); box.replaceChildren();
    const ok = done.status === "approved" || done.status === "issued";
    box.append(el("div", "notice " + (ok ? "ok" : ""), current.env + ": " + done.status + (ok ? ". The session picks it up by itself." : ".")));
    if (done.envKeyValue) {
      const secret = el("div", "secret");
      secret.append(el("p", "", "Environment key — shown only now."));
      secret.append(el("pre", "", done.envKeyValue));
      const copy = el("button", "small", "Copy");
      copy.onclick = () => navigator.clipboard.writeText(done.envKeyValue).then(() => { copy.textContent = "Copied"; });
      secret.append(copy);
      const how = el("p", "hint");
      how.append("Store it as this environment's network secret for ", el("code", "", location.host), " with header ", el("code", "", "x-cloud-env-key"), ". New containers renew with it.");
      secret.append(how);
      box.append(secret);
    }
  } catch (err) {
    $("yes").disabled = $("no").disabled = false;
    notice($("result"), err.message, "bad");
  }
}
$("yes").onclick = () => act("approve");
$("no").onclick = () => act("reject");

const statusBadge = (s) => el("span", "badge " + ({ issued: "ok", approved: "ok", pending: "warn", revoked: "bad", rejected: "bad" }[s] || ""), s);

$("load").onclick = async () => {
  const box = $("grants");
  try {
    const options = await api("/admin/list/options");
    const data = await api("/admin/list", { credential: await sign(options) });
    $("load").hidden = true;
    const wrap = el("div", "table-wrap");
    const table = el("table");
    table.innerHTML = "<tr><th>Environment</th><th>Status</th><th>Until</th><th></th></tr>";
    for (const g of data.grants) {
      const tr = el("tr");
      const name = el("td"); name.append(el("div", "mono", g.env), el("div", "muted mono tiny", g.id));
      const status = el("td"); status.append(statusBadge(g.status));
      tr.append(name, status, el("td", "muted", when(g.expiresAt || g.renewUntil)));
      const td = el("td");
      if (g.status === "issued" || g.status === "approved") {
        const b = el("button", "danger small", "Revoke");
        b.onclick = async () => {
          if (!confirm("Revoke every grant of " + g.env + " and its environment key?")) return;
          try {
            const options = await api("/grants/" + g.id + "/revoke/options");
            const done = await api("/grants/" + g.id + "/revoke", { credential: await sign(options) });
            b.replaceWith(statusBadge("revoked"));
            if (done.cloudflarePending && done.cloudflarePending.length) td.append(el("div", "muted", "Cloudflare token pending"));
          } catch (err) { alert(err.message); }
        };
        td.append(b);
      }
      tr.append(td); table.append(tr);
    }
    wrap.append(table);
    const info = el("p", "hint mono");
    info.textContent = "manifest " + (data.manifestHash || "missing").slice(0, 12) + " · key " + (data.signingPublicKey ? data.signingPublicKey.slice(0, 12) + "…" : "missing")
      + " · cloudflare " + (data.cloudflare ? "on" : "off") + " · tailscale " + (data.tailscale ? "on" : "off") + " · mail " + (data.mail ? "on" : "off");
    box.replaceChildren(wrap, info);
  } catch (err) { notice(box, err.message, "bad"); }
};

const show = (tab) => {
  $("approve").hidden = tab !== "approve"; $("list").hidden = tab !== "list";
  $("tab-approve").setAttribute("aria-selected", String(tab === "approve"));
  $("tab-list").setAttribute("aria-selected", String(tab === "list"));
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
