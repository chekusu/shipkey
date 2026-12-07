// GET {base}/: the approval page. Open the link a session or a notice gives (the check code is the URL fragment), see
// what the environment asks for, approve or reject with a passkey; approving shows the environment key once. "Grants"
// lists every grant (behind a passkey too) and revokes an environment. The page holds no session: every action is its
// own passkey assertion.

import { APPROVAL_CSS, APPROVAL_SCRIPT, APPROVAL_TEXT } from "./approval-ui";
import { i18nScript, PAGE_FOOTER, pageHead, topBar } from "./brand";

const TEXT = {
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
    th_env: "Environment", th_status: "Status", th_until: "Until", confirm_revoke: "Revoke every grant of {env} and its environment key?",
    cf_pending: "Cloudflare token pending", k_profile: "Profile", enrolled_env: "new, with your code",
    enroll_title: "A new environment", enroll_lead: "Make a one-time code for it. Its request then reaches you by mail and waits a day; it still needs your approval.",
    enroll_profile: "profile (optional)", enroll_make: "Make a code with passkey",
    enroll_done: "Enrolment code \u2014 shown only now, good for one request until {until}.",
    enroll_how: "Give it to the new environment: cloud-keys sends it with its first request as header x-cloud-enroll-code.",
    k_choices: "Also allow", choices_hint: "Tick what this environment may use. Your passkey signs exactly the ticked list; unticking takes one away. A change to one of them later stops only that one.",
    c_held: "holds it", c_changed: "changed since you allowed it", c_wanted: "the session asks for it",
    k_why: "Why", k_account: "Account", no_why: "The agent gave no reason. Ask it in the session before approving.",
    k_effect: "If you approve", k_id: "Request", k_worst: "Worst case", k_tier: "Risk", tech: "Technical details",
    tier_green: "read-only or easily undone", tier_yellow: "writes or spends within a limit", tier_red: "spends, publishes, cannot be undone or changes access",
    red_hint: "This one cannot be undone: open its technical details and read them before you can approve.",
    sheet_title: "Grant request", session_of: "{agent} session", hours_short: "{h} hours", k_renews: "Renews", renews: "for {d} days",
    k_asked_as: "Asked as", approve_short: "Approve", done_title_ok: "Approved", done_title_no: "Rejected", done_no: "{env} gets nothing.",
    choices_title: "Also allow"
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
    th_env: "环境", th_status: "状态", th_until: "到期", confirm_revoke: "吊销 {env} 的所有授权和它的环境密钥？",
    cf_pending: "Cloudflare token 待删除", k_profile: "权限档", enrolled_env: "新环境，带着你的登记码",
    enroll_title: "新环境", enroll_lead: "给它生成一个一次性登记码。它的申请会发邮件通知你，并保留一天；仍然要你批准。",
    enroll_profile: "权限档（可不填）", enroll_make: "用 passkey 生成登记码",
    enroll_done: "登记码，只显示这一次，{until} 前可用一次。",
    enroll_how: "交给新环境：cloud-keys 第一次申请时用 header x-cloud-enroll-code 带上它。",
    k_choices: "另外允许", choices_hint: "勾选这个环境可以用的权限。passkey 只签勾上的这一组；取消勾选就收回。以后其中一项改了，只停那一项。",
    c_held: "已有", c_changed: "批准后改过", c_wanted: "会话申请了",
    k_why: "申请理由", k_account: "账户", no_why: "Agent 没写申请理由。批准前可以在会话里问它。",
    k_effect: "批了会怎样", k_id: "申请编号", k_worst: "最坏情况", k_tier: "风险", tech: "技术细节",
    tier_green: "只读或容易撤回", tier_yellow: "有上限的写入或花费", tier_red: "花钱、对外、不可撤回或改权限",
    red_hint: "这一项不可撤回：先展开技术细节看完，才能批准。",
    sheet_title: "授权申请", session_of: "{agent} 云端会话", hours_short: "{h} 小时", k_renews: "续期", renews: "{d} 天内自动续期",
    k_asked_as: "申请的名称", approve_short: "批准", done_title_ok: "已批准", done_title_no: "已拒绝", done_no: "{env} 什么也拿不到。",
    choices_title: "另外允许"
  }
};

