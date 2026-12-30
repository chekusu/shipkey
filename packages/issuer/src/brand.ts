// The shipkey look (shipkey.dev) for the issuer's and the provisioner's pages and mails: near-black surfaces, terminal
// green for the one thing to do, JetBrains Mono for anything you might compare or copy (codes, ids, keys).
// Pages load nothing from elsewhere (their CSP allows no third-party origin): the fonts are used when installed and fall
// back to the system's.

import { LINE_ICONS, LOCKUP_SVG, MARK_CIRCLE, MARK_KEY, MARK_LOOP } from "./icons";
import { LOCALES, type Namespace } from "./locales";

export const COLORS = {
  bg: "#0a0a0a",
  surface: "#141414",
  raised: "#1c1c1c",
  border: "#262626",
  text: "#f1f5f9",
  muted: "#8b93a1",
  green: "#00ff41",
  cyan: "#00ffff",
  danger: "#ff6b6b",
  warning: "#fbbf24"
} as const;

const SANS = `"IBM Plex Sans", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif`;
const MONO = `"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;

// The tab icon: the open mark (shipkey.dev's favicon), ink on light tabs and white on dark ones.
export const FAVICON = `<link rel="icon" href="data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024"><style>path{fill:#0D0D0D}@media (prefers-color-scheme:dark){path{fill:#FFFFFF}}</style><path fill-rule="evenodd" d="${MARK_CIRCLE} ${MARK_LOOP}"/><path d="${MARK_KEY}"/></svg>`
)}">`;

// Content-Security-Policy for these pages: inline script and style only, same-origin fetches, the data: favicon.
export const PAGE_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

// The pages look like shipkey.dev and the iOS app (shipkey-ios App/Theme.swift): near-black, cards with 20 px corners,
// controls with 14, the system face, one green for the thing to do and monospace for what you might compare or copy.
const UI_SANS = `-apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", "Noto Sans CJK SC", sans-serif`;
const UI_MONO = `"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, "PingFang SC", monospace`;

