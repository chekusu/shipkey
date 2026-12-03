// GET {base}/register: a page that creates a passkey for this issuer's relying party and shows its credential id and
// public key, ready to add to APPROVERS. It changes nothing on the server: the passkey counts only once the deployment's
// configuration lists it, so adding an approver is always a reviewed configuration change.

import { PAGE_FOOTER, pageHead, topBar } from "./brand";

export function registerPage(rpId: string, rpName: string): string {
  const config = JSON.stringify({ rpId, rpName }).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
${pageHead("Approver passkey")}
</head>
<body>
<main>
${topBar("approver passkey")}
<p class="prompt">passkey create</p>
<h1>Create an approver passkey</h1>
<p class="lead">Makes a passkey for <code id="rp"></code> on this device. It approves nothing until its public key is added to the
issuer's <code>APPROVERS</code> configuration.</p>
<div class="card">
  <form id="form" class="row"><input id="name" class="plain" value="owner" maxlength="40" aria-label="Name"><button class="go">Create passkey</button></form>
  <div id="out"></div>
</div>
${PAGE_FOOTER}
</main>
<script>
const CONFIG = ${config};
const $ = (id) => document.getElementById(id);
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
$("rp").textContent = CONFIG.rpId;
$("form").onsubmit = async (event) => {
  event.preventDefault();
  const out = $("out");
  out.replaceChildren();
  try {
    const name = $("name").value.trim() || "owner";
    const credential = await navigator.credentials.create({ publicKey: {
      rp: { id: CONFIG.rpId, name: CONFIG.rpName },
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name, displayName: name },
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -8 }],
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
      timeout: 120000
    } });
    const publicKey = credential.response.getPublicKey && credential.response.getPublicKey();
    if (!publicKey) throw new Error("This browser does not expose the public key; try another one.");
    const box = document.createElement("div"); box.className = "secret";
    const p = document.createElement("p"); p.textContent = "Add this to APPROVERS (a public key, safe to share):";
    const pre = document.createElement("pre");
    pre.textContent = JSON.stringify({ id: b64(credential.rawId), name, publicKey: b64(publicKey) }, null, 2);
    const copy = document.createElement("button"); copy.className = "small"; copy.textContent = "Copy";
    copy.onclick = () => navigator.clipboard.writeText(pre.textContent).then(() => { copy.textContent = "Copied"; });
    box.append(p, pre, copy);
    out.append(box);
  } catch (err) {
    const n = document.createElement("div"); n.className = "notice bad"; n.textContent = (err && err.message) || String(err);
    out.append(n);
  }
};
</script>
</body>
</html>
`;
}
