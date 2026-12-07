// GET {base}/pair: the pairing page. Opened on a phone that has the approval app, the link opens the app, which pairs
// with a passkey by itself (devices.ts). The page is what is left for the other cases:
//   - without a fragment it says what pairing is and how to start it;
//   - with "#k=<device key>&n=<device name>" (the app opens it in its in-app browser when it may not use this
//     domain's passkeys natively) it pairs that device key with a passkey here.
// The page holds no session and the fragment never reaches the server.

import { i18nScript, PAGE_FOOTER, pageHead, pageTop } from "./brand";

export const TEXT = {
  en: {
    label: "pair a device", title: "Pair the approval app", lead: "A paired phone is told when a request waits and lists what is waiting. It cannot approve by itself: every approval still needs your passkey.",
    how: "Open this page's address on the phone that has the Shipkey app, or scan a pairing code the app shows.",
    eyebrow: "device", k_name: "Name", k_key: "Key fingerprint", pair: "Pair with passkey",
    hint: "Check that the fingerprint is the one the app shows. Your passkey signs this device's key and nothing else.",
    done: "Paired. Go back to the app.", bad: "This pairing link is incomplete. Start again from the app."
  },
  zh: {
    label: "配对设备", title: "配对审批 App", lead: "配对后的手机会在有申请等待时收到通知，并能列出待批的申请。它自己批准不了任何东西：每次批准仍然需要你的 passkey。",
    how: "在装了 Shipkey App 的手机上打开本页地址，或者扫 App 里显示的配对码。",
    eyebrow: "设备", k_name: "名称", k_key: "密钥指纹", pair: "用 passkey 配对",
    hint: "确认指纹和 App 里显示的一致。passkey 只签这台设备的密钥，不签别的。",
    done: "已配对。回到 App 即可。", bad: "这个配对链接不完整，请从 App 里重新开始。"
  },
  ja: {
    label: "デバイスのペアリング", title: "承認アプリをペアリング", lead: "ペアリングしたスマートフォンには、リクエストが待機しているときに通知が届き、待機中の一覧も見られます。スマートフォンだけでは承認できません。承認には毎回 passkey が必要です。",
    how: "Shipkey アプリが入っているスマートフォンでこのページのアドレスを開くか、アプリに表示されるペアリングコードを読み取ってください。",
    eyebrow: "デバイス", k_name: "名前", k_key: "キーのフィンガープリント", pair: "passkey でペアリング",
    hint: "フィンガープリントがアプリの表示と一致することを確認してください。passkey はこのデバイスのキーだけに署名します。",
    done: "ペアリングしました。アプリに戻ってください。", bad: "このペアリングリンクは不完全です。アプリからやり直してください。"
  }
};

export function pairPage(base: string): string {
  const config = JSON.stringify({ base }).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
${pageHead("Pair a device")}
</head>
<body>
<main>
${pageTop()}

<section>
  <p class="prompt">pair --device</p>
  <h1 data-i18n="title"></h1>
  <p class="lead" data-i18n="lead"></p>
  <p class="lead" id="how" data-i18n="how" hidden></p>

  <div id="request" class="card" hidden>
    <div class="head-row"><span class="prompt" data-i18n="eyebrow"></span></div>
    <dl class="kv">
      <dt data-i18n="k_name"></dt><dd id="name"></dd>
      <dt data-i18n="k_key"></dt><dd id="finger" class="mono"></dd>
    </dl>
    <div class="actions"><button id="yes" class="go" data-i18n="pair"></button></div>
    <p class="hint" data-i18n="hint"></p>
  </div>

  <div id="result"></div>
</section>
${PAGE_FOOTER}
</main>

<script>
const CONFIG = ${config};
${i18nScript(TEXT, "pair")}
const $ = (id) => document.getElementById(id);
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
// Errors come as a note at the top of the screen.
const notice = (text, kind) => { if (kind === "bad") { toast(text, "bad"); return; } const n = document.createElement("div"); n.className = "notice " + (kind || ""); n.textContent = text; $("result").replaceChildren(n); };

async function api(path, body) {
  const res = await fetch(CONFIG.base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw apiError(res.status, data);
  return data;
}

async function sign(options) {
  const pk = options.publicKey;
  const credential = await navigator.credentials.get({ publicKey: {
    challenge: unb64(pk.challenge),
    rpId: pk.rpId, timeout: pk.timeout, userVerification: pk.userVerification,
    allowCredentials: pk.allowCredentials.map((c) => ({ type: c.type, id: unb64(c.id) }))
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

const params = new URLSearchParams(location.hash.slice(1));
const key = params.get("k") || "";
const name = (params.get("n") || "").slice(0, 60);
if (!location.hash.slice(1)) $("how").hidden = false;
else if (!/^[A-Za-z0-9_-]{100,140}$/.test(key)) notice(t("bad"), "bad");
else {
  $("name").textContent = name;
  // The same fingerprint the app shows: the first 8 bytes of the key's SHA-256, in hex pairs.
  crypto.subtle.digest("SHA-256", unb64(key)).then((hash) => {
    $("finger").textContent = [...new Uint8Array(hash).slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join(" ");
  });
  $("request").hidden = false;
  $("yes").onclick = async () => {
    $("yes").disabled = true;
    try {
      const options = await api("/devices/pair/options", { publicKey: key, name });
      await api("/devices/pair", { publicKey: key, name, credential: await sign(options) });
      $("request").hidden = true;
      notice(t("done"), "ok");
    } catch (err) {
      $("yes").disabled = false;
      notice(errMessage(err), "bad");
    }
  };
}
</script>
</body>
</html>
`;
}
