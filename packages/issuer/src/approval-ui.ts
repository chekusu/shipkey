// What the grant and the deploy approval pages share, drawn like the iOS app's request sheet (shipkey-ios
// App/Views/GrantView.swift and ApprovalScreen.swift): who asks with their face and name, why in a grey bubble, one
// line of where, how long and the check code, what it would get as icon tiles in groups (a yellow pen on what may
// write), the rest folded under "More details", and the decision pinned to the bottom. While the passkey signs, the
// mark's key feels for the lock; once signed it turns and the mark clicks green (App/Brand.swift, SigningMark).

import { BRAND_MARKS, LINE_ICONS, MARK_CIRCLE, MARK_KEY, MARK_LOOP } from "./icons";

export const APPROVAL_CSS = `
.sheet { background: var(--surface); border: 1px solid var(--line); border-radius: 24px; padding: 1.25rem 1.25rem 1.25rem; margin: 0 0 1rem; }
.sheet-head { display: flex; align-items: center; gap: .55rem; margin: 0 0 1.1rem; min-height: 26px; }
.sheet-head .eyebrow { font: 600 13px var(--sans); color: var(--muted); letter-spacing: .02em; flex: 1; }
.sheet-head .eyebrow b { letter-spacing: .06em; }
.sign-mark { display: inline-flex; color: #fff; }
.sign-mark svg { overflow: visible; display: block; }
.who { display: flex; align-items: center; gap: 14px; margin: 0 0 1rem; }
.avatar { flex: 0 0 auto; width: 56px; height: 56px; border-radius: 50%; display: flex; align-items: center; justify-content: center;
  background: #141414; border: 1px solid var(--line); color: var(--green); }
.avatar .ic { width: 36px; height: 36px; }
.avatar.plain { color: var(--muted); }
.avatar.plain .ic { width: 28px; height: 28px; }
.who-text { min-width: 0; flex: 1; }
.who-name { font: 600 22px/1.25 var(--mono); color: var(--text); overflow-wrap: anywhere; }
.who-sub { color: var(--muted); font-size: 15px; margin-top: 2px; }
.who-sub.warn { color: var(--warning); }
.task { font-weight: 600; font-size: 20px; line-height: 1.3; }
.spend-amount { font-weight: 700; font-size: 28px; color: var(--warning); margin-top: .35rem; }
.spend-where { font-size: 15px; color: var(--muted); margin-bottom: .6rem; }
.bubble { background: var(--raised); border-radius: 16px; padding: .8rem 1rem; font-size: 17px; line-height: 1.5; white-space: pre-wrap;
  overflow-wrap: anywhere; margin: 0 0 .9rem; }
.bubble.none { background: transparent; padding: 0; color: var(--muted); font-size: 15px; }
.bubble .links { display: flex; flex-wrap: wrap; gap: .35rem 1rem; margin-top: .45rem; font-size: 14px; white-space: normal; }
.meta { display: flex; flex-wrap: wrap; align-items: center; gap: .4rem 1.1rem; color: var(--muted); font-size: 15px; margin: 0 0 1.1rem; }
.meta span { display: inline-flex; align-items: center; gap: .35rem; }
.meta .ic { width: 18px; height: 18px; }
.meta .code { font-family: var(--mono); letter-spacing: .04em; }
.effect { background: var(--raised); border-radius: 16px; padding: .85rem 1rem; margin: 0 0 1.1rem; }
dl.facts { display: grid; grid-template-columns: max-content 1fr; gap: .5rem 1rem; margin: 0; align-items: baseline; }
dl.facts dt, dt.fact-label { color: var(--muted); font-size: 14px; display: inline-flex; align-items: center; gap: .4rem; white-space: nowrap; }
dt.fact-label .ic { width: 16px; height: 16px; flex: 0 0 auto; }
dl.facts dd { margin: 0; font-size: 16px; line-height: 1.45; overflow-wrap: anywhere; }
dl.facts.small { margin-top: .4rem; gap: .3rem .75rem; }
dl.facts.small dt { font-size: 13px; }
dl.facts.small dd { font-size: 14px; color: var(--muted); }
.effect details.tech { margin-top: .6rem; }
.pgroup { margin: 0 0 1.1rem; }
.pgroup-label { display: flex; align-items: center; gap: .4rem; color: var(--muted); font-size: 15px; margin: 0 0 .65rem; }
.pgroup-label .ic { width: 18px; height: 18px; }
.tiles { display: flex; flex-wrap: wrap; gap: .8rem .45rem; padding-left: 4px; }
.tile { width: 84px; display: flex; flex-direction: column; align-items: center; gap: 6px; }
.tile-box { position: relative; width: 52px; height: 52px; border-radius: 16px; background: #0d0d0d; border: 1px solid rgba(255,255,255,.12);
  display: flex; align-items: center; justify-content: center; color: var(--green); }
.tile-box .ic { width: 26px; height: 26px; }
.tile-pen { position: absolute; right: -7px; bottom: -7px; width: 22px; height: 22px; border-radius: 50%; background: var(--warning); color: #000;
  display: flex; align-items: center; justify-content: center; }
.tile-pen .ic { width: 12px; height: 12px; stroke-width: 3; }
.tile-name { max-width: 100%; font-size: 12px; font-weight: 500; color: rgba(255,255,255,.85); text-align: center; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tile-name { unicode-bidi: plaintext; }
.tile-name.sub { font: 500 11px var(--mono); }
.tiles.small .tile { width: 60px; }
.tiles.small .tile-box { width: 40px; height: 40px; border-radius: 12px; }
.tiles.small .tile-box .ic { width: 20px; height: 20px; }
.tiles.small .tile-pen { width: 18px; height: 18px; right: -6px; bottom: -6px; }
.tiles.small .tile-pen .ic { width: 10px; height: 10px; }
.choices { margin: 0 0 1.1rem; }
.avatar.small { width: 36px; height: 36px; }
.avatar.small .ic { width: 22px; height: 22px; }
.avatar.small.plain .ic { width: 18px; height: 18px; }
.filters { display: flex; flex-wrap: wrap; gap: .4rem; margin: 0 0 .9rem; }
.chip-btn { font: 500 13px var(--sans); padding: .35rem .8rem; border-radius: 999px; background: var(--raised); border: 0; color: var(--muted); }
.chip-btn[aria-pressed="true"] { color: #000; background: var(--green); }
.grant-rows { display: grid; }
.grant-row { display: grid; grid-template-columns: auto 1fr auto auto; gap: .75rem; align-items: center; padding: .7rem 0; border-bottom: 1px solid var(--line); }
.grant-row:last-child { border-bottom: 0; }
.grant-who { min-width: 0; overflow-wrap: anywhere; }
.grant-side { display: flex; flex-direction: column; align-items: flex-end; gap: .2rem; text-align: right; }
.icon-btn { width: 36px; height: 36px; padding: 0; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; background: var(--raised); border: 0; }
.icon-btn .ic { width: 18px; height: 18px; }
.icon-btn.danger { color: var(--danger); background: rgba(255,107,107,.12); }
.icon-btn.danger:hover { background: rgba(255,107,107,.22); }
.pager { display: flex; align-items: center; justify-content: center; gap: 1rem; margin-top: .9rem; font-size: 14px; }
.pager:empty { display: none; }
.choices-title { color: var(--muted); font-size: 15px; margin: 0 0 .3rem; }
.choices .hint { margin: 0 0 .65rem; }
label.choice { display: grid; grid-template-columns: auto 1fr; gap: .2rem .75rem; align-items: start; background: var(--raised); border-radius: 16px;
  padding: .75rem .9rem; margin: 0 0 .5rem; cursor: pointer; }
label.choice input[type=checkbox] { width: 20px; height: 20px; margin: .15rem 0 0; accent-color: var(--green); }
label.choice .what { font-size: 15px; }
label.choice .marks { display: flex; flex-wrap: wrap; gap: .3rem; margin-top: .35rem; }
label.choice .tiles { margin-top: .6rem; }
details.more { border-top: 1px solid var(--line); margin-top: .25rem; }
details.more > summary { list-style: none; display: flex; align-items: center; justify-content: space-between; cursor: pointer; padding: .9rem 0 .2rem;
  color: var(--muted); font-size: 16px; }
details.more > summary::-webkit-details-marker { display: none; }
details.more > summary .ic { width: 20px; height: 20px; transition: transform .2s; color: var(--text); }
details.more[open] > summary .ic { transform: rotate(90deg); }
details.more dl.kv { margin-top: .75rem; }
.dock { position: sticky; bottom: 0; margin: 1rem -1.25rem -1.25rem; padding: .9rem 1.25rem calc(1rem + env(safe-area-inset-bottom));
  background: linear-gradient(to top, var(--surface) 75%, rgba(21,21,22,0)); border-radius: 0 0 24px 24px; }
.dock .actions { margin-top: 0; }
.dock .hint { text-align: center; margin-top: .6rem; }
.outcome { text-align: center; padding: .5rem 0 .25rem; }
.outcome .sign-mark { margin: .5rem auto 0; }
.outcome h2 { font-size: 24px; font-weight: 700; margin: .5rem 0 .25rem; }
.outcome h2.ok { color: var(--green); }
.outcome h2.bad { color: var(--danger); }
.outcome p { color: var(--muted); margin: 0 auto; max-width: 26rem; }
.outcome-x { width: 96px; height: 96px; border-radius: 50%; margin: .75rem auto .25rem; display: flex; align-items: center; justify-content: center;
  background: rgba(255,107,107,.12); color: var(--danger); }
.outcome-x .ic { width: 44px; height: 44px; stroke-width: 2.4; }
@media (max-width: 480px) {
  main { padding: .75rem .75rem 3rem; }
  .sheet { padding: 1rem 1rem 1.1rem; border-radius: 22px; }
  .dock { margin: 1rem -1rem -1.1rem; padding-left: 1rem; padding-right: 1rem; }
  .who-name { font-size: 20px; }
}
`;

