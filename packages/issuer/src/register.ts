// GET {base}/register: a page that creates a passkey for this issuer's relying party and shows its credential id and
// public key, ready to add to APPROVERS. It changes nothing on the server: the passkey counts only once the deployment's
// configuration lists it, so adding an approver is always a reviewed configuration change.
//
// A self-hosted node (packages/node) passes `setup`: where the page posts the new approver together with the one-time
// setup code in its fragment (#<code>), which only the node's owner can make (`shipkey-node invite` on the node). Without a
// code in the fragment the page behaves as above.

import { i18nScript, PAGE_FOOTER, pageHead, pageTop } from "./brand";

export const TEXT = {
  en: {
    label: "approver passkey", title: "Create an approver passkey", lead_1: "Makes a passkey for", lead_2: "on this device. It approves nothing until its public key is added to the issuer's APPROVERS configuration.",
    create: "Create passkey", result: "Add this to APPROVERS (a public key, safe to share):", no_public_key: "This browser does not expose the public key; try another one.",
    added: "Added as an approver of this node. You can close this page."
  },
  zh: {
    label: "审批 passkey", title: "创建审批用的 passkey", lead_1: "在这台设备上为", lead_2: "创建一个 passkey。把它的公钥加进 issuer 的 APPROVERS 配置之前，它什么都批不了。",
    create: "创建 passkey", result: "把下面这段加进 APPROVERS（这是公钥，可以给别人看）：", no_public_key: "这个浏览器拿不到公钥，换一个浏览器试试。",
    added: "已经加为这个节点的审批人，可以关掉这个页面了。"
  },
  ja: {
    label: "承認用 passkey", title: "承認用の passkey を作成", lead_1: "このデバイスで", lead_2: "の passkey を作成します。公開鍵を issuer の APPROVERS 設定に追加するまでは、何も承認できません。",
    create: "passkey を作成", result: "これを APPROVERS に追加してください（公開鍵なので共有しても問題ありません）：", no_public_key: "このブラウザでは公開鍵を取得できません。別のブラウザでお試しください。",
    added: "このノードの承認者として追加しました。このページは閉じて構いません。"
  }
};

export function registerPage(rpId: string, rpName: string, setup?: string): string {
  const config = JSON.stringify({ rpId, rpName, setup: setup ?? null }).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
${pageHead("Approver passkey")}
</head>
<body>
<main>
${pageTop()}
<h1 data-i18n="title"></h1>
<p class="lead"><span data-i18n="lead_1"></span> <code id="rp"></code> <span data-i18n="lead_2"></span></p>
<div class="card">
  <form id="form" class="row"><input id="name" class="plain" value="owner" maxlength="40" aria-label="Name"><button class="go" data-i18n="create"></button></form>
  <div id="out"></div>
</div>
${PAGE_FOOTER}
</main>
<script>
const CONFIG = ${config};
${i18nScript(TEXT, "register")}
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
    if (!publicKey) throw new Error(t("no_public_key"));
    const entry = { id: b64(credential.rawId), name, publicKey: b64(publicKey) };
    const code = decodeURIComponent(location.hash.slice(1));
    if (CONFIG.setup && code) {
      const res = await fetch(CONFIG.setup, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, approver: entry }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || data.error || ("HTTP " + res.status));
      const done = document.createElement("p"); done.className = "lead"; done.textContent = t("added");
      out.append(done);
      return;
    }
    const box = document.createElement("div"); box.className = "secret";
    const p = document.createElement("p"); p.textContent = t("result");
    const pre = document.createElement("pre");
    pre.textContent = JSON.stringify({ id: b64(credential.rawId), name, publicKey: b64(publicKey) }, null, 2);
    const copy = document.createElement("button"); copy.className = "small"; copy.textContent = t("copy");
    copy.onclick = () => navigator.clipboard.writeText(pre.textContent).then(() => { copy.textContent = t("copied"); });
    box.append(p, pre, copy);
    out.append(box);
  } catch (err) {
    toast(errMessage(err), "bad");
  }
};
</script>
</body>
</html>
`;
}