export const PAGE_CSS = `
:root { color-scheme: dark; --bg: #0a0a0a; --surface: #151516; --raised: rgba(255,255,255,.07); --border: rgba(255,255,255,.09);
  --line: rgba(255,255,255,.08); --text: rgba(255,255,255,.92); --muted: rgba(255,255,255,.55); --green: ${COLORS.green};
  --cyan: #00d4ff; --danger: ${COLORS.danger}; --warning: #ffc74d; --sans: ${UI_SANS}; --mono: ${UI_MONO};
  --card: 20px; --control: 14px; }
* { box-sizing: border-box; }
html { background: var(--bg); }
body { margin: 0; min-height: 100vh; background: var(--bg); color: var(--text); font: 15px/1.55 var(--sans);
  -webkit-font-smoothing: antialiased; background-image: radial-gradient(ellipse 70% 45% at 50% -8%, rgba(0,255,65,.08), transparent); }
main { max-width: 36rem; margin: 0 auto; padding: 1rem 1rem 4rem; }
.brand { display: flex; align-items: center; color: #fff; }
.brand .lockup { height: 36px; width: auto; display: block; }
.brand-line { margin: .5rem 0 1.5rem; }
.open-app { display: flex; align-items: center; justify-content: center; gap: .5rem; margin: 0 0 1rem; padding: .7rem 1rem; border-radius: var(--control);
  background: rgba(0,255,65,.1); border: 1px solid rgba(0,255,65,.35); color: var(--green); font-weight: 600; text-decoration: none; }
.open-app[hidden] { display: none; }
.open-app-ic { display: inline-flex; width: 18px; height: 18px; } .open-app-ic svg { width: 18px; height: 18px; }
body:has(.sheet:not([hidden])) .brand-line { display: none; }
.sheet-head { display: flex; align-items: center; justify-content: space-between; gap: .75rem; min-height: 36px; margin: 0 0 1.25rem; }
.sheet-head .badge { margin: 0; }
.lang-pick { position: relative; display: inline-flex; align-items: center; gap: .35rem; color: var(--muted); }
.lang-globe { display: inline-flex; width: 15px; height: 15px; pointer-events: none; }
.lang-globe svg { width: 15px; height: 15px; }
.lang-pick select { appearance: none; -webkit-appearance: none; font: 500 13px var(--sans); color: var(--text); background: var(--surface);
  border: 1px solid var(--line); border-radius: 10px; padding: .35rem .75rem; cursor: pointer; }
.lang-pick select:hover { border-color: var(--border); }
.toasts { position: fixed; top: calc(12px + env(safe-area-inset-top)); left: 50%; transform: translateX(-50%); z-index: 50; width: min(32rem, calc(100% - 24px));
  display: grid; gap: 8px; pointer-events: none; }
.toast { pointer-events: auto; display: flex; align-items: flex-start; gap: .75rem; padding: .8rem .6rem .8rem 1rem; border-radius: var(--control);
  background: rgba(28,28,30,.96); border: 1px solid var(--border); box-shadow: 0 12px 32px rgba(0,0,0,.5); font-size: 14px; line-height: 1.45;
  -webkit-backdrop-filter: blur(16px); backdrop-filter: blur(16px); animation: toast-in .25s cubic-bezier(.16,1,.3,1); transition: opacity .25s, transform .25s; }
.toast span { flex: 1; }
.toast.bad { border-color: rgba(255,107,107,.45); }
.toast.bad span::before { content: "✕  "; color: var(--danger); font-weight: 700; }
.toast.ok span::before { content: "✓  "; color: var(--green); font-weight: 700; }
.toast.warn { border-color: rgba(255,199,77,.45); }
.toast.out { opacity: 0; transform: translateY(-8px); }
.toast-x { background: transparent; border: 0; color: var(--muted); padding: 0 .4rem; font-size: 18px; line-height: 1.2; }
@keyframes toast-in { from { opacity: 0; transform: translateY(-12px); } }
.pill { font: 500 12px var(--mono); color: var(--muted); border: 1px solid var(--border); border-radius: 999px; padding: .2rem .65rem; white-space: nowrap; }
h1 { font-size: 1.75rem; line-height: 1.2; font-weight: 700; letter-spacing: -.02em; margin: 0 0 .4rem; }
.lead { color: var(--muted); margin: 0 0 1.5rem; }
.prompt { font: 600 12px var(--sans); color: var(--muted); letter-spacing: .08em; text-transform: uppercase; margin: 0 0 .5rem; }
.card { background: var(--surface); border: 1px solid var(--line); border-radius: var(--card); padding: 1.25rem; margin: 0 0 1rem; }
.card h2 { font-size: 1rem; font-weight: 600; margin: 0 0 .75rem; }
.tabs { display: flex; gap: .25rem; padding: .25rem; border: 1px solid var(--line); border-radius: var(--control); background: var(--surface); margin: 0 0 1.25rem; width: fit-content; }
.tabs button { border: 0; background: transparent; color: var(--muted); padding: .4rem .9rem; border-radius: 10px; }
.tabs button[aria-selected="true"] { background: var(--raised); color: var(--text); }
form.row { display: flex; gap: .5rem; flex-wrap: wrap; }
input { font: 500 16px var(--mono); letter-spacing: .12em; text-transform: uppercase; color: var(--text); background: var(--raised);
  border: 1px solid var(--border); border-radius: var(--control); padding: .7rem .9rem; width: 12rem; outline: none; }
input.plain { text-transform: none; letter-spacing: 0; font: 15px var(--sans); }
input:focus { border-color: var(--green); box-shadow: 0 0 0 3px rgba(0,255,65,.15); }
button { font: 600 15px var(--sans); color: var(--text); background: var(--surface); border: 1px solid var(--line);
  border-radius: var(--control); padding: .7rem 1.1rem; cursor: pointer; transition: border-color .15s, background .15s, opacity .15s, transform .12s; }
button:hover { border-color: rgba(255,255,255,.2); }
button:active { transform: scale(.985); }
button:disabled { opacity: .45; cursor: default; transform: none; }
button.go { background: var(--green); border-color: var(--green); color: #000; }
button.go:hover { background: #33ff67; }
button.go:disabled { background: rgba(0,255,65,.3); border-color: transparent; }
button.danger { color: var(--danger); }
button.danger:hover { border-color: rgba(255,107,107,.45); }
button.small { padding: .35rem .75rem; font-size: 13px; border-radius: 999px; }
.actions { display: flex; gap: .6rem; margin-top: 1.25rem; }
.actions button { min-height: 52px; display: inline-flex; align-items: center; justify-content: center; gap: .5rem; }
.actions .go { flex: 1 1 auto; font-size: 17px; }
.actions .danger { flex: 0 0 34%; font-size: 17px; }
.actions .ic { width: 22px; height: 22px; }
dl.kv { display: grid; grid-template-columns: minmax(6.5rem, max-content) 1fr; gap: .55rem 1rem; margin: 0; }
dl.kv dt { color: var(--muted); font-size: 13px; padding-top: .1rem; }
dl.kv dd { margin: 0; overflow-wrap: anywhere; white-space: pre-line; }
.subject { font: 600 1.15rem var(--mono); color: var(--text); overflow-wrap: anywhere; margin: 0 0 1rem; }
.mono, code { font-family: var(--mono); font-size: .92em; }
code { background: var(--raised); border-radius: 6px; padding: .05rem .35rem; }
a { color: var(--green); text-decoration: none; }
a:hover { text-decoration: underline; }
.badge { display: inline-block; font: 600 12px var(--sans); padding: .15rem .6rem; border-radius: 999px; color: var(--muted); background: var(--raised); white-space: nowrap; }
.badge.ok { color: var(--green); background: rgba(0,255,65,.12); }
.badge.warn { color: var(--warning); background: rgba(255,199,77,.13); }
.badge.bad { color: var(--danger); background: rgba(255,107,107,.13); }
.chips { display: flex; flex-wrap: wrap; gap: .35rem; }
.chip { font: 500 12px var(--mono); background: var(--raised); border-radius: 8px; padding: .15rem .5rem; }
.notice { border-radius: var(--control); padding: .8rem 1rem; margin: 1rem 0 0; font-size: 14px; background: var(--raised); }
.notice.ok { background: rgba(0,255,65,.08); }
.notice.ok::before { content: "✓ "; color: var(--green); font-weight: 700; }
.notice.bad { background: rgba(255,107,107,.1); color: #ffd2d2; }
.notice.bad::before { content: "✕ "; color: var(--danger); font-weight: 700; }
.notice.warn { background: rgba(255,199,77,.1); color: #ffe7b0; }
.secret { margin-top: 1rem; border-radius: var(--control); padding: 1rem; background: rgba(0,255,65,.06); border: 1px dashed rgba(0,255,65,.35); }
.secret pre { font: 500 13px var(--mono); color: var(--green); margin: .5rem 0 .75rem; white-space: pre-wrap; word-break: break-all; }
.secret p { margin: 0; font-size: 14px; }
.muted { color: var(--muted); }
.hint { color: var(--muted); font-size: 13px; margin: .75rem 0 0; }
.table-wrap { overflow-x: auto; margin: 0 -.25rem; }
table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
th { text-align: left; font-weight: 500; color: var(--muted); font-size: 12px; text-transform: uppercase; letter-spacing: .06em; padding: .5rem; border-bottom: 1px solid var(--line); }
td { padding: .6rem .5rem; border-bottom: 1px solid var(--line); vertical-align: top; }
td .mono { font-size: 12.5px; }
tr:last-child td { border-bottom: 0; }
footer { margin-top: 2.5rem; color: var(--muted); font-size: 13px; text-align: center; display: grid; justify-items: center; gap: .6rem; }
footer a { color: var(--muted); }
.head-row { display: flex; justify-content: space-between; align-items: center; gap: .5rem; margin-bottom: .5rem; }
.head-row .prompt { margin: 0; }
.groups { display: grid; gap: .6rem; }
details.tech { margin-top: .3rem; }
details.tech summary { cursor: pointer; color: var(--muted); font-size: 13px; }
details.must-read:not([data-read]) summary { color: var(--danger); }
.hint.bad { color: var(--danger); }
.why { font-size: 16px; line-height: 1.55; white-space: pre-wrap; }
.group-label { color: var(--muted); font-size: 12.5px; margin-bottom: .25rem; }
.tiny { font-size: 11.5px; }
[hidden] { display: none !important; }
@media (prefers-reduced-motion: reduce) { * { transition: none !important; } }
`;

