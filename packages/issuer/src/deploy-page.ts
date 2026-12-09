// GET {base}/deploy#<approval id>: the deploy approval page. The link is mailed when a CI run asks for the token of a
// rule with "approval": "passkey" (deploys.ts), and the waiting run prints it. It shows what is asked (the rule, the
// repository, the commit, what the token may do) with links to the commit and to what changed since the last commit a
// token was handed out for; approve or reject with a passkey. The page holds no session.

import { APPROVAL_CSS, APPROVAL_SCRIPT, APPROVAL_TEXT } from "./approval-ui";
import { i18nScript, PAGE_FOOTER, pageHead, pageTop, SHEET_HEAD } from "./brand";

export const TEXT = {
  en: {
    label: "deploy approval", title: "Approve a deploy", lead: "Open the link from the notice, or from the waiting run's log.",
    eyebrow: "deploy token", k_repo: "Repository", k_ref: "Ref", k_commit: "Commit", k_changes: "Changes", k_workflow: "Workflow",
    k_run: "Run", k_actor: "Started by", k_asked: "Asked", k_token: "The token may", k_rule: "Rule", k_id: "Approval",
    see_commit: "this commit on GitHub", see_compare: "everything since the last approved deploy ({sha})", first_deploy: "no earlier approved deploy: read the commit and the files it deploys",
    see_run: "the run on GitHub", minutes: "for {m} minutes", scope_worker: "change {n} Worker(s): {ids}", scope_other: "{scope}",
    rule_changed: "The rule changed after this ask. The run must ask again.",
    hint: "Your passkey signs this rule and this commit only. The token is handed to the waiting run once, and a later deploy asks again.",
    reject_hint: "Rejecting is final for this commit: it never gets a token.",
    done_approved: "Approved. The waiting run collects its token within seconds; if the run has given up, run it again within the hour.",
    done_rejected: "Rejected. This commit will not get a deploy token.",
    state: "This deploy approval is {status}.", s_used: "used", missing: "No deploy approval in this link.",
    deploy_of: "Deploy {ref} at {sha}", by: "{actor}", approve_short: "Approve", k_workers: "Workers",
    see_changes: "Changes since {sha}", done_title_ok: "Approved", done_title_no: "Rejected", k_scope: "Cloudflare"
  },
  zh: {
    label: "部署审批", title: "批准一次部署", lead: "打开通知邮件里的链接，或者等待中的运行日志里打印的链接。",
    eyebrow: "部署 token", k_repo: "仓库", k_ref: "分支", k_commit: "提交", k_changes: "改动", k_workflow: "workflow",
    k_run: "运行", k_actor: "触发人", k_asked: "申请时间", k_token: "token 能做什么", k_rule: "规则", k_id: "审批编号",
    see_commit: "在 GitHub 上看这次提交", see_compare: "上次批准的部署（{sha}）以来的全部改动", first_deploy: "之前没有批准过的部署：请看这次提交和它部署的文件",
    see_run: "在 GitHub 上看这次运行", minutes: "有效 {m} 分钟", scope_worker: "修改 {n} 个 Worker：{ids}", scope_other: "{scope}",
    rule_changed: "申请之后规则变了，这次运行需要重新申请。",
    hint: "passkey 只签这条规则和这一次提交。token 只发给等待中的运行一次，下次部署要重新批准。",
    reject_hint: "拒绝对这次提交是最终的：它再也拿不到 token。",
    done_approved: "已批准。等待中的运行几秒内会领到 token；如果它已经放弃了，一小时内重新运行一次即可。",
    done_rejected: "已拒绝。这次提交不会拿到部署 token。",
    state: "这个部署审批的状态是：{status}。", s_used: "已使用", missing: "链接里没有部署审批编号。",
    deploy_of: "部署 {ref} 的 {sha}", by: "{actor}", approve_short: "批准", k_workers: "Worker",
    see_changes: "{sha} 以来的改动", done_title_ok: "已批准", done_title_no: "已拒绝", k_scope: "Cloudflare"
  },
  ja: {
    label: "デプロイ承認", title: "デプロイを承認", lead: "通知メールのリンク、または待機中の実行ログに表示されたリンクを開いてください。",
    eyebrow: "デプロイトークン", k_repo: "リポジトリ", k_ref: "ブランチ", k_commit: "コミット", k_changes: "変更", k_workflow: "workflow",
    k_run: "実行", k_actor: "実行者", k_asked: "リクエスト日時", k_token: "トークンでできること", k_rule: "ルール", k_id: "承認番号",
    see_commit: "GitHub でこのコミットを見る", see_compare: "前回承認したデプロイ（{sha}）以降のすべての変更", first_deploy: "承認済みのデプロイはまだありません。このコミットとデプロイされるファイルを確認してください",
    see_run: "GitHub でこの実行を見る", minutes: "{m} 分間有効", scope_worker: "Worker {n} 個を変更：{ids}", scope_other: "{scope}",
    rule_changed: "リクエスト後にルールが変わりました。実行し直す必要があります。",
    hint: "passkey はこのルールとこのコミットだけに署名します。トークンは待機中の実行に 1 回だけ渡され、次のデプロイでは再度承認が必要です。",
    reject_hint: "拒否はこのコミットに対して最終的です。このコミットはトークンを受け取れません。",
    done_approved: "承認しました。待機中の実行が数秒以内にトークンを受け取ります。実行が終了していた場合は、1 時間以内にもう一度実行してください。",
    done_rejected: "拒否しました。このコミットにはデプロイトークンが渡りません。",
    state: "このデプロイ承認の状態：{status}。", s_used: "使用済み", missing: "このリンクにはデプロイ承認が含まれていません。",
    deploy_of: "{ref} の {sha} をデプロイ", by: "{actor}", approve_short: "承認", k_workers: "Worker",
    see_changes: "{sha} 以降の変更", done_title_ok: "承認しました", done_title_no: "拒否しました", k_scope: "Cloudflare"
  }
};

