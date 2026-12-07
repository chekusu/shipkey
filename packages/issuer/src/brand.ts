// The shipkey look (shipkey.dev) for the issuer's and the provisioner's pages and mails: near-black surfaces, terminal
// green for the one thing to do, JetBrains Mono for anything you might compare or copy (codes, ids, keys).
// Pages load nothing from elsewhere (their CSP allows no third-party origin): the fonts are used when installed and fall
// back to the system's.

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

const KEY_PATHS = `<circle cx="11" cy="11" r="5"/><line x1="14.5" y1="14.5" x2="25" y2="25"/><line x1="21" y1="25" x2="25" y2="25"/><line x1="22" y1="21" x2="25" y2="21"/>`;

// The shipkey key, as on shipkey.dev's favicon.
export const KEY_ICON = `<svg class="mark" viewBox="0 0 32 32" fill="none" aria-hidden="true"><g stroke="${COLORS.green}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${KEY_PATHS}</g></svg>`;

export const FAVICON = `<link rel="icon" href="data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="none"><rect width="32" height="32" rx="6" fill="${COLORS.bg}"/><g stroke="${COLORS.green}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${KEY_PATHS}</g></svg>`
)}">`;

// Content-Security-Policy for these pages: inline script and style only, same-origin fetches, the data: favicon.
export const PAGE_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

