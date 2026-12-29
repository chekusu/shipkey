// GET {base}/wake: sets up what wakes waiting sessions (wake.ts). An owner's passkey, then two buttons on GitHub.
// An owner sees it once, so its other languages fall back to English.

import { i18nScript, PAGE_CSP, PAGE_FOOTER, pageHead, pageTop } from "./brand";

export const TEXT = {
  en: {
    label: "wake sessions", title: "Wake the session that waits", lead: "When you approve or reject a request, Shipkey comments on one pull request, and the agent session that waits for it starts again by itself.",
    step: "Your passkey starts it. GitHub then asks twice: Create GitHub App, and Install. On the install page choose “Only select repositories” and pick only the repository above.",
    k_repo: "Repository", k_may: "The app may", may: "comment on issues and pull requests there; no code, no reviews", start: "Set up with passkey", again: "Set up again with passkey",
    done: "Ready. Waiting sessions are woken from now on.", created: "The app exists but is not installed on the repository yet.", install: "Install it", off: "This issuer names no pull request to comment on (WAKE_PR)."
  },
  zh: {
    label: "唤醒会话", title: "批完就唤醒等待的会话", lead: "你批准或拒绝一条申请后，Shipkey 会在一个固定的 PR 上留一条评论，等待它的 Agent 会话随即自己醒来继续。",
    step: "先用 passkey 确认，然后在 GitHub 上点两次：Create GitHub App（创建）和 Install（安装）。安装页请选 “Only select repositories”，只勾上面这个仓库。",
    k_repo: "仓库", k_may: "这个 App 能做", may: "在这个仓库的 issue 和 PR 上留言；不能碰代码，也不能审查", start: "用 passkey 开始设置", again: "用 passkey 重新设置",
    done: "设置好了。以后批完就会唤醒等待的会话。", created: "App 已创建，但还没装到这个仓库。", install: "去安装", off: "这个 issuer 没有指定用来留言的 PR（WAKE_PR）。"
  },
  ja: {
    label: "セッションを起こす", title: "待っているセッションを起こす", lead: "リクエストを承認または拒否すると、Shipkey が決まった PR にコメントし、待っているエージェントのセッションが自動で再開します。",
    step: "まず passkey で確認し、続けて GitHub で Create GitHub App（作成）と Install（インストール）を押します。インストール画面では「Only select repositories」を選び、上のリポジトリだけを選んでください。",
    k_repo: "リポジトリ", k_may: "このアプリができること", may: "そのリポジトリの issue と PR へのコメントだけ。コードやレビューには触れません", start: "passkey で設定を始める", again: "passkey で設定し直す",
    done: "設定できました。これからは待っているセッションが自動で再開します。", created: "アプリは作成済みですが、まだリポジトリにインストールされていません。", install: "インストールする", off: "この issuer にはコメント先の PR が設定されていません（WAKE_PR）。"
  }
};

// Like the other pages, except that its form goes to GitHub.
export const WAKE_CSP = PAGE_CSP.replace("form-action 'none'", "form-action https://github.com");

export function wakePage(base: string, repository: string | null): string {
  const config = JSON.stringify({ base, repository }).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
${pageHead("Wake sessions")}
</head>
<body>
<main>
${pageTop()}

<section>
  <h1 data-i18n="title"></h1>
  <p class="lead" data-i18n="lead"></p>
  <div id="result"></div>
  <div id="setup" class="card" hidden>
    <dl class="kv">
      <dt data-i18n="k_repo"></dt><dd id="repo" class="mono"></dd>
      <dt data-i18n="k_may"></dt><dd data-i18n="may"></dd>
    </dl>
    <p class="hint" data-i18n="step"></p>
    <div class="actions"><button id="yes" class="go" data-i18n="start"></button></div>
  </div>
  <form id="github" method="post" hidden><input type="hidden" name="manifest"></form>
</section>
${PAGE_FOOTER}
</main>

<script>
const CONFIG = ${config};
${i18nScript(TEXT)}
const $ = (id) => document.getElementById(id);
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
const notice = (text, kind, link) => {
  if (kind === "bad") { toast(text, "bad"); return; }
  const n = document.createElement("div"); n.className = "notice " + (kind || ""); n.textContent = text;
  if (link) { const a = document.createElement("a"); a.href = link; a.textContent = t("install"); n.append(" ", a); }
  $("result").replaceChildren(n);
};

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

(async () => {
  let state = { configured: Boolean(CONFIG.repository) };
  try { state = await api("/wake/status"); } catch (err) { notice(errMessage(err), "bad"); }
  if (!state.configured) { notice(t("off")); return; }
  $("repo").textContent = CONFIG.repository;
  $("setup").hidden = false;
  if (state.app) { $("yes").dataset.i18n = "again"; $("yes").textContent = t("again"); }
  if (state.installed) notice(t("done"), "ok");
  else if (state.app) notice(t("created"), "", "https://github.com/apps/" + encodeURIComponent(state.app) + "/installations/new");
})();

$("yes").onclick = async () => {
  $("yes").disabled = true;
  try {
    const start = await api("/wake/setup", { credential: await sign(await api("/wake/setup/options")) });
    const form = $("github");
    form.action = start.action;
    form.elements.manifest.value = JSON.stringify(start.manifest);
    form.submit();
  } catch (err) {
    $("yes").disabled = false;
    notice(errMessage(err), "bad");
  }
};
</script>
</body>
</html>
`;
}