const TEXTS = {
  en: { ...APPROVAL_TEXT.en, ...TEXT.en },
  zh: { ...APPROVAL_TEXT.zh, ...TEXT.zh },
  ja: { ...APPROVAL_TEXT.ja, ...TEXT.ja }
};

export function deployPage(base: string): string {
  const config = JSON.stringify({ base }).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
${pageHead("Deploy approval")}
<style>${APPROVAL_CSS}</style>
</head>
<body>
<main>
${pageTop()}

<section>
  <div id="request" class="sheet" hidden>
    ${SHEET_HEAD}
    <div id="body">
      <div class="who" id="who"></div>
      <div id="what"></div>
      <div class="meta" id="meta"></div>
      <div id="perms"></div>
      <details class="more" id="more"><summary><span data-i18n="more"></span><span id="more-ic"></span></summary><dl class="kv" id="details"></dl></details>
      <div class="dock" id="actions">
        <div class="actions">
          <button id="no" class="danger" data-i18n="reject"></button>
          <button id="yes" class="go"><span id="yes-ic"></span><span data-i18n="approve_short"></span></button>
        </div>
        <p class="hint" data-i18n="hint"></p>
        <p class="hint" data-i18n="reject_hint"></p>
      </div>
    </div>
    <div id="done"></div>
  </div>

  <div id="result"></div>
</section>
${PAGE_FOOTER}
</main>

<script>
const CONFIG = ${config};
${i18nScript(TEXTS, "approval", "deploy")}
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
// Errors come as a note at the top of the screen; other notices stay in their place.
const notice = (text, kind) => { if (kind === "bad") { toast(text, "bad"); return; } $("result").replaceChildren(el("div", "notice " + (kind || ""), text)); };
const when = (iso) => iso ? new Date(iso).toLocaleString(LANG === "zh" ? "zh-CN" : LANG, { dateStyle: "medium", timeStyle: "short" }) : "";
${APPROVAL_SCRIPT}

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

// The "changes" link is a two-dot comparison: the deployed tree against the asked one, so a rollback or a rewritten
// branch shows what it removes (three dots would compare from the merge base and could show nothing).
// Links go to github.com only, built from the repository and commit GitHub's OIDC token named (never from text a
// requester chose), and open in a new tab without a referrer.
const GH = /^[A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+$/;
function link(href, text) {
  const a = el("a", "", text); a.href = href; a.target = "_blank"; a.rel = "noopener noreferrer"; return a;
}
function lines(...nodes) {
  const box = el("div", "groups");
  for (const n of nodes) if (n) { const row = el("div"); row.append(n); box.append(row); }
  return box;
}
function tokenMay(d) {
  if (!d.cloudflare) return el("span", "muted", t("rule_changed"));
  const box = el("div", "groups");
  for (const p of d.cloudflare) {
    const row = el("div");
    const scope = p.scope === "worker" ? t("scope_worker", { n: p.workers.length, ids: p.workers.map((w) => w.slice(0, 8)).join(", ") })
      : t("scope_other", { scope: p.scope + (p.bucket ? " " + p.bucket : "") + (p.resources ? " " + Object.keys(p.resources).join(", ") : "") });
    row.append(el("div", "group-label", scope));
    const chips = el("div", "chips"); for (const name of p.permissions) chips.append(el("span", "chip", name));
    row.append(chips); box.append(row);
  }
  box.append(el("div", "muted", t("minutes", { m: d.minutes })));
  return box;
}

let current = null;
let permissions = null;   // what the token may do, as tiles; kept from the first answer
$("yes-ic").append(icon("faceid"));
$("more-ic").append(icon("chevron"));

function render() {
  const d = current;
  if (d.permissions && d.permissions.length) permissions = d.permissions;
  const repo = typeof d.repoUrl === "string" && /^https:\\/\\//.test(d.repoUrl) ? d.repoUrl : GH.test(d.repository) ? "https://github.com/" + d.repository : null;
  // Who asks: a deploy rule, not an agent. Its name, and the repository it deploys.
  const who = $("who"); who.replaceChildren();
  const text = el("div", "who-text");
  text.append(el("div", "who-name", d.rule), el("div", "who-sub mono", d.repository));
  $("head-state").replaceChildren(el("span", "badge " + ({ pending: "warn", approved: "ok", used: "ok", rejected: "bad" }[d.status] || ""), status(d.status)));
  who.append(avatar("package", true), text);
  // What: this commit of this branch, with the commit and what changed since the last approved deploy.
  const what = el("div", "bubble");
  what.append(el("span", "mono", t("deploy_of", { ref: String(d.ref || "").replace("refs/heads/", ""), sha: String(d.sha).slice(0, 7) })));
  const links = el("div", "links");
  if (repo) links.append(link(repo + "/commit/" + d.sha, t("see_commit")));
  if (repo && d.previousSha) links.append(link(repo + "/compare/" + d.previousSha + ".." + d.sha, t("see_changes", { sha: d.previousSha.slice(0, 7) })));
  else links.append(el("span", "muted", t("first_deploy")));
  what.append(links);
  $("what").replaceChildren(what);
  // Who started it, for how long the token lasts, the run.
  const meta = $("meta"); meta.replaceChildren();
  if (d.actor) meta.append(withIcon("user", d.actor));
  if (d.minutes) meta.append(withIcon("clock", t("minutes", { m: d.minutes })));
  if (repo && /^[0-9]+$/.test(d.runId)) { const run = link(repo + "/actions/runs/" + d.runId, ""); run.append(icon("play"), document.createTextNode(" " + t("see_run"))); run.style.display = "inline-flex"; run.style.alignItems = "center"; run.style.gap = ".35rem"; meta.append(run); }
  $("perms").replaceChildren(d.cloudflare && permissions ? permissionGroups(permissions) : el("p", "muted", t("rule_changed")));
  rows($("details"), [
    [t("k_rule"), el("span", "mono", d.rule), "package"],
    [t("k_repo"), el("span", "mono", d.repository), "github"],
    [t("k_ref"), el("span", "mono", d.ref), "branch"],
    [t("k_commit"), lines(el("span", "mono", d.sha), repo ? link(repo + "/commit/" + d.sha, t("see_commit")) : null), "commit"],
    [t("k_changes"), repo && d.previousSha ? link(repo + "/compare/" + d.previousSha + ".." + d.sha, t("see_compare", { sha: d.previousSha.slice(0, 7) })) : el("span", "muted", t("first_deploy")), "compare"],
    [t("k_workflow"), el("span", "mono", d.workflow), "workflow"],
    [t("k_run"), repo && /^[0-9]+$/.test(d.runId) ? link(repo + "/actions/runs/" + d.runId, t("see_run")) : d.runId, "play"],
    [t("k_actor"), d.actor, "user"],
    [t("k_asked"), when(d.createdAt), "calendar"],
    [t("k_id"), el("span", "mono", d.id), "hash"],
    [t("k_token"), tokenMay(d), "key"]
  ]);
  const open = d.status === "pending";
  $("actions").hidden = !open;
  $("yes").disabled = !open || !d.ruleCurrent;
  $("no").disabled = !open;
  $("result").replaceChildren();
  if (!open) notice(t("state", { status: status(d.status) }), d.status === "rejected" ? "bad" : "");
  else if (!d.ruleCurrent) notice(t("rule_changed"), "warn");
  $("request").hidden = false;
}

async function act(action) {
  $("yes").disabled = $("no").disabled = true;
  $("result").replaceChildren();
  let sheet = null;
  try {
    const options = await api("/ci/approvals/" + current.id + "/" + action + "/options");
    sheet = signing($("done"), $("body"));
    current = await api("/ci/approvals/" + current.id + "/" + action, { credential: await sign(options) });
    const ok = action === "approve";
    render();
    $("body").hidden = true;
    $("result").replaceChildren();
    sheet.done(ok, t(ok ? "done_title_ok" : "done_title_no"), t(ok ? "done_approved" : "done_rejected"));
  } catch (err) {
    if (sheet) sheet.failed();
    $("yes").disabled = !current.ruleCurrent; $("no").disabled = false;
    notice(errMessage(err), "bad");
  }
}
$("yes").onclick = () => act("approve");
$("no").onclick = () => act("reject");
langListeners.push(() => { if (current && !$("body").hidden) render(); });

const id = decodeURIComponent(location.hash.slice(1));
if (/^ca-[0-9a-f]{24}$/.test(id)) {
  api("/ci/approvals/" + id).then((d) => { current = d; render(); }).catch((err) => { notice(errMessage(err), "bad"); $("result").replaceChildren(el("p", "muted", errMessage(err))); });
} else { notice(t("missing"), "bad"); $("result").replaceChildren(el("p", "muted", t("missing"))); }
</script>
</body>
</html>
`;
}