// The head of every page: title, favicon, styles.
export function pageHead(title: string): string {
  return `<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex">
<meta name="color-scheme" content="dark">
<meta name="theme-color" content="#0a0a0a">
<title>${escapeHtml(title)} · shipkey</title>
${FAVICON}
<style>${PAGE_CSS}</style>`;
}

// The app's mark in the "open in the app" button: a phone.
const APP_GLYPH = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="2" width="14" height="20" rx="2"/><path d="M12 18h.01"/></svg>`;

// No bar at the top: an approval sheet carries the wordmark in its own head (sheetHead), and a page with no sheet open
// shows the wordmark alone above its title. The language switch (EN 中 日, as on shipkey.dev) sits in the footer.
export function pageTop(): string {
  return `<div class="brand brand-line">${LOCKUP_SVG}</div>`
    + `<a id="open-app" class="open-app" hidden><span class="open-app-ic" aria-hidden="true">${APP_GLYPH}</span><span data-i18n="open_in_app"></span></a>`
    + `<div id="toasts" class="toasts" role="status" aria-live="polite"></div>`;
}

// The head of an approval sheet: the wordmark on the left, the request's state (filled in by the page) on the right.
export const SHEET_HEAD = `<div class="sheet-head"><span class="brand">${LOCKUP_SVG}</span><span id="head-state"></span></div>`;

// The languages of the shipkey app, each named in itself, in the order the switch lists them.
export const LANGUAGES: [code: string, name: string][] = [
  ["en", "English"], ["zh", "简体中文"], ["zh-Hant", "繁體中文"], ["ja", "日本語"], ["ko", "한국어"], ["ar", "العربية"],
  ["bn", "বাংলা"], ["de", "Deutsch"], ["es", "Español"], ["fr", "Français"], ["hi", "हिन्दी"], ["id", "Bahasa Indonesia"],
  ["it", "Italiano"], ["ms", "Bahasa Melayu"], ["nl", "Nederlands"], ["pl", "Polski"], ["pt-BR", "Português (Brasil)"],
  ["ru", "Русский"], ["sv", "Svenska"], ["th", "ไทย"], ["tr", "Türkçe"], ["uk", "Українська"], ["vi", "Tiếng Việt"]
];

export const PAGE_FOOTER = `<footer><label class="lang-pick"><span class="lang-globe" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${LINE_ICONS.globe}</svg></span>`
  + `<select id="lang" aria-label="Language">${LANGUAGES.map(([code, name]) => `<option value="${code}">${escapeHtml(name)}</option>`).join("")}</select></label>`
  + `<span data-i18n="footer"></span></footer>`;

// Page text in English, Chinese and Japanese, the languages of shipkey.dev. Pages pick the browser's language, the
// switch in the footer overrides it for this browser. Static text carries data-i18n="key" (data-i18n-placeholder for
// inputs); scripts use t("key", {vars}). A page's Japanese may be missing: English stands in.
export type Dict = Record<string, string>;
export type Lang = "en" | "zh" | "ja";
export type Texts = Record<"en" | "zh", Dict> & Partial<Record<string, Dict>>;

export const COMMON: Record<Lang, Dict> = {
  en: {
    footer: "passkey-protected · nothing here is kept in your browser", copy: "Copy", copied: "Copied", revoke: "Revoke",
    look_up: "Look up", approve: "Approve", reject: "Reject", approve_passkey: "Approve with passkey", code_label: "Check code",
    s_issued: "issued", s_approved: "approved", s_pending: "pending", s_revoked: "revoked", s_rejected: "rejected", s_lapsed: "lapsed",
    s_failed: "failed", s_expired: "expired", close: "Close", open_in_app: "Open in the Shipkey app"
  },
  zh: {
    footer: "passkey 保护 · 浏览器里不保存任何东西", copy: "复制", copied: "已复制", revoke: "吊销",
    look_up: "查找", approve: "批准", reject: "拒绝", approve_passkey: "用 passkey 批准", code_label: "核对码",
    s_issued: "已签发", s_approved: "已批准", s_pending: "待批准", s_revoked: "已吊销", s_rejected: "已拒绝", s_lapsed: "已失效",
    s_failed: "失败", s_expired: "已过期", close: "关闭", open_in_app: "在 Shipkey App 中打开"
  },
  ja: {
    footer: "passkey で保護 · このブラウザには何も保存しません", copy: "コピー", copied: "コピーしました", revoke: "取り消す",
    look_up: "検索", approve: "承認", reject: "拒否", approve_passkey: "passkey で承認", code_label: "確認コード",
    s_issued: "発行済み", s_approved: "承認済み", s_pending: "承認待ち", s_revoked: "取り消し済み", s_rejected: "拒否済み", s_lapsed: "失効",
    s_failed: "失敗", s_expired: "期限切れ", close: "閉じる", open_in_app: "Shipkey アプリで開く"
  }
};

// What the server's error codes mean, in the page's language; a code not listed shows the server's English message.
export const ERRORS: Record<Lang, Dict> = {
  en: {
    check_code_required: "Type the check code the session shows.",
    check_code_unknown: "No waiting request has this check code. Check it against the session, or the request may have been decided or expired.",
    check_code_mismatch: "That is not the check code this request's session shows.",
    request_already_approved: "This request was already approved. There is nothing left to do here.",
    request_rejected: "This request was rejected. If the session still needs it, it has to ask again.",
    request_lapsed: "This request waited too long without an answer and expired. Ask the session for a new link.",
    grant_not_found: "This request no longer exists.", grant_not_pending: "This request is no longer waiting: it was decided or expired.",
    approval_not_found: "This deploy approval does not exist.", approval_not_pending: "This deploy approval is no longer waiting.",
    manifest_changed: "What this request asks for changed after it was made. The session has to ask again.",
    rule_changed: "The deploy rule changed after this was asked. Run the deploy again.",
    passkey_invalid: "The passkey's signature did not verify. Try again.", challenge_invalid: "The passkey challenge expired. Try again.",
    capabilities_invalid: "The ticked list was not accepted. Reload the page and try again.",
    needs_owner: "An owner has to approve this. Confirm it, and it goes to them.", not_yours: "This environment belongs to somebody else. Its own person or an owner decides.",
    confirm_not_needed: "There is nothing to confirm: approve it yourself.",
    no_approvers: "No approver passkey is configured on this issuer.", rate_limited: "Too many attempts. Wait a minute and try again.",
    not_found: "Not found.", internal_error: "Something went wrong on the issuer. Try again.", invalid_json: "The request was malformed.",
    too_many_devices: "Remove a paired device before pairing another.", device_key_invalid: "This pairing link is not valid. Start again from the app.",
    passkey_cancelled: "The passkey was cancelled or timed out.", network: "Could not reach the issuer. Check your connection and try again.",
    http: "The issuer answered with an error (HTTP {status})."
  },
  zh: {
    check_code_required: "请输入会话里显示的核对码。",
    check_code_unknown: "没有等待中的申请用这个核对码。请和会话里显示的对一下，也可能这个申请已经处理过或过期了。",
    check_code_mismatch: "这不是这个申请的会话显示的核对码。",
    request_already_approved: "这个申请已经批准过了，不用再做什么。",
    request_rejected: "这个申请已经被拒绝了。会话还需要的话，得重新申请。",
    request_lapsed: "这个申请等太久没人处理，已经过期了。请让会话重新申请，拿新的链接。",
    grant_not_found: "这个申请已经不存在了。", grant_not_pending: "这个申请已经不在等待中：已处理或已过期。",
    approval_not_found: "这个部署审批不存在。", approval_not_pending: "这个部署审批已经不在等待中了。",
    manifest_changed: "申请之后，它要的权限变了。需要会话重新申请。",
    rule_changed: "申请之后部署规则变了。请重新运行部署。",
    passkey_invalid: "passkey 签名没有通过验证，请再试一次。", challenge_invalid: "passkey 验证已过期，请再试一次。",
    capabilities_invalid: "勾选的权限没有被接受。请刷新页面再试。",
    needs_owner: "这一项需要负责人批准。请先确认，再交给负责人。", not_yours: "这个环境不是你的，由它的主人或负责人决定。",
    confirm_not_needed: "不需要确认，直接批准就行。",
    no_approvers: "这个 issuer 还没有配置审批用的 passkey。", rate_limited: "尝试次数太多，请等一分钟再试。",
    not_found: "没有找到。", internal_error: "issuer 出错了，请再试一次。", invalid_json: "请求格式不对。",
    too_many_devices: "先移除一台已配对的设备，再配对新的。", device_key_invalid: "这个配对链接无效，请从 App 里重新开始。",
    passkey_cancelled: "passkey 已取消或超时。", network: "连不上 issuer，请检查网络后再试。",
    http: "issuer 返回了错误（HTTP {status}）。"
  },
  ja: {
    check_code_required: "セッションに表示されている確認コードを入力してください。",
    check_code_unknown: "この確認コードの待機中のリクエストはありません。セッションの表示と照合してください。すでに処理済みか期限切れの可能性もあります。",
    check_code_mismatch: "このリクエストのセッションに表示されている確認コードではありません。",
    request_already_approved: "このリクエストはすでに承認済みです。ここで行うことはもうありません。",
    request_rejected: "このリクエストは拒否されました。セッションでまだ必要なら、もう一度リクエストしてください。",
    request_lapsed: "このリクエストは応答がないまま期限切れになりました。セッションに新しいリンクを出してもらってください。",
    grant_not_found: "このリクエストはもう存在しません。", grant_not_pending: "このリクエストはもう待機中ではありません（処理済みまたは期限切れ）。",
    approval_not_found: "このデプロイ承認は存在しません。", approval_not_pending: "このデプロイ承認はもう待機中ではありません。",
    manifest_changed: "リクエスト後に要求内容が変わりました。セッションから再度リクエストしてください。",
    rule_changed: "リクエスト後にデプロイルールが変わりました。デプロイをもう一度実行してください。",
    passkey_invalid: "passkey の署名を検証できませんでした。もう一度お試しください。", challenge_invalid: "passkey の確認が期限切れです。もう一度お試しください。",
    capabilities_invalid: "選択した権限が受け付けられませんでした。ページを再読み込みしてお試しください。",
    needs_owner: "オーナーの承認が必要です。確認するとオーナーに送られます。", not_yours: "この環境はあなたのものではありません。担当者かオーナーが決めます。",
    confirm_not_needed: "確認は不要です。そのまま承認してください。",
    no_approvers: "この issuer には承認用の passkey が設定されていません。", rate_limited: "試行回数が多すぎます。1 分ほど待ってからお試しください。",
    not_found: "見つかりません。", internal_error: "issuer でエラーが起きました。もう一度お試しください。", invalid_json: "リクエストの形式が正しくありません。",
    too_many_devices: "別のデバイスをペアリングする前に、ペアリング済みのデバイスを 1 台削除してください。", device_key_invalid: "このペアリングリンクは無効です。アプリからやり直してください。",
    passkey_cancelled: "passkey がキャンセルされたか、時間切れになりました。", network: "issuer に接続できません。接続を確認してもう一度お試しください。",
    http: "issuer がエラーを返しました（HTTP {status}）。"
  }
};

// The client side: LANG, t(), the switch, localized errors and the toast. `dict` adds the page's own strings to COMMON;
// `ns` names the page's namespaces in locales.ts, which give every language beyond the hand-written ones.
export function i18nScript(dict: Texts, ...ns: Namespace[]): string {
  const err = (d: Dict | undefined) => Object.fromEntries(Object.entries(d ?? {}).map(([k, v]) => [`e_${k}`, v]));
  const all: Record<string, Dict> = {};
  for (const [lang] of LANGUAGES) {
    const loc = LOCALES[lang];
    const generated = loc ? Object.assign({}, loc.common, err(loc.errors), ...ns.map((n) => loc[n])) : {};
    const hand = (COMMON as Record<string, Dict>)[lang];
    all[lang] = { ...generated, ...(hand ?? {}), ...err((ERRORS as Record<string, Dict>)[lang]), ...(dict[lang] ?? {}) };
  }
  return `const I18N = ${JSON.stringify(all).replace(/</g, "\\u003c")};
