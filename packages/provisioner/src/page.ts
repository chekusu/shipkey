// The approval page: open the link from the notice (the check code is the URL fragment, never sent to the server
// except in the lookup), read the plan, approve or reject with a passkey. "Tokens" lists product tokens, with revoke.

import { PAGE_FOOTER, pageHead, topBar } from "../../issuer/src/brand";

export function approvalPage(options: { base: string; title: string }): string {
  const config = JSON.stringify(options).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
${pageHead("Product tokens")}
</head>
<body>
<main>
${topBar("provisioner")}

<div class="tabs" role="tablist">
  <button id="tab-approve" role="tab" aria-selected="true">Approve</button>
  <button id="tab-list" role="tab" aria-selected="false">Tokens</button>
</div>

<section id="approve">
  <div id="lookup">
    <p class="prompt">provision --product</p>
    <h1>Approve a product token</h1>
    <p class="lead">Open the link from the notice, or type the check code of the request.</p>
    <div class="card">
      <form id="find" class="row"><input id="code" autocomplete="off" spellcheck="false" placeholder="XXXX-XXXX" maxlength="12" aria-label="Check code"><button>Look up</button></form>
    </div>
  </div>

  <div id="request" class="card" hidden>
    <div class="head-row"><span class="prompt">product token request</span><span id="status" class="badge"></span></div>
    <p class="subject" id="product"></p>
    <dl class="kv" id="details"></dl>
    <div class="actions" id="buttons">
      <button id="yes" class="go">Approve with passkey</button>
      <button id="no" class="danger">Reject</button>
    </div>
    <p class="hint" id="explain">Approving signs a gateway token for exactly this plan and writes it into the Worker's secret. Nobody sees the token, and it replaces the one the Worker had.</p>
  </div>

  <div id="result"></div>
</section>

<section id="list" hidden>
  <p class="prompt">tokens --all</p>
  <h1>Product tokens</h1>
  <p class="lead">Every token this provisioner signed. Revoking stops it at the gateway within a couple of minutes.</p>
  <div class="card">
    <button id="load" class="go">Show tokens with passkey</button>
    <div id="tokens"></div>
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
const KIND = { approved: "ok", pending: "warn", failed: "bad", rejected: "bad", lapsed: "", revoked: "bad", live: "ok" };
const badge = (s) => el("span", "badge " + (KIND[s] || ""), s);

async function api(path, body) {
  const res = await fetch(CONFIG.base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || ("HTTP " + res.status));
  return data;
}

async function withPasskey(body) {
  const pk = (await api("/actions/options", body)).publicKey;
  const credential = await navigator.credentials.get({ publicKey: {
    challenge: unb64(pk.challenge), rpId: pk.rpId, timeout: pk.timeout, userVerification: pk.userVerification,
    allowCredentials: pk.allowCredentials.map((c) => ({ type: c.type, id: unb64(c.id), transports: c.transports }))
  } });
  return api("/actions/act", { ...body, credential: {
    id: credential.id, rawId: b64(credential.rawId), type: credential.type,
    response: { clientDataJSON: b64(credential.response.clientDataJSON), authenticatorData: b64(credential.response.authenticatorData), signature: b64(credential.response.signature) }
  } });
}

function chips(items) { const box = el("div", "chips"); for (const i of items) box.append(el("span", "chip", i)); return box; }

function show(r) {
  $("product").textContent = r.product;
  $("status").replaceWith(Object.assign(badge(r.status), { id: "status" }));
  const target = el("span", "mono", r.worker + " → " + r.secretName);
  const dl = $("details"); dl.replaceChildren();
  for (const [k, v] of [["Writes into", target], ["Providers", chips(r.providers)], ["Valid for", r.days + " days"], ["Audience", r.audience],
      ["Asked by", r.requestedBy], ["Note", r.note], ["Asked", when(r.createdAt)], ["Token", r.token ? el("span", "mono", r.token) : null], ["Error", r.error]]) {
    if (v === null || v === undefined || v === "") continue;
    dl.append(el("dt", "", k));
    const dd = el("dd"); if (v instanceof Node) dd.append(v); else dd.textContent = String(v); dl.append(dd);
  }
  const pending = r.status === "pending";
  $("buttons").hidden = $("explain").hidden = !pending;
  $("yes").disabled = $("no").disabled = false;
  $("lookup").hidden = true;
  $("request").hidden = false;
}

let code = "";
async function find(value) {
  $("result").replaceChildren(); $("request").hidden = true;
  try { code = value; show((await api("/approvals/find", { code })).request); } catch (err) { notice($("result"), err.message, "bad"); }
}
$("find").onsubmit = (event) => { event.preventDefault(); find($("code").value); };
for (const [id, action] of [["yes", "approve"], ["no", "reject"]]) {
  $(id).onclick = async () => {
    $("yes").disabled = $("no").disabled = true;
    try {
      const r = (await withPasskey({ action, code })).request;
      show(r);
      if (r.status === "approved") notice($("result"), "Done: the token is in " + r.worker + " as " + r.secretName + ".", "ok");
      else if (r.status === "failed") notice($("result"), "The token could not be written, and was revoked: " + (r.error || ""), "bad");
      else notice($("result"), r.product + ": " + r.status + ".");
    } catch (err) { $("yes").disabled = $("no").disabled = false; notice($("result"), err.message, "bad"); }
  };
}

$("load").onclick = async () => {
  const box = $("tokens");
  try {
    const data = await withPasskey({ action: "list" });
    $("load").hidden = true;
    const wrap = el("div", "table-wrap");
    const table = el("table");
    table.innerHTML = "<tr><th>Product</th><th>Writes into</th><th>Until</th><th></th></tr>";
    for (const t of data.tokens) {
      const tr = table.insertRow();
      const name = el("td"); name.append(el("div", "", t.product), el("div", "muted mono tiny", t.gid));
      const target = el("td"); target.append(el("div", "mono tiny", t.worker + " → " + t.secretName), chips(t.providers));
      tr.append(name, target, el("td", "muted", t.revokedAt ? "" : when(t.expiresAt)));
      const td = el("td"); tr.append(td);
      if (t.revokedAt) td.append(badge("revoked"));
      else {
        const b = el("button", "danger small", "Revoke");
        b.onclick = async () => {
          if (!confirm("Revoke the token of " + t.product + "? Its Worker stops reaching the gateway.")) return;
          try { await withPasskey({ action: "revoke", token: t.gid }); b.replaceWith(badge("revoked")); } catch (err) { alert(err.message); }
        };
        td.append(b);
      }
    }
    wrap.append(table);
    box.replaceChildren(wrap);
    if (!data.tokens.length) box.append(el("p", "hint", "No product tokens yet."));
  } catch (err) { notice(box, err.message, "bad"); }
};

const tab = (t) => {
  $("approve").hidden = t !== "approve"; $("list").hidden = t !== "list";
  $("tab-approve").setAttribute("aria-selected", String(t === "approve"));
  $("tab-list").setAttribute("aria-selected", String(t === "list"));
};
$("tab-approve").onclick = () => tab("approve");
$("tab-list").onclick = () => tab("list");

const fromHash = decodeURIComponent(location.hash.slice(1));
if (fromHash) { history.replaceState(null, "", location.pathname); $("code").value = fromHash; find(fromHash); }
</script>
</body>
</html>`;
}