export const PAGE_CSS = `
:root { color-scheme: dark; --bg: ${COLORS.bg}; --surface: ${COLORS.surface}; --raised: ${COLORS.raised}; --border: ${COLORS.border};
  --text: ${COLORS.text}; --muted: ${COLORS.muted}; --green: ${COLORS.green}; --cyan: ${COLORS.cyan}; --danger: ${COLORS.danger};
  --warning: ${COLORS.warning}; --sans: ${SANS}; --mono: ${MONO}; }
* { box-sizing: border-box; }
html { background: var(--bg); }
body { margin: 0; min-height: 100vh; background: var(--bg); color: var(--text); font: 15px/1.6 var(--sans);
  -webkit-font-smoothing: antialiased; background-image: radial-gradient(ellipse 80% 50% at 50% -10%, rgba(0,255,65,.07), transparent); }
main { max-width: 40rem; margin: 0 auto; padding: 1.25rem 1rem 4rem; }
header.top { display: flex; align-items: center; justify-content: space-between; gap: .75rem; padding: .6rem .9rem;
  border: 1px solid var(--border); border-radius: .5rem; background: rgba(10,10,10,.8); margin-bottom: 2rem; }
.brand { display: flex; align-items: center; gap: .55rem; font: 600 15px var(--mono); color: var(--text); letter-spacing: -.01em; }
.brand .mark { width: 20px; height: 20px; }
.cursor { display: inline-block; width: .55em; height: 1.05em; margin-left: .15em; background: var(--green); vertical-align: -.15em; animation: blink 1.1s steps(1) infinite; }
@keyframes blink { 50% { opacity: 0; } }
@media (prefers-reduced-motion: reduce) { .cursor { animation: none; } }
.top-right { display: flex; align-items: center; gap: .4rem; }
button.lang { cursor: pointer; background: transparent; padding: .15rem .6rem; }
button.lang:hover { color: var(--text); border-color: #3a3a3a; }
html[lang="zh-CN"] body { font-family: var(--sans), "PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif; }
.pill { font: 500 12px var(--mono); color: var(--muted); border: 1px solid var(--border); border-radius: 999px; padding: .15rem .6rem; white-space: nowrap; }
h1 { font-size: 1.6rem; line-height: 1.25; font-weight: 600; letter-spacing: -.02em; margin: 0 0 .35rem; }
.lead { color: var(--muted); margin: 0 0 1.5rem; }
.prompt { font: 500 13px var(--mono); color: var(--green); margin: 0 0 .5rem; }
.prompt::before { content: "$ "; color: var(--muted); }
.card { background: var(--surface); border: 1px solid var(--border); border-radius: .5rem; padding: 1.25rem; margin: 0 0 1rem; }
.card h2 { font-size: 1rem; font-weight: 600; margin: 0 0 .75rem; }
.tabs { display: flex; gap: .25rem; padding: .25rem; border: 1px solid var(--border); border-radius: .5rem; background: var(--surface); margin: 0 0 1rem; width: fit-content; }
.tabs button { border: 0; background: transparent; color: var(--muted); padding: .4rem .85rem; }
.tabs button[aria-selected="true"] { background: var(--raised); color: var(--text); }
form.row { display: flex; gap: .5rem; flex-wrap: wrap; }
input { font: 500 16px var(--mono); letter-spacing: .12em; text-transform: uppercase; color: var(--text); background: var(--bg);
  border: 1px solid var(--border); border-radius: .5rem; padding: .6rem .8rem; width: 11.5rem; outline: none; }
input.plain { text-transform: none; letter-spacing: 0; font: 15px var(--sans); }
input:focus { border-color: var(--green); box-shadow: 0 0 0 3px rgba(0,255,65,.15); }
button { font: 500 14px var(--sans); color: var(--text); background: var(--raised); border: 1px solid var(--border);
  border-radius: .5rem; padding: .6rem 1rem; cursor: pointer; transition: border-color .15s, background .15s, opacity .15s; }
button:hover { border-color: #3a3a3a; }
button:disabled { opacity: .5; cursor: default; }
button.go { background: var(--green); border-color: var(--green); color: #031b09; font-weight: 600; }
button.go:hover { background: #33ff67; }
button.danger { background: transparent; color: var(--danger); border-color: rgba(255,107,107,.35); }
button.danger:hover { border-color: var(--danger); }
button.small { padding: .3rem .65rem; font-size: 13px; }
.actions { display: flex; gap: .5rem; flex-wrap: wrap; margin-top: 1.25rem; }
.actions .go { flex: 1 1 14rem; padding: .75rem 1rem; font-size: 15px; }
dl.kv { display: grid; grid-template-columns: minmax(6.5rem, max-content) 1fr; gap: .55rem 1rem; margin: 0; }
dl.kv dt { color: var(--muted); font-size: 13px; padding-top: .1rem; }
dl.kv dd { margin: 0; overflow-wrap: anywhere; white-space: pre-line; }
.subject { font: 600 1.15rem var(--mono); color: var(--text); overflow-wrap: anywhere; margin: 0 0 1rem; }
.mono, code { font-family: var(--mono); font-size: .92em; }
code { background: var(--raised); border: 1px solid var(--border); border-radius: .3rem; padding: .05rem .35rem; }
.badge { display: inline-block; font: 500 12px var(--mono); padding: .1rem .5rem; border-radius: 999px; border: 1px solid var(--border); color: var(--muted); }
.badge.ok { color: var(--green); border-color: rgba(0,255,65,.35); }
.badge.warn { color: var(--warning); border-color: rgba(251,191,36,.35); }
.badge.bad { color: var(--danger); border-color: rgba(255,107,107,.35); }
.chips { display: flex; flex-wrap: wrap; gap: .35rem; }
.chip { font: 500 12px var(--mono); background: var(--raised); border: 1px solid var(--border); border-radius: .3rem; padding: .1rem .45rem; }
.notice { border-radius: .5rem; padding: .75rem .9rem; margin: 1rem 0 0; font-size: 14px; border: 1px solid var(--border); background: var(--raised); }
.notice.ok { border-color: rgba(0,255,65,.35); }
.notice.ok::before { content: "✓ "; color: var(--green); font-weight: 600; }
.notice.bad { border-color: rgba(255,107,107,.4); color: #ffd2d2; }
.notice.bad::before { content: "✕ "; color: var(--danger); font-weight: 600; }
.notice.warn { border-color: rgba(251,191,36,.4); }
.secret { margin-top: 1rem; border: 1px dashed rgba(0,255,65,.45); border-radius: .5rem; padding: .9rem; background: rgba(0,255,65,.04); }
.secret pre { font: 500 13px var(--mono); color: var(--green); margin: .5rem 0 .75rem; white-space: pre-wrap; word-break: break-all; }
.secret p { margin: 0; font-size: 14px; }
.muted { color: var(--muted); }
.hint { color: var(--muted); font-size: 13px; margin: .75rem 0 0; }
.table-wrap { overflow-x: auto; margin: 0 -.25rem; }
table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
th { text-align: left; font-weight: 500; color: var(--muted); font-size: 12px; text-transform: uppercase; letter-spacing: .06em; padding: .5rem .5rem; border-bottom: 1px solid var(--border); }
td { padding: .6rem .5rem; border-bottom: 1px solid var(--border); vertical-align: top; }
td .mono { font-size: 12.5px; }
tr:last-child td { border-bottom: 0; }
footer { margin-top: 2.5rem; color: var(--muted); font: 12px var(--mono); text-align: center; }
footer a { color: var(--muted); }
.head-row { display: flex; justify-content: space-between; align-items: center; gap: .5rem; margin-bottom: .5rem; }
.head-row .prompt { margin: 0; }
.groups { display: grid; gap: .6rem; }
.lead .effect { font-size: 17px; line-height: 1.5; }
details.tech { margin-top: .3rem; }
details.tech summary { cursor: pointer; color: var(--muted); font-size: 13px; }
details.must-read:not([data-read]) summary { color: var(--danger); }
.hint.bad { color: var(--danger); }
.why { font-size: 16px; line-height: 1.55; border-left: 3px solid var(--green); padding: .15rem 0 .15rem .7rem; white-space: pre-wrap; }
.choice { display: block; border: 1px solid var(--border); border-radius: .4rem; padding: .5rem .6rem; }
.choice .groups { margin-top: .4rem; }
.choice input[type=checkbox] { width: auto; margin: 0 .35rem 0 0; vertical-align: middle; }
.group-label { color: var(--muted); font-size: 12.5px; margin-bottom: .25rem; }
.tiny { font-size: 11.5px; }
[hidden] { display: none !important; }
`;