const LANGS = Object.keys(I18N);
// The device's languages in order: Traditional Chinese for zh-TW, zh-HK, zh-MO and zh-Hant, Brazilian Portuguese for pt.
function pickLang(tags) {
  for (const raw of tags) {
    const tag = String(raw || "").toLowerCase();
    if (/^zh-(hant|tw|hk|mo)/.test(tag)) return "zh-Hant";
    const base = tag.split("-")[0];
    if (base === "pt") return "pt-BR";
    if (base === "in") return "id";
    const hit = LANGS.find((l) => l.toLowerCase() === base);
    if (hit) return hit;
  }
  return "en";
}
let LANG = (() => { try { const v = localStorage.getItem("shipkey-lang"); if (LANGS.includes(v)) return v; } catch {} return pickLang(navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language]); })();
const t = (key, vars) => String((I18N[LANG] && I18N[LANG][key]) ?? I18N.en[key] ?? key).replace(/\\{(\\w+)\\}/g, (_, k) => (vars && k in vars ? vars[k] : "{" + k + "}"));
const status = (s) => I18N[LANG]["s_" + s] || I18N.en["s_" + s] || s;
function applyI18n() {
  document.documentElement.lang = LANG === "zh" ? "zh-CN" : LANG;
  document.documentElement.dir = LANG === "ar" ? "rtl" : "ltr";
  for (const n of document.querySelectorAll("[data-i18n]")) n.textContent = t(n.getAttribute("data-i18n"));
  for (const n of document.querySelectorAll("[data-i18n-placeholder]")) n.setAttribute("placeholder", t(n.getAttribute("data-i18n-placeholder")));
  const pick = document.getElementById("lang"); if (pick) pick.value = LANG;
}
const langListeners = [];
{ const pick = document.getElementById("lang"); if (pick) pick.onchange = () => {
  if (!LANGS.includes(pick.value) || pick.value === LANG) return;
  LANG = pick.value;
  try { localStorage.setItem("shipkey-lang", LANG); } catch {}
  applyI18n(); for (const f of langListeners) f();
}; }
applyI18n();
// On a phone, an approval link (a provisioner's too) also offers the app: Gmail's and other apps' own browsers never hand a link
// to the app by themselves. The app takes shipkey://open?link=<this page's address> and reads the request itself.
{ const a = document.getElementById("open-app");
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const android = /Android/.test(navigator.userAgent);
  // Android's form of the same link: where no app takes it, the browser stays on this page instead of failing.
  const link = () => { const open = "open?link=" + encodeURIComponent(location.href);
    return ios ? "shipkey://" + open : "intent://" + open + "#Intent;scheme=shipkey;S.browser_fallback_url=" + encodeURIComponent(location.href) + ";end"; };
  const show = () => { if (!a) return; const on = (ios || android) && /^#[A-Za-z0-9-]{8,}$/.test(location.hash) && !/\\/pair(\\/|$)/.test(location.pathname); a.hidden = !on; if (on) a.href = link(); };
  show(); addEventListener("hashchange", show); }
// An error from the issuer, in the page's language: its code if this page knows it, else its own message.
function apiError(statusCode, data) {
  const code = data && data.error;
  const e = new Error(code && I18N.en["e_" + code] ? t("e_" + code) : (data && data.message) || code || t("e_http", { status: statusCode }));
  e.code = code;
  return e;
}
// What went wrong, for the person: a cancelled passkey and a lost connection get words of their own.
function errMessage(err) {
  if (err && (err.name === "NotAllowedError" || err.name === "AbortError")) return t("e_passkey_cancelled");
  if (err && err.name === "TypeError" && /fetch|network|load/i.test(err.message || "")) return t("e_network");
  return (err && err.message) || String(err);
}
// A note at the top of the screen that goes away by itself (errors stay longer and can be closed).
function toast(text, kind) {
  const box = document.getElementById("toasts");
  if (!box) return;
  const n = document.createElement("div");
  n.className = "toast " + (kind || "");
  const msg = document.createElement("span"); msg.textContent = text;
  const x = document.createElement("button"); x.type = "button"; x.className = "toast-x"; x.setAttribute("aria-label", t("close")); x.textContent = "\\u00d7";
  const go = () => { n.classList.add("out"); setTimeout(() => n.remove(), 250); };
  x.onclick = go;
  n.append(msg, x);
  box.append(n);
  while (box.children.length > 3) box.firstChild.remove();
  setTimeout(go, kind === "bad" ? 8000 : 4500);
}
`;
}

export function escapeHtml(text: string): string {
  return String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

// Mails look like shipkey.dev and the app: a near-black page, the mark and the name, a pill above a two-tone title, what is asked
// for as permission tiles (a pen on what may write), one green button. Tables and inline styles only (what mail
// clients render); images are PNGs on shipkey.dev, each with an alt text, so a mail that blocks images still reads.
export const MAIL_ASSETS = "https://shipkey.dev/brand/mail";

const MAIL = {
  bg: "#0a0a0a",
  card: "#151516",
  line: "#242425",
  text: "#ededed",
  muted: "#8c8c8c",
  green: "#00ff41",
  warn: "#ffc74d",
  danger: "#ff6b6b"
} as const;

// Latin first, then the CJK faces for the language, so Chinese never falls into Japanese glyphs.
const MAIL_SANS = {
  en: `-apple-system, BlinkMacSystemFont, 'Inter', 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif`,
  zh: `-apple-system, BlinkMacSystemFont, 'Inter', 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Noto Sans SC', sans-serif`
} as const;
const MAIL_MONO = `'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;

const TIER_COLOR = { green: MAIL.green, yellow: MAIL.warn, red: MAIL.danger } as const;

export interface MailParts {
  preheader: string;        // the preview line in the inbox
  eyebrow: string;          // the pill above the title, e.g. "grant request"
  title: string;
  accent?: string;          // a second title line in green, as on the site ("waits for you.")
  who?: { avatar: string; name: string; detail?: string };   // who asks, as a chat message: avatar-<avatar>.png
  intro: string;
  facts?: { label: string; text: string; tone?: "why" | "warn"; icon?: string }[];   // one block each, label above text
  items?: { icon: string; label: string; sub?: string; write?: boolean }[];   // what is asked for, as tiles
  itemsLabel?: string;
  tier?: { level: "green" | "yellow" | "red"; label: string };   // the colour says the tier; the label says what it means
  rows: ([string, string] | [string, string, string])[]; // label, value (plain text), and an icon (ic-<icon>.png)
  button?: { href: string; label: string };
  code?: string;            // shown in large mono, to compare with what the asking session shows
  codeLabel?: string;
  outro?: string;
  footer: string;
}

export function mailHtml(p: MailParts, locale: "en" | "zh" = "en", assets: string = MAIL_ASSETS): string {
  assets = (assets || MAIL_ASSETS).replace(/\/+$/, "");
  const c = MAIL;
  const e = escapeHtml;
  const font = `font-family:${MAIL_SANS[locale]};`;
  const mono = `font-family:${MAIL_MONO};`;
  // Text, escaped, with a word joiner after each dot inside a name (cloud.sandbank.dev, a@b.com), so Gmail and Apple
  // Mail don't turn names into blue links; web addresses stay as they are.
  const t = (text: string) => /^https?:\/\//.test(text) ? e(text) : e(text).replace(/([.@])(?=\w)/g, "$1&#8288;");
  const img = (file: string, w: number, h: number, alt: string, style = "") =>
    `<img src="${e(`${assets}/${file}`)}" width="${w}" height="${h}" alt="${e(alt)}" style="display:block;border:0;outline:none;width:${w}px;height:${h}px;${style}">`;

  const who = p.who ? `<tr><td style="padding:0 0 18px;"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