// The client side: icons, tiles, the agent's face and the signing mark. Needs t() from i18nScript.
export const APPROVAL_SCRIPT = `
const BRAND_MARKS = ${JSON.stringify(BRAND_MARKS)};
const LINE_ICONS = ${JSON.stringify(LINE_ICONS)};
const MARK = ${JSON.stringify({ circle: MARK_CIRCLE, loop: MARK_LOOP, key: MARK_KEY })};
const SVGNS = "http://www.w3.org/2000/svg";
function svg(tag, attrs) { const n = document.createElementNS(SVGNS, tag); for (const k in attrs || {}) n.setAttribute(k, attrs[k]); return n; }
function icon(name) {
  const brand = BRAND_MARKS[name];
  const s = svg("svg", brand ? { viewBox: "0 0 24 24", fill: "currentColor", class: "ic", "aria-hidden": "true" }
    : { viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "1.8", "stroke-linecap": "round", "stroke-linejoin": "round", class: "ic", "aria-hidden": "true" });
  s.innerHTML = brand || LINE_ICONS[name] || LINE_ICONS.key;
  return s;
}
function withIcon(name, text, cls) { const n = el(cls === "fact-label" ? "dt" : "span", cls); n.append(icon(name), document.createTextNode(text)); return n; }

// The agent, as the environment's name says: our naming puts the agent first (claude-…, codex-…).
function agentOf(name) {
  const lower = String(name || "").toLowerCase();
  if (lower.startsWith("claude")) return { icon: "agent.claude", title: "Claude" };
  if (lower.startsWith("codex") || lower.startsWith("openai")) return { icon: "agent.codex", title: "Codex" };
  if (lower.startsWith("gemini")) return { icon: "agent.gemini", title: "Gemini" };
  return { icon: "terminal", title: null };
}
function avatar(iconName, plain) { const box = el("div", "avatar" + (plain ? " plain" : "")); box.append(icon(iconName)); return box; }

// One permission: its icon on a dark tile, two or three words (or the exact name) under it, a pen if it may write.
function tile(item, small) {
  const box = el("div", "tile");
  const sq = el("div", "tile-box");
  sq.append(icon(item.icon));
  if (item.write) { const pen = el("span", "tile-pen"); pen.append(icon("pencil")); sq.append(pen); }
  const name = !small && item.sub ? item.sub : item.label;
  box.title = item.write ? name + " (" + t("may_write") + ")" : name;
  box.append(sq, el("div", "tile-name" + (!small && item.sub ? " sub" : ""), name));
  return box;
}
function tiles(items, small) { const box = el("div", "tiles" + (small ? " small" : "")); for (const item of items) box.append(tile(item, small)); return box; }

const GROUP_ICON = { gateway: "sparkles", jwt: "seal", cloudflare: "cloud", tailscale: "globe", seal: "lock", reads: "key" };
function groupLabel(g) {
  if (g.kind === "cloudflare") return "Cloudflare \\u00b7 " + (g.detail === "worker" ? t("g_workers", { n: g.count }) : g.detail);
  if (g.kind === "reads") return t("g_reads_svc", { svc: g.detail });
  return t("g_" + g.kind);
}
function permissionGroups(groups, small) {
  const box = el("div");
  for (const g of groups || []) {
    const row = el("div", "pgroup");
    row.append(withIcon(GROUP_ICON[g.kind] || "key", groupLabel(g), "pgroup-label"), tiles(g.items, small));
    box.append(row);
  }
  return box;
}

// Rows of facts, each with its icon: [label, value, icon]. Empty values are left out.
function rows(dl, pairs) {
  dl.replaceChildren();
  for (const [k, v, ic] of pairs) {
    if (v === null || v === undefined || v === "") continue;
    dl.append(withIcon(ic || "file", k, "fact-label"));
    const dd = el("dd");
    if (v instanceof Node) dd.append(v); else dd.textContent = String(v);
    dl.append(dd);
  }
}

// The mark while a decision is signed: "waiting" loops (the key feels for the lock), "done" pushes it home, turns
// it and clicks green, "failed" will not turn. Reduced motion jumps to the end of each.
const REDUCE = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
const ease = (x) => (x < 0 ? 0 : x > 1 ? 1 : (1 - Math.cos(x * Math.PI)) / 2);
let markSeq = 0;
function signMark(size, ring) {
  const id = "mk" + (++markSeq);
  const W = size * 1.4;
  const root = svg("svg", { width: W, height: W, viewBox: "-204.8 -204.8 1433.6 1433.6", role: "img", "aria-label": "shipkey" });
  const wave = svg("circle", { cx: 512, cy: 512, r: 600, fill: "none", stroke: "#00ff41", "stroke-width": 22, opacity: 0 });
  const arc = svg("circle", { cx: 512, cy: 512, r: 640, fill: "none", stroke: "#fff", "stroke-opacity": ".85", "stroke-width": 20, "stroke-linecap": "round", "stroke-dasharray": "720 4000", opacity: 0 });
  if (ring) root.append(wave, arc);
  const body = svg("g");
  const disc = svg("path", { d: MARK.circle + " " + MARK.loop, "fill-rule": "evenodd", fill: "currentColor" });
  const clip = svg("clipPath", { id }); clip.append(svg("path", { d: MARK.loop }));
  const inner = svg("g", { "clip-path": "url(#" + id + ")" });
  const keyMove = svg("g");
  const key = svg("path", { d: MARK.key, fill: "currentColor" });
  keyMove.append(key); inner.append(keyMove); body.append(disc, clip, inner); root.append(body);
  const box = el("span", "sign-mark"); box.style.width = box.style.height = size + "px"; box.style.justifyContent = "center"; box.style.alignItems = "center";
  root.style.margin = (-size * 0.2) + "px"; box.append(root);
  let phase = "still", since = 0, raf = 0;
  function look(p, s) {
    const L = { keyX: 0, turn: 0, scale: 1, shake: 0, green: null, wave: [0.7, 0], arc: 0, rot: 0 };
    if (p === "waiting") { const c = (1 + Math.cos((s / 1.6) * 2 * Math.PI)) / 2; L.keyX = -170 * (1 - c); L.scale = 1 - 0.03 * (1 - c); L.arc = 1; L.rot = (s / 1.4) * 360; }
    if (p === "done") {
      L.keyX = 70 * ease(s / 0.3);
      L.turn = s < 0.3 ? 0 : s < 0.95 ? 192 * ease((s - 0.3) / 0.65) : s < 1.15 ? 192 - 12 * ease((s - 0.95) / 0.2) : 180;
      if (s > 1.0 && s < 1.05) L.scale = 1 - 0.04 * ease((s - 1.0) / 0.05);
      else if (s >= 1.05 && s < 1.4) L.scale = 0.96 + 0.12 * Math.sin(((s - 1.05) / 0.35) * Math.PI) + 0.04 * ease((s - 1.05) / 0.35);
      L.green = s > 1.02 ? "#00ff41" : null;
      if (s > 1.05 && s < 1.85) { const w = (s - 1.05) / 0.8; L.wave = [0.7 + 0.65 * w, 0.7 * (1 - w)]; }
      if (s < 0.3) { L.arc = 1 - s / 0.3; L.rot = s * 300; }
    }
    if (p === "failed") {
      L.keyX = s < 0.3 ? 70 * ease(s / 0.15) - 70 * ease((s - 0.15) / 0.15) : -170 * ease((s - 0.5) / 0.3);
      if (s > 1.4) L.keyX = 0;
      L.turn = s < 0.15 ? 0 : s < 0.45 ? 18 * Math.sin(((s - 0.15) / 0.3) * Math.PI * 2) : 0;
      if (s > 0.15 && s < 0.6) L.shake = 6 * Math.sin(((s - 0.15) / 0.1) * Math.PI) * (1 - (s - 0.15) / 0.45);
      L.green = s > 0.2 && s < 0.75 ? "#ff6b6b" : null;
    }
    return L;
  }
  function draw(s) {
    const L = look(phase, s);
    const cos = Math.cos((L.turn * Math.PI) / 180);
    box.style.color = L.green || "";
    body.setAttribute("transform", "translate(" + ((L.shake * 1024) / 140) + " 0) translate(512 512) scale(" + L.scale + ") translate(-512 -512)");
    keyMove.setAttribute("transform", "translate(" + L.keyX + " 0) translate(0 512) scale(1 " + cos.toFixed(4) + ") translate(0 -512)");
    key.setAttribute("opacity", (1 - 0.35 * Math.abs(Math.sin((L.turn * Math.PI) / 180))).toFixed(3));
    wave.setAttribute("opacity", L.wave[1]);
    wave.setAttribute("transform", "translate(512 512) scale(" + (L.wave[0] / 1.3) * 1.4 + ") translate(-512 -512)");
    arc.setAttribute("opacity", L.arc);
    arc.setAttribute("transform", "rotate(" + L.rot + " 512 512)");
  }
  function tick(now) {
    const s = (now - since) / 1000;
    draw(s);
    if (phase === "waiting" || s < 2.2) raf = requestAnimationFrame(tick);
  }
  function set(p) {
    phase = p; cancelAnimationFrame(raf);
    if (p === "still") { draw(0); return; }
    if (REDUCE) { draw(p === "waiting" ? 0 : 10); return; }
    since = performance.now(); raf = requestAnimationFrame(tick);
  }
  draw(0);
  return { el: box, set };
}

// While the passkey signs, the big mark takes the sheet's place: the key feels for the lock. When the issuer answers it
// turns and clicks green, and the outcome's title and line come in under it; a refusal shakes it and gives the sheet back.
function signing(host, body) {
  const box = el("div", "outcome");
  const m = signMark(88, true);
  const title = el("h2", "", t("signing"));
  const line = el("p", "", t("signing_hint"));
  box.append(m.el, title, line);
  body.hidden = true;
  host.replaceChildren(box);
  m.set("waiting");
  return {
    done(ok, head, detail) {
      if (ok) m.set("done");
      else { const x = el("div", "outcome-x"); x.append(icon("close")); m.el.replaceWith(x); }
      title.className = ok ? "ok" : "bad"; title.textContent = head;
      line.textContent = detail || "";
      return box;
    },
    failed() {
      m.set("failed");
      setTimeout(() => { host.replaceChildren(); body.hidden = false; }, 900);
    }
  };
}
`;

