// GET {base}/register: a page that creates a passkey for this issuer's relying party and shows its credential id and
// public key, ready to add to APPROVERS. It changes nothing on the server: the passkey counts only once the deployment's
// configuration lists it, so adding an approver is always a reviewed configuration change.

export function registerPage(rpId: string, rpName: string): string {
  const config = JSON.stringify({ rpId, rpName }).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Approver passkey</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { max-width: 40rem; margin: 3rem auto; padding: 0 1rem; line-height: 1.5; }
  input, button { font: inherit; padding: .5rem .75rem; }
  pre { white-space: pre-wrap; word-break: break-all; padding: 1rem; border: 1px solid #8884; border-radius: .5rem; }
</style>
</head>
<body>
<h1>Approver passkey</h1>
<p>Creates a passkey for <code id="rp"></code> on this device. Add the result to the issuer's <code>APPROVERS</code>
configuration; until then it approves nothing.</p>
<p><label>Name <input id="name" value="owner" maxlength="40"></label> <button id="go">Create passkey</button></p>
<pre id="out" hidden></pre>
<script>
const CONFIG = ${config};
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
document.getElementById("rp").textContent = CONFIG.rpId;
document.getElementById("go").onclick = async () => {
  const out = document.getElementById("out");
  out.hidden = false;
  try {
    const name = document.getElementById("name").value.trim() || "owner";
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
    out.textContent = JSON.stringify({ id: b64(credential.rawId), name, publicKey: b64(publicKey) }, null, 2);
  } catch (err) {
    out.textContent = "Failed: " + (err && err.message || err);
  }
};
</script>
</body>
</html>
`;
}