<td style="vertical-align:middle;padding-right:10px;">${img(`avatar-${p.who.avatar}.png`, 34, 34, "")}</td>
<td style="vertical-align:middle;"><div style="${mono}color:${c.text};font-size:13px;line-height:1.3;">${t(p.who.name)}</div>${p.who.detail ? `<div style="${font}color:${c.muted};font-size:12px;line-height:1.4;">${t(p.who.detail)}</div>` : ""}</td>
</tr></table></td></tr>` : "";

  const tier = p.tier ? `<tr><td style="padding:0 0 14px;"><span style="${font}display:inline-block;font-size:12px;font-weight:700;color:#000000;background:${TIER_COLOR[p.tier.level]};border-radius:999px;padding:4px 12px;">${e(p.tier.label)}</span></td></tr>` : "";

  const facts = p.facts?.length ? `<tr><td style="padding:0 0 18px;">${p.facts.map((f) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 10px;"><tr>
<td style="background:${c.bg};border:1px solid ${c.line};border-left:3px solid ${f.tone === "why" ? c.green : f.tone === "warn" ? c.danger : c.line};border-radius:12px;padding:12px 14px;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="padding-bottom:4px;"><tr>${f.icon ? `<td style="vertical-align:middle;padding-right:6px;">${img(`ic-${f.icon}.png`, 16, 16, "")}</td>` : ""}<td style="${font}vertical-align:middle;color:${c.muted};font-size:12px;line-height:1.4;">${e(f.label)}</td></tr></table>
<div style="${font}color:${c.text};font-size:15px;line-height:1.6;white-space:pre-wrap;">${t(f.text)}</div>
</td></tr></table>`).join("")}</td></tr>` : "";
  const items = p.items?.length ? `<tr><td style="padding:4px 0 10px;">
${p.itemsLabel ? `<div style="${font}color:${c.muted};font-size:12px;padding-bottom:10px;">${e(p.itemsLabel)}</div>` : ""}
<div style="font-size:0;line-height:0;">${p.items.map((it) => { const wide = (it.sub?.length ?? 0) > 10; return `<div style="display:inline-block;vertical-align:top;width:${wide ? 124 : 72}px;margin:0 4px 12px 0;text-align:center;">
<div style="width:48px;padding-left:${wide ? 42 : 16}px;">${img(`${it.icon}${it.write ? "-w" : ""}.png`, 48, 48, it.write ? `${it.label} (write)` : it.label)}</div>
<div style="${font}color:${c.text};font-size:11px;line-height:1.3;padding-top:2px;">${t(it.label)}</div>
${it.sub ? `<div style="${mono}color:${c.muted};font-size:10px;line-height:1.3;word-break:break-all;">${t(it.sub)}</div>` : ""}
</div>`; }).join("")}</div></td></tr>` : "";

  const rows = p.rows.filter(([, v]) => v).map(([k, v, icon]) => `<tr>
<td width="1%" style="${font}padding:7px 18px 7px 0;color:${c.muted};font-size:13px;vertical-align:top;white-space:nowrap;border-top:1px solid ${c.line};">${icon ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td style="vertical-align:middle;padding-right:7px;">${img(`ic-${icon}.png`, 16, 16, "")}</td><td style="${font}vertical-align:middle;color:${c.muted};font-size:13px;white-space:nowrap;">${e(k)}</td></tr></table>` : e(k)}</td>
<td style="${/[\u3000-\u9fff]/.test(v) ? `${font}font-size:13.5px;` : `${mono}font-size:12.5px;`}padding:7px 0;color:${c.text};vertical-align:top;word-break:break-all;border-top:1px solid ${c.line};">${t(v)}</td></tr>`).join("");

  const code = p.code ? `<tr><td style="padding:22px 0 0;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin-bottom:8px;"><tr><td style="vertical-align:middle;padding-right:7px;">${img("ic-code.png", 16, 16, "")}</td><td style="${font}vertical-align:middle;color:${c.muted};font-size:12px;">${e(p.codeLabel ?? "Check code")}</td></tr></table>
<div style="${mono}display:inline-block;color:${c.green};font-size:24px;font-weight:700;letter-spacing:4px;background:${c.bg};border:1px solid ${c.line};border-radius:12px;padding:10px 16px;">${e(p.code)}</div>
</td></tr>` : "";

  const button = p.button ? `<tr><td style="padding:26px 0 0;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td style="border-radius:12px;background:${c.green};">
<a href="${e(p.button.href)}" style="${font}display:inline-block;color:#000000;font-size:15px;font-weight:700;text-decoration:none;padding:13px 24px;border-radius:12px;">${e(p.button.label)} &rarr;</a>
</td></tr></table></td></tr>
<tr><td style="${mono}padding:10px 0 0;color:${c.muted};font-size:11px;line-height:1.5;word-break:break-all;">${e(p.button.href)}</td></tr>` : "";

  return `<!doctype html><html lang="${locale === "zh" ? "zh-Hans" : "en"}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark"><title>${e(p.title)}</title></head>
<body style="margin:0;padding:0;background:${c.bg};-webkit-text-size-adjust:100%;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${e(p.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${c.bg};"><tr><td align="center" style="padding:32px 14px 40px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;">
<tr><td style="padding:0 4px 22px;"><a href="https://shipkey.dev" style="text-decoration:none;"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
<td style="vertical-align:middle;padding-right:9px;">${img("shipkey-tile.png", 30, 30, "")}</td>
<td style="${font}vertical-align:middle;color:${c.text};font-size:19px;font-weight:700;letter-spacing:-0.3px;">shipkey</td>
</tr></table></a></td></tr>
<tr><td style="background:${c.card};border:1px solid ${c.line};border-radius:20px;padding:30px 28px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
<tr><td style="padding:0 0 16px;"><span style="${font}display:inline-block;font-size:12px;color:${c.muted};border:1px solid ${c.line};border-radius:999px;padding:4px 12px;"><span style="color:${c.green};">&#9679;</span>&nbsp; ${e(p.eyebrow)}</span></td></tr>
<tr><td style="${font}color:${c.text};font-size:26px;font-weight:800;line-height:1.25;letter-spacing:-0.5px;padding-bottom:${p.accent ? 0 : 14}px;">${t(p.title)}</td></tr>
${p.accent ? `<tr><td style="${font}color:${c.green};font-size:26px;font-weight:800;line-height:1.25;letter-spacing:-0.5px;padding-bottom:16px;">${e(p.accent)}</td></tr>` : ""}
${tier}${who}
<tr><td style="${font}color:${c.muted};font-size:15px;line-height:1.65;padding-bottom:18px;">${t(p.intro)}</td></tr>
${facts}${items}
<tr><td><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${rows}</table></td></tr>
${code}${button}
${p.outro ? `<tr><td style="${font}color:${c.muted};font-size:13px;line-height:1.65;padding-top:22px;">${t(p.outro)}</td></tr>` : ""}
</table></td></tr>
<tr><td align="center" style="padding:22px 4px 0;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
<td style="vertical-align:middle;padding-right:8px;">${img("shipkey-tile.png", 16, 16, "")}</td>
<td style="${font}vertical-align:middle;color:${c.muted};font-size:12px;line-height:1.6;">${e(p.footer)} &middot; <a href="https://shipkey.dev" style="color:${c.muted};text-decoration:underline;">shipkey.dev</a></td>
</tr></table></td></tr>
</table></td></tr></table></body></html>`;
}

// The plain-text twin of a mail.
export function mailText(p: MailParts): string {
  const width = Math.max(0, ...p.rows.filter(([, v]) => v).map(([k]) => k.length));
  return [
    p.accent ? `${p.title} ${p.accent}` : p.title,
    "",
    ...(p.tier ? [p.tier.label, ""] : []),
    ...(p.who ? [p.who.detail ? `${p.who.name} · ${p.who.detail}` : p.who.name, ""] : []),
    p.intro,
    ...(p.facts ?? []).flatMap((f) => ["", `${f.label}${/[\u3000-\u9fff]/.test(f.label) ? "：" : ": "}${f.text}`]),
    ...(p.items?.length ? ["", `${p.itemsLabel ? `${p.itemsLabel}: ` : ""}${p.items.map((i) => `${!i.sub ? i.label : i.sub.startsWith(i.label) || i.sub.length > 10 ? i.sub : `${i.label} ${i.sub}`}${i.write ? " (write)" : ""}`).join(", ")}`] : []),
    "",
    ...p.rows.filter(([, v]) => v).map(([k, v]) => `${k.padEnd(width)}  ${v}`),
    ...(p.code ? ["", `${p.codeLabel ?? "Check code"}: ${p.code}`] : []),
    ...(p.button ? ["", `${p.button.label}:`, p.button.href] : []),
    ...(p.outro ? ["", p.outro] : []),
    "",
    "-- ",
    p.footer
  ].join("\n");
}