// The head of every page: title, favicon, styles.
export function pageHead(title: string): string {
  return `<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="color-scheme" content="dark">
<title>${escapeHtml(title)} · shipkey</title>
${FAVICON}
<style>${PAGE_CSS}</style>`;
}

// The bar at the top: the shipkey wordmark, what this page is, and the language switch.
export function topBar(labelKey: string): string {
  return `<header class="top"><span class="brand">${KEY_ICON}shipkey<span class="cursor" aria-hidden="true"></span></span>`
    + `<span class="top-right"><span class="pill" data-i18n="${escapeHtml(labelKey)}"></span><button id="lang" class="pill lang" type="button"></button></span></header>`;
}

export const PAGE_FOOTER = `<footer data-i18n="footer"></footer>`;

// Page text in English and Chinese. Pages pick the browser's language (a Chinese browser gets Chinese), the switch in
// the top bar overrides it for this browser. Static text carries data-i18n="key" (data-i18n-placeholder for inputs);
// scripts use t("key", {vars}).
export type Dict = Record<string, string>;
export const COMMON: Record<"en" | "zh", Dict> = {
  en: {
    footer: "passkey-protected · nothing here is kept in your browser", lang: "中文", copy: "Copy", copied: "Copied", revoke: "Revoke",
    look_up: "Look up", approve: "Approve", reject: "Reject", approve_passkey: "Approve with passkey", code_label: "Check code",
    s_issued: "issued", s_approved: "approved", s_pending: "pending", s_revoked: "revoked", s_rejected: "rejected", s_lapsed: "lapsed",
    s_failed: "failed", s_expired: "expired"
  },
  zh: {
    footer: "passkey 保护 · 浏览器里不保存任何东西", lang: "EN", copy: "复制", copied: "已复制", revoke: "吊销",
    look_up: "查找", approve: "批准", reject: "拒绝", approve_passkey: "用 passkey 批准", code_label: "核对码",
    s_issued: "已签发", s_approved: "已批准", s_pending: "待批准", s_revoked: "已吊销", s_rejected: "已拒绝", s_lapsed: "已失效",
    s_failed: "失败", s_expired: "已过期"
  }
};

