// The approval page: open the link from the notice (the check code is the URL fragment, never sent to the server
// except in the lookup), read the plan, approve or reject with a passkey. Below it: the product tokens, with revoke.

export function approvalPage(options: { base: string; title: string }): string {
  const config = JSON.stringify(options).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Product tokens</title>
<style>
  :root { color-scheme: light dark; --fg: #1d1d1f; --bg: #fff; --muted: #6e6e73; --line: #d2d2d7; --accent: #0a66d8; --bad: #c0362c; }
  @media (prefers-color-scheme: dark) { :root { --fg: #f5f5f7; --bg: #111; --muted: #a1a1a6; --line: #3a3a3c; --accent: #4c9bff; --bad: #ff6b5e; } }
  body { margin: 0; padding: 24px 16px; font: 16px/1.5 system-ui, sans-serif; color: var(--fg); background: var(--bg); }
  main { max-width: 640px; margin: 0 auto; }
  h1 { font-size: 22px; margin: 0 0 16px; }
  input { font: inherit; padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; background: transparent; color: inherit; width: 10em; text-transform: uppercase; }
  button { font: inherit; padding: 8px 14px; border-radius: 8px; border: 1px solid var(--line); background: transparent; color: inherit; cursor: pointer; }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button.danger { color: var(--bad); }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: 4px 16px; margin: 16px 0; }
  dt { color: var(--muted); } dd { margin: 0; overflow-wrap: anywhere; }
  .ok { color: var(--accent); } .err { color: var(--bad); }
  table { width: 100%; border-collapse: collapse; font-size: 14px; } td, th { text-align: left; padding: 6px 4px; border-top: 1px solid var(--line); vertical-align: top; }
  section { margin-bottom: 32px; }
</style>
</head>
<body>
<main>
<h1>Product tokens</h1>
<section>
  <form id="find"><input id="code" placeholder="XXXX-XXXX" autocomplete="off"> <button>Look up</button></form>
  <div id="request" hidden>
    <dl id="details"></dl>
    <button id="yes" class="primary">Approve with passkey</button> <button id="no" class="danger">Reject</button>
  </div>
  <p id="result"></p>
</section>
<section>
  <button id="load">Show product tokens (passkey)</button>
  <div id="tokens"></div>
</section>
</main>
<script>
const CONFIG = ${config};
const $ = (id) => document.getElementById(id);
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
const say = (value, cls) => { $("result").textContent = value; $("result").className = cls || ""; };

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

function show(r) {
  const dl = $("details"); dl.replaceChildren();
  for (const [k, v] of [["Product", r.product], ["Writes into", "Worker " + r.worker + ", secret " + r.secretName], ["Providers", r.providers.join(", ")],
      ["Valid for", r.days + " days"], ["Audience", r.audience], ["Asked by", r.requestedBy], ["Note", r.note], ["Status", r.status], ["Token", r.token], ["Error", r.error]]) {
    if (v === null || v === undefined || v === "") continue;
    const dt = document.createElement("dt"); dt.textContent = k;
    const dd = document.createElement("dd"); dd.textContent = String(v);
    dl.append(dt, dd);
  }
  $("request").hidden = false;
  $("yes").hidden = $("no").hidden = r.status !== "pending";
}

let code = "";
async function find(value) {
  say(""); $("request").hidden = true;
  try { code = value; show((await api("/approvals/find", { code })).request); } catch (err) { say(err.message, "err"); }
}
$("find").onsubmit = (event) => { event.preventDefault(); find($("code").value); };
for (const [id, action] of [["yes", "approve"], ["no", "reject"]]) {
  $(id).onclick = async () => {
    try { const r = (await withPasskey({ action, code })).request; show(r); say(r.status === "approved" ? "Approved: the token is in the Worker." : r.status, r.status === "failed" ? "err" : "ok"); }
    catch (err) { say(err.message, "err"); }
  };
}

$("load").onclick = async () => {
  try {
    const data = await withPasskey({ action: "list" });
    const table = document.createElement("table");
    table.innerHTML = "<tr><th>Product</th><th>Worker / secret</th><th>Providers</th><th>Until</th><th></th></tr>";
    for (const t of data.tokens) {
      const tr = table.insertRow();
      for (const v of [t.product + "\\n" + t.gid, t.worker + " / " + t.secretName, t.providers.join(", "), (t.revokedAt ? "revoked " + t.revokedAt.slice(0, 10) : t.expiresAt.slice(0, 10))]) {
        const td = tr.insertCell(); td.textContent = v; td.style.whiteSpace = "pre-line";
      }
      const td = tr.insertCell();
      if (!t.revokedAt) {
        const b = document.createElement("button"); b.className = "danger"; b.textContent = "Revoke";
        b.onclick = async () => { try { await withPasskey({ action: "revoke", token: t.gid }); b.replaceWith("revoked"); } catch (err) { alert(err.message); } };
        td.append(b);
      }
    }
    $("tokens").replaceChildren(table);
  } catch (err) { $("tokens").textContent = err.message; }
};

const fromHash = decodeURIComponent(location.hash.slice(1));
if (fromHash) { history.replaceState(null, "", location.pathname); $("code").value = fromHash; find(fromHash); }
</script>
</body>
</html>`;
}