const TEXTS = {
  en: { ...APPROVAL_TEXT.en, ...TEXT.en },
  zh: { ...APPROVAL_TEXT.zh, ...TEXT.zh }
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
${topBar("label")}

<div class="tabs" role="tablist">
  <button id="tab-approve" role="tab" aria-selected="true" data-i18n="tab_approve"></button>
  <button id="tab-list" role="tab" aria-selected="false" data-i18n="tab_grants"></button>
</div>

<section id="approve">
  <div id="lookup">
    <p class="prompt">cloud-keys ensure</p>
    <h1 data-i18n="approve_title"></h1>
    <p class="lead" data-i18n="approve_lead"></p>
    <div class="card">
      <form id="find" class="row"><input id="code" autocomplete="off" spellcheck="false" placeholder="XXXX-XXXX" maxlength="12" aria-label="Check code"><button data-i18n="look_up"></button></form>
    </div>
  </div>

  <div id="request" class="sheet" hidden>
    <div class="sheet-head"><span id="mark"></span><span class="eyebrow"><b>SHIPKEY</b> · <span data-i18n="sheet_title"></span></span></div>
    <div id="body">
      <div class="who" id="who"></div>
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
        <p class="hint bad" id="redhint" data-i18n="red_hint" hidden></p>
        <p class="hint" data-i18n="approve_hint"></p>
      </div>
    </div>
    <div id="done"></div>
  </div>

  <div id="result"></div>
</section>

<section id="list" hidden>
  <p class="prompt">grants --all</p>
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
${i18nScript(TEXTS)}
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
const notice = (box, text, kind) => { box.replaceChildren(el("div", "notice " + (kind || ""), text)); };
const when = (iso) => iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "";
${APPROVAL_SCRIPT}

async function api(path, body) {
  const res = await fetch(CONFIG.base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || ("HTTP " + res.status));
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
const mark = signMark(24, false);
$("mark").append(mark.el);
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
  } catch (err) { notice($("result"), err.message, "bad"); }
};

async function act(action) {
  const code = $("code").value;
  busy = true;
  $("yes").disabled = $("no").disabled = true;
  $("result").replaceChildren();
  let sheet = null;
  try {
    // The ticked list goes with both steps: the passkey signs it.
    const capabilities = action === "approve" ? ticked() : undefined;
    const options = await api("/grants/" + current.id + "/" + action + "/options", { code, capabilities });
    mark.set("waiting");
    sheet = signing($("done"), $("body"));
    const done = await api("/grants/" + current.id + "/" + action, { code, capabilities, credential: await sign(options) });
    const ok = done.status === "approved" || done.status === "issued";
    mark.set(ok ? "done" : "still");
    const box = sheet.done(ok, t(ok ? "done_title_ok" : "done_title_no"), t(ok ? "done_ok" : "done_no", { env: current.env }));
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
      box.append(secret);
    }
  } catch (err) {
    mark.set("failed");
    if (sheet) sheet.failed();
    busy = false;
    $("no").disabled = false; gate();
    notice($("result"), err.message, "bad");
  }
}
langListeners.push(() => { if (current && !$("request").hidden && !$("body").hidden) render(); });
$("yes").onclick = () => act("approve");
$("no").onclick = () => act("reject");

const statusBadge = (s) => el("span", "badge " + ({ issued: "ok", approved: "ok", pending: "warn", revoked: "bad", rejected: "bad" }[s] || ""), status(s));

$("load").onclick = async () => {
  const box = $("grants");
  try {
    const options = await api("/admin/list/options");
    const data = await api("/admin/list", { credential: await sign(options) });
    $("load").hidden = true;
    const wrap = el("div", "table-wrap");
    const table = el("table");
    const head = table.insertRow(); for (const h of ["th_env", "th_status", "th_until", ""]) head.append(el("th", "", h ? t(h) : ""));
    for (const g of data.grants) {
      const tr = el("tr");
      const name = el("td"); name.append(el("div", "mono", g.env + (g.profile ? " \u00b7 " + g.profile : "")), el("div", "muted mono tiny", g.id));
      const status = el("td"); status.append(statusBadge(g.status));
      tr.append(name, status, el("td", "muted", when(g.expiresAt || g.renewUntil)));
      const td = el("td");
      if (g.status === "issued" || g.status === "approved") {
        const b = el("button", "danger small", t("revoke"));
        b.onclick = async () => {
          if (!confirm(t("confirm_revoke", { env: g.env }))) return;
          try {
            const options = await api("/grants/" + g.id + "/revoke/options");
            const done = await api("/grants/" + g.id + "/revoke", { credential: await sign(options) });
            b.replaceWith(statusBadge("revoked"));
            if (done.cloudflarePending && done.cloudflarePending.length) td.append(el("div", "muted", t("cf_pending")));
          } catch (err) { alert(err.message); }
        };
        td.append(b);
      }
      tr.append(td); table.append(tr);
    }
    wrap.append(table);
    const info = el("p", "hint mono");
    info.textContent = "manifest " + (data.manifestHash || "missing").slice(0, 12) + " · key " + (data.signingPublicKey ? data.signingPublicKey.slice(0, 12) + "…" : "missing")
      + " · cloudflare " + (data.cloudflare ? "on" : "off") + " · tailscale " + (data.tailscale ? "on" : "off") + " · seal " + (data.seal ? "on" : "off") + " · mail " + (data.mail ? "on" : "off");
    box.replaceChildren(wrap, info);
  } catch (err) { notice(box, err.message, "bad"); }
};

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
  } catch (err) { notice(box, err.message, "bad"); }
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
