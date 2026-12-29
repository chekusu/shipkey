// GET {base}/: the approval page. Open the link a session or a notice gives (the check code is the URL fragment), see
// what the environment asks for, approve or reject with a passkey; approving shows the environment key once. "Grants"
// lists every grant (behind a passkey too) and revokes an environment. The page holds no session: every action is its
// own passkey assertion.

import { APPROVAL_CSS, APPROVAL_SCRIPT, APPROVAL_TEXT } from "./approval-ui";
import { i18nScript, PAGE_FOOTER, pageHead, pageTop, SHEET_HEAD } from "./brand";

export const TEXT = {
  en: {
    label: "grant issuer", tab_approve: "Approve", tab_grants: "Grants", approve_title: "Approve a request",
    approve_lead: "Open the link the session or the notice gives you, or type the check code the session shows.",
    req_eyebrow: "grant request", new_env: "new environment", known_env: "approved before",
    k_asked_for: "Asked for", k_note: "Note", k_from: "From", k_asked: "Asked", k_grants: "Grants", k_manifest: "Manifest",
    manifest_changed: "changed since this request: it must ask again",
    approve_hint: "Your passkey signs this request and exactly these permissions; it cannot approve anything else.",
    grants_title: "Grants", grants_lead: "Every environment and what it holds. Revoking ends its grants and its environment key at once.",
    show_grants: "Show grants with passkey", hours: "{h} h at a time, renewing without you for {d} days", g_gateway: "Model gateway",
    g_jwt: "JWT for", g_cloudflare: "Cloudflare {scope}", g_tailscale: "Tailscale", g_seal: "Encryption keys", seal_env: "per environment", g_reads: "Reads {svc}", no_manifest: "(the manifest is unavailable)",
    done: "{env}: {status}.", done_ok: "{env} can pick up its credentials now.",
    envkey_title: "Environment key \u2014 shown only now.",
    envkey_how: "Store it as this environment's network secret for {host} with header x-cloud-env-key. New containers renew with it.",
    envkey_how_var: "A platform that puts secrets in variables (Codex: Personal vault, all environments) stores it as the network secret CLOUD_KEYS_ENV_KEY allowed only for {host}, with CLOUD_KEYS_ACCOUNT (the account's email) as a variable. Without the key every new container is a new environment.",
    asked_as_taken: "Another environment already has the name {name}. If this is a new container of it, the container lacks its environment key: approving adds one more name. Rather give that environment its key.",
    th_env: "Environment", th_status: "Status", th_until: "Until", confirm_revoke: "Revoke every grant of {env} and its environment key?",
    cf_pending: "Cloudflare token pending", k_profile: "Profile", enrolled_env: "new, with your code",
    enroll_title: "A new environment", enroll_lead: "Make a one-time code for it. Its request then reaches you by mail and waits a day; it still needs your approval.",
    enroll_profile: "profile (optional)", enroll_make: "Make a code with passkey",
    enroll_done: "Enrolment code \u2014 shown only now, good for one request until {until}.",
    enroll_how: "Give it to the new environment: cloud-keys sends it with its first request as header x-cloud-enroll-code.",
    k_choices: "Also allow", choices_hint: "Tick what this environment may use. Your passkey signs exactly the ticked list; unticking takes one away. A change to one of them later stops only that one.",
    c_held: "holds it", c_changed: "changed since you allowed it", c_wanted: "the session asks for it",
    k_why: "Why", k_account: "Account", no_why: "The agent gave no reason. Ask it in the session before approving.",
    spend_upto: "Up to {usd}", spend_note: "the agent's own limit, not enforced", spend_nowhere: "Service not named",
    k_effect: "If you approve", k_id: "Request", k_worst: "Worst case", k_tier: "Risk", tech: "Technical details",
    tier_green: "read-only or easily undone", tier_yellow: "writes or spends within a limit", tier_red: "spends, publishes, cannot be undone or changes access",
    red_hint: "This one cannot be undone: open its technical details and read them before you can approve.",
    session_of: "{agent} session", hours_short: "{h} hours", k_renews: "Renews", renews: "for {d} days",
    k_asked_as: "Asked as", approve_short: "Approve", done_title_ok: "Approved", done_title_no: "Rejected", done_no: "{env} gets nothing.",
    confirm_short: "I am a member: confirm and send to an owner", confirmed_line: "{person} confirmed this. An owner approves it.", needs_owner_line: "An owner has to approve this. Its member confirms first, or an owner approves right away.", done_title_confirmed: "Confirmed", done_confirmed: "{env} now waits for an owner.", k_person: "Whose",
    choices_title: "Also allow",
    f_live: "Live", f_pending: "Waiting", f_expired: "Expired", f_ended: "Revoked or rejected", f_all: "All",
    none_here: "Nothing here.", prev: "Previous page", next: "Next page", page_of: "{n} / {total}", revoked_done: "{env} is revoked."
  },
  zh: {
    label: "授权签发", tab_approve: "批准", tab_grants: "授权列表", approve_title: "批准申请",
    approve_lead: "打开会话或通知邮件里的链接，或输入会话显示的核对码。",
    req_eyebrow: "授权申请", new_env: "新环境", known_env: "之前批准过",
    k_asked_for: "申请的名称", k_note: "备注", k_from: "来源", k_asked: "申请时间", k_grants: "授予", k_manifest: "清单",
    manifest_changed: "申请之后清单变了，需要重新申请",
    approve_hint: "passkey 只签这一个申请和上面这些权限，不能拿去批准别的。",
    grants_title: "授权列表", grants_lead: "所有环境和它们拿到的东西。吊销会立刻结束它的授权和环境密钥。",
    show_grants: "用 passkey 查看", hours: "每次 {h} 小时，{d} 天内自动续期，不用你再批", g_gateway: "模型网关",
    g_jwt: "JWT 用于", g_cloudflare: "Cloudflare {scope}", g_tailscale: "Tailscale", g_seal: "加密密钥", seal_env: "每个环境一把", g_reads: "读取 {svc}", no_manifest: "（读不到清单）",
    done: "{env}：{status}。", done_ok: "{env} 现在可以领取凭据了。",
    envkey_title: "环境密钥，只显示这一次。",
    envkey_how: "把它存成这个环境的 network secret：host 填 {host}，header 填 x-cloud-env-key。新容器靠它自动续期。",
    envkey_how_var: "密钥放在变量里的平台（Codex：Personal vault，适用于所有环境）：存成只发往 {host} 的 network secret CLOUD_KEYS_ENV_KEY，再加变量 CLOUD_KEYS_ACCOUNT（账户邮箱）。不存密钥，每个新容器都会成为一个新环境。",
    asked_as_taken: "已经有环境叫 {name}。如果这是它的新容器，说明容器没带环境密钥：批准只会多一个别名。更好的做法是给那个环境配上密钥。",
    th_env: "环境", th_status: "状态", th_until: "到期", confirm_revoke: "吊销 {env} 的所有授权和它的环境密钥？",
    cf_pending: "Cloudflare token 待删除", k_profile: "权限档", enrolled_env: "新环境，带着你的登记码",
    enroll_title: "新环境", enroll_lead: "给它生成一个一次性登记码。它的申请会发邮件通知你，并保留一天；仍然要你批准。",
    enroll_profile: "权限档（可不填）", enroll_make: "用 passkey 生成登记码",
    enroll_done: "登记码，只显示这一次，{until} 前可用一次。",
    enroll_how: "交给新环境：cloud-keys 第一次申请时用 header x-cloud-enroll-code 带上它。",
    k_choices: "另外允许", choices_hint: "勾选这个环境可以用的权限。passkey 只签勾上的这一组；取消勾选就收回。以后其中一项改了，只停那一项。",
    c_held: "已有", c_changed: "批准后改过", c_wanted: "会话申请了",
    k_why: "申请理由", k_account: "账户", no_why: "Agent 没写申请理由。批准前可以在会话里问它。",
    spend_upto: "最多 {usd}", spend_note: "Agent 自报的上限，不会自动截停", spend_nowhere: "没写用哪个服务",
    k_effect: "批了会怎样", k_id: "申请编号", k_worst: "最坏情况", k_tier: "风险", tech: "技术细节",
    tier_green: "只读或容易撤回", tier_yellow: "有上限的写入或花费", tier_red: "花钱、对外、不可撤回或改权限",
    red_hint: "这一项不可撤回：先展开技术细节看完，才能批准。",
    session_of: "{agent} 云端会话", hours_short: "{h} 小时", k_renews: "续期", renews: "{d} 天内自动续期",
    k_asked_as: "申请的名称", approve_short: "批准", done_title_ok: "已批准", done_title_no: "已拒绝", done_no: "{env} 什么也拿不到。",
    confirm_short: "我是成员：确认并交给负责人", confirmed_line: "{person} 已确认，等负责人批准。", needs_owner_line: "这一项需要负责人批准。成员先确认，负责人也可以直接批准。", done_title_confirmed: "已确认", done_confirmed: "{env} 现在等负责人批准。", k_person: "归谁",
    choices_title: "另外允许",
    f_live: "有效", f_pending: "待批准", f_expired: "已过期", f_ended: "已吊销或拒绝", f_all: "全部",
    none_here: "这里没有。", prev: "上一页", next: "下一页", page_of: "{n} / {total}", revoked_done: "已吊销 {env}。"
  },
  ja: {
    label: "グラント発行", tab_approve: "承認", tab_grants: "グラント一覧", approve_title: "リクエストを承認",
    approve_lead: "セッションや通知メールのリンクを開くか、セッションに表示された確認コードを入力してください。",
    req_eyebrow: "グラントのリクエスト", new_env: "新しい環境", known_env: "以前に承認済み",
    k_asked_for: "リクエスト名", k_note: "メモ", k_from: "送信元", k_asked: "リクエスト日時", k_grants: "付与内容", k_manifest: "マニフェスト",
    manifest_changed: "リクエスト後にマニフェストが変わりました。再度リクエストが必要です",
    approve_hint: "passkey はこのリクエストと上の権限だけに署名します。ほかの承認には使えません。",
    grants_title: "グラント一覧", grants_lead: "すべての環境と、それぞれが持っているもの。取り消すと、その環境のグラントと環境キーがすぐに無効になります。",
    show_grants: "passkey で表示", hours: "1 回 {h} 時間、{d} 日間は承認なしで自動更新", g_gateway: "モデルゲートウェイ",
    g_jwt: "JWT の宛先", g_cloudflare: "Cloudflare {scope}", g_tailscale: "Tailscale", g_seal: "暗号化キー", seal_env: "環境ごとに 1 つ", g_reads: "{svc} を読み取る", no_manifest: "（マニフェストを読めません）",
    done: "{env}：{status}。", done_ok: "{env} は認証情報を受け取れるようになりました。",
    envkey_title: "環境キー（今回だけ表示されます）",
    envkey_how: "この環境の network secret として保存してください：host は {host}、header は x-cloud-env-key。新しいコンテナはこれで自動更新します。",
    envkey_how_var: "シークレットを変数で渡すプラットフォーム（Codex：Personal vault、すべての環境）では、{host} だけに送る network secret CLOUD_KEYS_ENV_KEY として保存し、変数 CLOUD_KEYS_ACCOUNT（アカウントのメール）も設定します。キーがないと新しいコンテナはそれぞれ新しい環境になります。",
    asked_as_taken: "{name} という環境はすでにあります。その新しいコンテナなら環境キーを持っていません。承認すると別名が一つ増えるだけです。その環境にキーを設定してください。",
    th_env: "環境", th_status: "状態", th_until: "期限", confirm_revoke: "{env} のすべてのグラントと環境キーを取り消しますか？",
    cf_pending: "Cloudflare トークンの削除待ち", k_profile: "プロファイル", enrolled_env: "新規（あなたの登録コード付き）",
    enroll_title: "新しい環境", enroll_lead: "1 回だけ使える登録コードを作ります。その環境のリクエストはメールで届き、1 日待機します。承認は引き続き必要です。",
    enroll_profile: "プロファイル（任意）", enroll_make: "passkey で登録コードを作成",
    enroll_done: "登録コード（今回だけ表示されます）。{until} まで 1 回使えます。",
    enroll_how: "新しい環境に渡してください。cloud-keys が最初のリクエストで header x-cloud-enroll-code として送ります。",
    k_choices: "追加で許可", choices_hint: "この環境に使わせるものにチェックを入れてください。passkey はチェックした一覧だけに署名します。外すと取り消されます。あとでどれかが変わっても、止まるのはその項目だけです。",
    c_held: "保持中", c_changed: "許可後に変更あり", c_wanted: "セッションが要求",
    k_why: "理由", k_account: "アカウント", no_why: "エージェントは理由を書いていません。承認する前にセッションで確認してください。",
    spend_upto: "最大 {usd}", spend_note: "Agent の自己申告の上限（強制されません）", spend_nowhere: "サービスの記載なし",
    k_effect: "承認すると", k_id: "リクエスト番号", k_worst: "最悪の場合", k_tier: "リスク", tech: "技術的な詳細",
    tier_green: "読み取りのみ、または簡単に戻せる", tier_yellow: "上限付きの書き込みや支出", tier_red: "支出、公開、元に戻せない、または権限の変更",
    red_hint: "これは元に戻せません。承認する前に技術的な詳細を開いて確認してください。",
    session_of: "{agent} クラウドセッション", hours_short: "{h} 時間", k_renews: "更新", renews: "{d} 日間自動更新",
    k_asked_as: "リクエスト名", approve_short: "承認", done_title_ok: "承認しました", done_title_no: "拒否しました", done_no: "{env} には何も渡りません。",
    confirm_short: "メンバーです：確認してオーナーに送る", confirmed_line: "{person} が確認しました。オーナーの承認待ちです。", needs_owner_line: "オーナーの承認が必要です。先にメンバーが確認するか、オーナーが直接承認します。", done_title_confirmed: "確認しました", done_confirmed: "{env} はオーナーの承認待ちです。", k_person: "担当者",
    choices_title: "追加で許可",
    f_live: "有効", f_pending: "承認待ち", f_expired: "期限切れ", f_ended: "取り消し・拒否", f_all: "すべて",
    none_here: "ありません。", prev: "前のページ", next: "次のページ", page_of: "{n} / {total}", revoked_done: "{env} を取り消しました。"
  }
};