// The client side: LANG, t(), and the switch. `dict` adds the page's own strings to COMMON.
export function i18nScript(dict: Record<"en" | "zh", Dict>): string {
  const all = { en: { ...COMMON.en, ...dict.en }, zh: { ...COMMON.zh, ...dict.zh } };
  return `const I18N = ${JSON.stringify(all).replace(/</g, "\\u003c")};
let LANG = (() => { try { const v = localStorage.getItem("shipkey-lang"); if (v === "en" || v === "zh") return v; } catch {} return /^zh/i.test(navigator.language || "") ? "zh" : "en"; })();
const t = (key, vars) => String((I18N[LANG] && I18N[LANG][key]) ?? I18N.en[key] ?? key).replace(/\\{(\\w+)\\}/g, (_, k) => (vars && k in vars ? vars[k] : "{" + k + "}"));
const status = (s) => I18N[LANG]["s_" + s] || s;
function applyI18n() {
  document.documentElement.lang = LANG === "zh" ? "zh-CN" : "en";
  for (const n of document.querySelectorAll("[data-i18n]")) n.textContent = t(n.getAttribute("data-i18n"));
  for (const n of document.querySelectorAll("[data-i18n-placeholder]")) n.setAttribute("placeholder", t(n.getAttribute("data-i18n-placeholder")));
  const b = document.getElementById("lang"); if (b) b.textContent = t("lang");
}
const langListeners = [];
document.getElementById("lang").onclick = () => {
  LANG = LANG === "zh" ? "en" : "zh";
  try { localStorage.setItem("shipkey-lang", LANG); } catch {}
  applyI18n(); for (const f of langListeners) f();
};
applyI18n();
`;
}

export function escapeHtml(text: string): string {
  return String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

// Mails look like shipkey.dev and the app: a near-black page, the lockup, a pill above a two-tone title, what is asked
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
  const img = (file: string, w: number, h: number, alt: string, style = "") =>
    `<img src="${e(`${assets}/${file}`)}" width="${w}" height="${h}" alt="${e(alt)}" style="display:block;border:0;outline:none;width:${w}px;height:${h}px;${style}">`;

  const who = p.who ? `<tr><td style="padding:0 0 18px;"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
<td style="vertical-align:middle;padding-right:10px;">${img(`avatar-${p.who.avatar}.png`, 34, 34, "")}</td>
<td style="vertical-align:middle;"><div style="${mono}color:${c.text};font-size:13px;line-height:1.3;">${e(p.who.name)}</div>${p.who.detail ? `<div style="${font}color:${c.muted};font-size:12px;line-height:1.4;">${e(p.who.detail)}</div>` : ""}</td>
</tr></table></td></tr>` : "";

  const tier = p.tier ? `<tr><td style="padding:0 0 14px;"><span style="${font}display:inline-block;font-size:12px;font-weight:700;color:#000000;background:${TIER_COLOR[p.tier.level]};border-radius:999px;padding:4px 12px;">${e(p.tier.label)}</span></td></tr>` : "";

  const facts = p.facts?.length ? `<tr><td style="padding:0 0 18px;">${p.facts.map((f) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 10px;"><tr>
<td style="background:${c.bg};border:1px solid ${c.line};border-left:3px solid ${f.tone === "why" ? c.green : f.tone === "warn" ? c.danger : c.line};border-radius:12px;padding:12px 14px;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="padding-bottom:4px;"><tr>${f.icon ? `<td style="vertical-align:middle;padding-right:6px;">${img(`ic-${f.icon}.png`, 16, 16, "")}</td>` : ""}<td style="${font}vertical-align:middle;color:${c.muted};font-size:12px;line-height:1.4;">${e(f.label)}</td></tr></table>
<div style="${font}color:${c.text};font-size:15px;line-height:1.6;white-space:pre-wrap;">${e(f.text)}</div>
</td></tr></table>`).join("")}</td></tr>` : "";
  const items = p.items?.length ? `<tr><td style="padding:4px 0 10px;">