// Strings the shared parts use, merged into each page's own.
export const APPROVAL_TEXT = {
  en: {
    may_write: "may write", more: "More details", signing: "Waiting for your passkey", signing_hint: "Confirm with Face ID, Touch ID or your security key.", g_gateway: "Model gateway", g_jwt: "Signed tokens for", g_tailscale: "Tailscale",
    g_seal: "Encryption keys", g_reads_svc: "Reads keys · {svc}", g_workers: "{n} Worker(s)"
  },
  ja: {
    may_write: "書き込み可", more: "詳細", signing: "passkey の署名を待っています", signing_hint: "Face ID、Touch ID またはセキュリティキーで確認してください。",
    g_gateway: "モデルゲートウェイ", g_jwt: "署名トークンの宛先", g_tailscale: "Tailscale",
    g_seal: "暗号化キー", g_reads_svc: "キーを読み取る · {svc}", g_workers: "Worker {n} 個"
  },
  zh: {
    may_write: "可写", more: "更多信息", signing: "等待 passkey 签名", signing_hint: "用 Face ID、Touch ID 或安全密钥确认。", g_gateway: "模型网关", g_jwt: "签名令牌用于", g_tailscale: "Tailscale",
    g_seal: "加密密钥", g_reads_svc: "读取 key · {svc}", g_workers: "{n} 个 Worker"
  }
};