const TEXTS = {
  en: { ...APPROVAL_TEXT.en, ...TEXT.en },
  zh: { ...APPROVAL_TEXT.zh, ...TEXT.zh },
  ja: { ...APPROVAL_TEXT.ja, ...TEXT.ja }
};

export function approvalPage(base: string, title: string): string {
  const config = JSON.stringify({ base, title }).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
${pageHead("Grants")}
<style>${APPROVAL_CSS}</style>
</head>
<body>
<main>
${pageTop()}

<div class="tabs" role="tablist">
  <button id="tab-approve" role="tab" aria-selected="true" data-i18n="tab_approve"></button>
  <button id="tab-list" role="tab" aria-selected="false" data-i18n="tab_grants"></button>
</div>

<section id="approve">
  <div id="lookup">
    <h1 data-i18n="approve_title"></h1>
    <p class="lead" data-i18n="approve_lead"></p>
    <div class="card">
      <form id="find" class="row"><input id="code" autocomplete="off" spellcheck="false" placeholder="XXXX-XXXX" maxlength="12" aria-label="Check code"><button data-i18n="look_up"></button></form>
    </div>
  </div>

  <div id="request" class="sheet" hidden>
    ${SHEET_HEAD}
    <div id="body">
      <div class="who" id="who"></div>
      <div id="spend"></div>
      <div id="why"></div>
      <div class="meta" id="meta"></div>
      <div id="effect"></div>
      <div id="perms"></div>
      <div id="choices"></div>
      <details class="more" id="more"><summary><span data-i18n="more"></span><span id="more-ic"></span></summary><dl class="kv" id="details"></dl></details>
      <div class="dock">
        <div class="actions">
          <button id="no" class="danger" data-i18n="reject"></button>
          <button id="yes" class="go"><span id="yes-ic"></span><span data-i18n="approve_short"></span></button>
        </div>
        <p class="hint" id="step" hidden></p>
        <button id="confirm" class="small" data-i18n="confirm_short" hidden></button>
        <p class="hint bad" id="redhint" data-i18n="red_hint" hidden></p>
        <p class="hint" data-i18n="approve_hint"></p>
      </div>
    </div>
    <div id="done"></div>
  </div>

  <div id="result"></div>
</section>

<section id="list" hidden>
  <h1 data-i18n="grants_title"></h1>
  <p class="lead" data-i18n="grants_lead"></p>
  <div class="card">
    <button id="load" class="go" data-i18n="show_grants"></button>
    <div id="grants"></div>
  </div>
  <div class="card">
    <p class="subject" data-i18n="enroll_title"></p>
    <p class="hint" data-i18n="enroll_lead"></p>
    <form id="enroll" class="row"><input id="enroll-profile" autocomplete="off" spellcheck="false" maxlength="41" data-i18n-placeholder="enroll_profile" aria-label="Profile"><button data-i18n="enroll_make"></button></form>
    <div id="enrolled"></div>
  </div>
</section>
${PAGE_FOOTER}
</main>

<script>
const CONFIG = ${config};
${i18nScript(TEXTS, "approval", "grant")}
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
// Errors come as a note at the top of the screen; other notices stay in their place.
const notice = (box, text, kind) => { if (kind === "bad") { toast(text, "bad"); return; } box.replaceChildren(el("div", "notice " + (kind || ""), text)); };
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

function chips(items) {
  const box = el("div", "chips");
  for (const item of items) box.append(el("span", "chip", item));
  return box;
}

// What the grant gives, in words: the technical details under "More details" and a capability's fold.
function grantsOf(m, part) {
  if (!m) return el("span", "muted", t("no_manifest"));
  const box = el("div", "groups");
  const group = (label, items) => { const row = el("div"); row.append(el("div", "group-label", label), chips(items)); box.append(row); };
  // A capability folded into the grant lives as long as the grant: its own hours would only mislead.
  if (!part) box.append(el("div", "", t("hours", { h: m.tokenHours, d: m.renewDays })));
  if (m.gateway) group(t("g_gateway"), m.gateway.providers);
  if (m.jwt) group(t("g_jwt"), m.jwt.audiences);
  for (const p of m.cloudflare || []) group(t("g_cloudflare", { scope: p.scope + (p.bucket ? " " + p.bucket : "") }), p.permissions);
  if (m.tailscale) group(t("g_tailscale"), m.tailscale.tags);
  // name@version, the versions still opened next to it, and whether each environment has its own.
  if (m.seal) group(t("g_seal"), (m.seal.names || []).concat((m.seal.keys || []).map((k) =>
    k.name + "@" + k.version + (k.previous || []).map((old) => " +@" + old.version).join("") + (k.scope === "env" ? " · " + t("seal_env") : ""))));
  for (const [svc, keys] of Object.entries((m.read && m.read.keys) || {})) group(t("g_reads", { svc }), keys);
  return box;
}

// A tier badge: green, yellow or red (the manifest's word; unset is red).
const TIER_CLASS = { green: "ok", yellow: "warn", red: "bad" };
function tierBadge(tier) {
  const name = TIER_CLASS[tier] ? tier : "red";
  return el("span", "badge " + TIER_CLASS[name], t("tier_" + name));
}

// Technical details, folded: the capability's name and what it hands out. A red one must be opened before approving.
function techOf(content, red) {
  const box = document.createElement("details");
  box.className = "tech" + (red ? " must-read" : "");
  box.append(el("summary", "", t("tech")));
  for (const part of content) if (part) box.append(part);
  box.addEventListener("toggle", () => { if (box.open) box.dataset.read = "1"; gate(); });
  return box;
}

// Approve stays off while a red request's details, or a ticked red choice's, have not been opened.
function gate() {
  if (!current) return;
  const unread = [...document.querySelectorAll("details.must-read")].filter((box) => {
    if (box.dataset.read) return false;
    const tick = box.closest("label.choice")?.querySelector("input.cap");
    return !tick || tick.checked;
  });
  $("yes").disabled = !current.manifestCurrent || unread.length > 0 || busy;
  $("redhint").hidden = unread.length === 0;
  // Where the deployment has members (people.ts): a request only an owner may approve says so, and offers the member's
  // confirmation. The issuer decides; a passkey that may not do what was pressed is refused with the reason.
  const a = current.approval;
  const ownerOnly = Boolean(a) && (a.needs === "owner" || (current.choices || []).some((c) => c.tier !== "green" && c.tier !== "yellow" && (ticked() || []).includes(c.name)));
  $("step").hidden = !ownerOnly;
  if (ownerOnly) $("step").textContent = a.confirmedBy ? t("confirmed_line", { person: a.person }) : t("needs_owner_line");
  $("confirm").hidden = !ownerOnly || Boolean(a.confirmedBy);
  $("confirm").disabled = $("yes").disabled;
}

// A capability request leads with what approving does: the tier, the effect in plain words, the worst case, and its
// technical details folded (red: they must be opened). The manifest wrote these, not the agent.
function effectOf(cap, red) {
  if (!cap) return null;
  // One row each: what approving does, the worst case, the risk (its colour says it; the words say why).
  const box = el("dl", "facts");
  rows(box, [[t("k_effect"), cap.effect, "effect"], [t("k_worst"), cap.worst, "worst"], [t("k_tier"), tierBadge(cap.tier), "risk"]]);
  const wrap = el("div", "effect");
  wrap.append(box, techOf([el("div", "mono", cap.name), cap.description ? el("div", "muted", cap.description) : null, grantsOf(current.manifest)], red));
  return wrap;
}

// The standing capabilities the environment may hold: a box each, ticked as the issuer suggests.
function choicesOf(list) {
  if (!list || !list.length) return null;
  const box = el("div", "choices");
  box.append(el("div", "choices-title", t("choices_title")), el("p", "hint", t("choices_hint")));
  for (const c of list) {
    const row = el("label", "choice");
    const tick = document.createElement("input");
    tick.type = "checkbox"; tick.checked = c.checked; tick.value = c.name; tick.className = "cap";
    tick.onchange = gate;
    const text = el("div");
    // What it does leads; the tier and the marks under it; its tiles; the name and what it hands out folded.
    text.append(el("div", "what", c.effect || c.description || c.name));
    const marks = el("div", "marks");
    marks.append(tierBadge(c.tier));
    const words = [c.state === "held" ? t("c_held") : c.state === "changed" ? t("c_changed") : null, c.wanted ? t("c_wanted") : null].filter(Boolean);
    if (words.length) marks.append(el("span", "badge " + (c.state === "changed" ? "warn" : "ok"), words.join(" · ")));
    text.append(marks);
    if (c.worst) { const f = el("dl", "facts small"); rows(f, [[t("k_worst"), c.worst, "worst"]]); text.append(f); }
    const items = (c.permissions || []).flatMap((g) => g.items);
    if (items.length) text.append(tiles(items, true));
    text.append(techOf([el("div", "mono", c.name), c.effect && c.description ? el("div", "muted", c.description) : null, c.manifest ? grantsOf(c.manifest, true) : null], c.tier !== "green" && c.tier !== "yellow"));
    row.append(tick, text);
    box.append(row);
  }
  return box;
}

const ticked = () => (current && current.choices ? [...document.querySelectorAll("input.cap")].filter((b) => b.checked).map((b) => b.value) : undefined);

let current = null;
let busy = false;
$("yes-ic").append(icon("faceid"));
$("more-ic").append(icon("chevron"));

function render() {
  const c = current;
  const code = $("code").value.toUpperCase();
  // Who asks: the agent's face and the environment's name, then what kind of session and whether it is known.
  const agent = agentOf(c.env);
  const standing = t(c.enrolled ? "enrolled_env" : c.anonymous ? "new_env" : "known_env");
  const who = $("who"); who.replaceChildren();
  const text = el("div", "who-text");
  text.append(el("div", "who-name", c.env), el("div", "who-sub" + (c.anonymous && !c.enrolled ? " warn" : ""),
    (agent.title ? t("session_of", { agent: agent.title }) + " · " : "") + standing));
  who.append(avatar(agent.icon, !agent.title), text);
  // The task's name, then what it says it will spend and where, before its reason.
  const spend = c.spend;
  $("spend").replaceChildren(...[
    c.title ? el("div", "task", c.title) : null,
    spend ? el("div", "spend-amount", t("spend_upto", { usd: "$" + spend.limitUsd })) : null,
    spend ? el("div", "spend-where", (spend.services.join(", ") || t("spend_nowhere")) + " · " + t("spend_note")) : null
  ].filter(Boolean));
  // Why, in the agent's own words, in a grey bubble.
  $("why").replaceChildren(c.why ? el("div", "bubble", "“" + c.why + "”") : el("div", "bubble none", t("no_why")));
  // Where, how long, and the check code to compare with the session's.
  const meta = $("meta"); meta.replaceChildren();
  const from = (c.requestedFrom || "").split(",")[0].trim();
  if (from) meta.append(withIcon("pin", from));
  if (c.manifest && !c.capability) meta.append(withIcon("clock", t("hours_short", { h: c.manifest.tokenHours })));
  meta.append(withIcon("code", code, "code"));
  const cap = c.capability;
  const red = Boolean(cap) && cap.tier !== "green" && cap.tier !== "yellow";
  $("effect").replaceChildren(...[effectOf(cap, red)].filter(Boolean));
  $("perms").replaceChildren(c.manifest ? permissionGroups(c.permissions) : el("p", "muted", t("no_manifest")));
  $("choices").replaceChildren(...[choicesOf(c.choices)].filter(Boolean));
  rows($("details"), [
    [t("k_account"), c.account ? el("span", "mono", c.account) : null, "account"],
    [t("k_person"), c.approval && c.approval.person, "account"],
    [t("k_asked_as"), c.requestedEnv && c.requestedEnv !== c.env ? el("span", "mono", c.requestedEnv) : null, "terminal"],
    [t("k_profile"), c.profile ? el("span", "mono", c.profile) : null, "profile"],
    [t("k_note"), c.note, "note"],
    [t("k_from"), c.requestedFrom, "pin"],
    [t("k_asked"), when(c.createdAt), "calendar"],
    [t("k_renews"), c.manifest && !cap ? t("renews", { d: c.manifest.renewDays }) : null, "renew"],
    [t("k_id"), el("span", "mono", c.id), "hash"],
    [t("code_label"), el("span", "mono", code), "code"],
    [t("k_grants"), cap ? null : grantsOf(c.manifest), "file"],
    [t("k_manifest"), c.manifestCurrent ? null : t("manifest_changed"), "worst"]
  ]);
  $("result").replaceChildren();
  if (c.manifest && !c.manifestCurrent) notice($("result"), t("manifest_changed"), "warn");
  // Renamed because the name is taken: usually a new container of that environment without its key.
  if (c.manifestCurrent && c.requestedEnv && c.requestedEnv !== c.env && c.status === "pending") notice($("result"), t("asked_as_taken", { name: c.requestedEnv }), "warn");
  $("no").disabled = !c.manifestCurrent;
  gate();
}

$("find").onsubmit = async (event) => {
  event.preventDefault();
  $("request").hidden = true; $("result").replaceChildren();
  try {
    current = await api("/approvals/find", { code: $("code").value });
    $("body").hidden = false; $("done").replaceChildren();
    render();
    $("lookup").hidden = true;
    $("request").hidden = false;
  } catch (err) { notice($("result"), errMessage(err), "bad"); }
};

async function act(action) {
  const code = $("code").value;
  busy = true;
  $("yes").disabled = $("no").disabled = $("confirm").disabled = true;
  $("result").replaceChildren();
  let sheet = null;
  try {
    // The ticked list goes with both steps: the passkey signs it.
    const capabilities = action === "reject" ? undefined : ticked();
    const options = await api("/grants/" + current.id + "/" + action + "/options", { code, capabilities });
    sheet = signing($("done"), $("body"));
    const done = await api("/grants/" + current.id + "/" + action, { code, capabilities, credential: await sign(options) });
    const ok = done.status === "approved" || done.status === "issued";
    const said = action === "confirm" ? ["done_title_confirmed", "done_confirmed"] : ok ? ["done_title_ok", "done_ok"] : ["done_title_no", "done_no"];
    const box = sheet.done(ok || action === "confirm", t(said[0]), t(said[1], { env: current.env }));
    if (done.envKeyValue) {
      const secret = el("div", "secret");
      secret.style.textAlign = "left";
      secret.append(el("p", "", t("envkey_title")));
      secret.append(el("pre", "", done.envKeyValue));
      const copy = el("button", "small", t("copy"));
      copy.onclick = () => navigator.clipboard.writeText(done.envKeyValue).then(() => { copy.textContent = t("copied"); });
      secret.append(copy);
      const how = el("p", "hint");
      how.textContent = t("envkey_how", { host: location.host });
      secret.append(how);
      const how2 = el("p", "hint");
      how2.textContent = t("envkey_how_var", { host: location.host });
      secret.append(how2);
      box.append(secret);
    }
  } catch (err) {
    if (sheet) sheet.failed();
    busy = false;
    $("no").disabled = false; gate();
    notice($("result"), errMessage(err), "bad");
  }
}
langListeners.push(() => { if (current && !$("request").hidden && !$("body").hidden) render(); });
$("yes").onclick = () => act("approve");
$("no").onclick = () => act("reject");
$("confirm").onclick = () => act("confirm");

const statusBadge = (s) => el("span", "badge " + ({ issued: "ok", approved: "ok", pending: "warn", revoked: "bad", rejected: "bad" }[s] || ""), status(s));

// The grants, filtered and a page at a time, all in this browser: the list was signed for once.
const PAGE_SIZE = 20;
const FILTERS = ["live", "pending", "expired", "ended", "all"];
const list = { grants: [], filter: "live", page: 0, info: null };
// Live: may still be used or renewed. Expired: its time ran out. Ended: revoked or rejected.
function kindOf(g) {
  const until = Date.parse(g.renewUntil || g.expiresAt || "") || 0;
  if (g.status === "pending") return "pending";
  if (g.status === "revoked" || g.status === "rejected") return "ended";
  if ((g.status === "issued" || g.status === "approved") && (!until || until > Date.now())) return "live";
  return "expired";
}
function revokeButton(g, cell) {
  const b = el("button", "icon-btn danger");
  b.type = "button"; b.title = t("revoke"); b.setAttribute("aria-label", t("revoke") + " " + g.env);
  b.append(icon("ban"));
  b.onclick = async () => {
    if (!confirm(t("confirm_revoke", { env: g.env }))) return;
    b.disabled = true;
    try {
      const options = await api("/grants/" + g.id + "/revoke/options");
      const done = await api("/grants/" + g.id + "/revoke", { credential: await sign(options) });
      g.status = "revoked";
      toast(t("revoked_done", { env: g.env }), "ok");
      if (done.cloudflarePending && done.cloudflarePending.length) toast(t("cf_pending"), "warn");
      renderList();
    } catch (err) { b.disabled = false; toast(errMessage(err), "bad"); }
  };
  cell.append(b);
}
function renderList() {
  const box = $("grants");
  const counts = Object.fromEntries(FILTERS.map((f) => [f, f === "all" ? list.grants.length : list.grants.filter((g) => kindOf(g) === f).length]));
  const bar = el("div", "filters");
  for (const f of FILTERS) {
    const b = el("button", "chip-btn", t("f_" + f) + " " + counts[f]);
    b.type = "button"; b.setAttribute("aria-pressed", String(list.filter === f));
    b.onclick = () => { list.filter = f; list.page = 0; renderList(); };
    bar.append(b);
  }
  const shown = list.grants.filter((g) => list.filter === "all" || kindOf(g) === list.filter);
  const pages = Math.max(1, Math.ceil(shown.length / PAGE_SIZE));
  list.page = Math.min(list.page, pages - 1);
  const slice = shown.slice(list.page * PAGE_SIZE, (list.page + 1) * PAGE_SIZE);
  const rowsBox = el("div", "grant-rows");
  if (!slice.length) rowsBox.append(el("p", "muted", t("none_here")));
  for (const g of slice) {
    const row = el("div", "grant-row");
    const agent = agentOf(g.env);
    const who = el("div", "grant-who");
    who.append(el("div", "mono", g.env + (g.profile ? " · " + g.profile : "")), el("div", "muted mono tiny", g.id));
    const right = el("div", "grant-side");
    const until = g.renewUntil || g.expiresAt;
    right.append(statusBadge(g.status));
    if (until) right.append(el("span", "muted tiny", when(until)));
    const act = el("div", "grant-act");
    if (g.status === "issued" || g.status === "approved") revokeButton(g, act);
    const face = avatar(agent.icon, !agent.title); face.classList.add("small");
    row.append(face, who, right, act);
    rowsBox.append(row);
  }
  const pager = el("div", "pager");
  if (pages > 1) {
    const prev = el("button", "icon-btn"); prev.type = "button"; prev.setAttribute("aria-label", t("prev")); prev.append(icon("left"));
    const next = el("button", "icon-btn"); next.type = "button"; next.setAttribute("aria-label", t("next")); next.append(icon("chevron"));
    prev.disabled = list.page === 0; next.disabled = list.page >= pages - 1;
    prev.onclick = () => { list.page--; renderList(); };
    next.onclick = () => { list.page++; renderList(); };
    pager.append(prev, el("span", "muted", t("page_of", { n: list.page + 1, total: pages })), next);
  }
  box.replaceChildren(bar, rowsBox, pager, list.info);
}

$("load").onclick = async () => {
  try {
    const options = await api("/admin/list/options");
    const data = await api("/admin/list", { credential: await sign(options) });
    $("load").hidden = true;
    list.grants = data.grants;
    const info = el("p", "hint mono");
    info.textContent = "manifest " + (data.manifestHash || "missing").slice(0, 12) + " · key " + (data.signingPublicKey ? data.signingPublicKey.slice(0, 12) + "…" : "missing")
      + " · cloudflare " + (data.cloudflare ? "on" : "off") + " · tailscale " + (data.tailscale ? "on" : "off") + " · seal " + (data.seal ? "on" : "off") + " · mail " + (data.mail ? "on" : "off");
    list.info = info;
    renderList();
  } catch (err) { toast(errMessage(err), "bad"); }
};
langListeners.push(() => { if (list.info) renderList(); });

$("enroll").onsubmit = async (event) => {
  event.preventDefault();
  const box = $("enrolled");
  const profile = $("enroll-profile").value.trim() || undefined;
  try {
    const options = await api("/admin/enroll/options", { profile });
    const done = await api("/admin/enroll", { profile, credential: await sign(options) });
    const secret = el("div", "secret");
    secret.append(el("p", "", t("enroll_done", { until: when(done.expiresAt) })));
    secret.append(el("pre", "", done.code));
    const copy = el("button", "small", t("copy"));
    copy.onclick = () => navigator.clipboard.writeText(done.code).then(() => { copy.textContent = t("copied"); });
    secret.append(copy, el("p", "hint", t("enroll_how")));
    box.replaceChildren(secret);
  } catch (err) { notice(box, errMessage(err), "bad"); }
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