${p.itemsLabel ? `<div style="${font}color:${c.muted};font-size:12px;padding-bottom:10px;">${e(p.itemsLabel)}</div>` : ""}
<div style="font-size:0;line-height:0;">${p.items.map((it) => `<div style="display:inline-block;vertical-align:top;width:${it.sub ? 124 : 64}px;margin:0 6px 12px 0;text-align:center;">
<div style="width:48px;padding-left:${it.sub ? 42 : 12}px;">${img(`${it.icon}${it.write ? "-w" : ""}.png`, 48, 48, it.write ? `${it.label} (write)` : it.label)}</div>
<div style="${font}color:${c.text};font-size:11px;line-height:1.3;padding-top:2px;">${e(it.label)}</div>
${it.sub ? `<div style="${mono}color:${c.muted};font-size:10px;line-height:1.3;word-break:break-all;">${e(it.sub)}</div>` : ""}
</div>`).join("")}</div></td></tr>` : "";

  const rows = p.rows.filter(([, v]) => v).map(([k, v, icon]) => `<tr>
<td width="1%" style="${font}padding:7px 18px 7px 0;color:${c.muted};font-size:13px;vertical-align:top;white-space:nowrap;border-top:1px solid ${c.line};">${icon ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td style="vertical-align:middle;padding-right:7px;">${img(`ic-${icon}.png`, 16, 16, "")}</td><td style="${font}vertical-align:middle;color:${c.muted};font-size:13px;white-space:nowrap;">${e(k)}</td></tr></table>` : e(k)}</td>
<td style="${/[\u3000-\u9fff]/.test(v) ? `${font}font-size:13.5px;` : `${mono}font-size:12.5px;`}padding:7px 0;color:${c.text};vertical-align:top;word-break:break-all;border-top:1px solid ${c.line};">${e(v)}</td></tr>`).join("");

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
<tr><td style="padding:0 4px 22px;"><a href="https://shipkey.dev" style="text-decoration:none;">${img("shipkey-lockup-white.png", 78, 30, "shipkey", `color:${c.text};${font}font-size:18px;font-weight:700;`)}</a></td></tr>
<tr><td style="background:${c.card};border:1px solid ${c.line};border-radius:20px;padding:30px 28px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
<tr><td style="padding:0 0 16px;"><span style="${font}display:inline-block;font-size:12px;color:${c.muted};border:1px solid ${c.line};border-radius:999px;padding:4px 12px;"><span style="color:${c.green};">&#9679;</span>&nbsp; ${e(p.eyebrow)}</span></td></tr>
<tr><td style="${font}color:${c.text};font-size:26px;font-weight:800;line-height:1.25;letter-spacing:-0.5px;padding-bottom:${p.accent ? 0 : 14}px;">${e(p.title)}</td></tr>
${p.accent ? `<tr><td style="${font}color:${c.green};font-size:26px;font-weight:800;line-height:1.25;letter-spacing:-0.5px;padding-bottom:16px;">${e(p.accent)}</td></tr>` : ""}
${tier}${who}
<tr><td style="${font}color:${c.muted};font-size:15px;line-height:1.65;padding-bottom:18px;">${e(p.intro)}</td></tr>
${facts}${items}
<tr><td><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${rows}</table></td></tr>
${code}${button}
${p.outro ? `<tr><td style="${font}color:${c.muted};font-size:13px;line-height:1.65;padding-top:22px;">${e(p.outro)}</td></tr>` : ""}
</table></td></tr>
<tr><td align="center" style="padding:22px 4px 0;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
<td style="vertical-align:middle;padding-right:8px;">${img("shipkey-icon-muted.png", 16, 16, "")}</td>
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
    ...(p.items?.length ? ["", `${p.itemsLabel ? `${p.itemsLabel}: ` : ""}${p.items.map((i) => `${i.sub ?? i.label}${i.write ? " (write)" : ""}`).join(", ")}`] : []),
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
