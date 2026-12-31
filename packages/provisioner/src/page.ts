// The approval page: open the link from the notice (the check code is the URL fragment, never sent to the server
// except in the lookup), read the plan, approve or reject with a passkey. "Tokens" lists product tokens, with revoke.

import { i18nScript, PAGE_FOOTER, pageHead, pageTop, SHEET_HEAD } from "../../issuer/src/brand";

export const TEXT = {
  en: {
    label: "provisioner", tab_approve: "Approve", tab_tokens: "Tokens", approve_title: "Approve a product token",
    approve_lead: "Open the link from the notice, or type the check code of the request.", req_eyebrow: "product token request",
    k_writes: "Writes into", k_providers: "Providers", k_valid: "Valid for", k_audience: "Audience", k_asked_by: "Asked by", k_note: "Note",
    k_asked: "Asked", k_token: "Token", k_error: "Error", days: "{n} days",
    explain: "Approving signs a gateway token for exactly this plan and writes it into the Worker's secret. Nobody sees the token, and it replaces the one the Worker had.",
    tokens_title: "Product tokens", tokens_lead: "Every token this provisioner signed. Revoking stops it at the gateway within a couple of minutes.",
    show_tokens: "Show tokens with passkey", done_ok: "Done: the token is in {worker} as {secret}.", done_failed: "The token could not be written, and was revoked: {error}",
    done: "{product}: {status}.", th_product: "Product", th_target: "Writes into", th_until: "Until",
    confirm_revoke: "Revoke the token of {product}? Its Worker stops reaching the gateway.", no_tokens: "No product tokens yet.",
    k_ios: "iOS app", k_clerk: "Clerk native sign-in", clerk_on: " on the unified accounts instance", k_group: "TestFlight group", k_hayabuild: "Hayabuild", k_setup: "App Store setup", internal_all: "internal, all builds",
    every_merge: "TestFlight on every merge",
    explain_apple: "It also registers the bundle ID, creates the internal TestFlight group with the team's testers once the app record exists, and registers the app with Hayabuild. Each step only adds what is missing.",
    s_added: "added", s_present: "already there", s_waiting: "waiting", s_skipped: "not needed",
    k_backend: "TYO backend", k_zones: "Cloudflare zones", k_runner: "Deploy runner", k_copy: "Copies shared keys", k_workers: "Onto Workers", workers_note: " (every key as a Worker secret; what a Worker has stays)", k_generate: "Generates",
    k_oauth: "Clerk OAuth app", k_tenant: "Sandbank tenant", k_reason: "Reason", k_backend_run: "TYO run", k_containers: "Containers", containers_yes: "the deploy token also gets Workers Containers and Cloudchamber write",
    k_domain: "Registers domain", k_price: "Price", k_autorenew: "Auto-renew", k_domain_run: "Registration", renew_on: "on", renew_off: "off",
    d_registering: "registering", d_registered: "registered", d_failed: "failed", d_action_required: "needs you in the Cloudflare dashboard",
    explain_domain: "It also registers the domain above with Cloudflare Registrar. Approving charges the account's default payment method at once and cannot be refunded; if the price has gone up by then, nothing is bought.",
    explain_backend: "It also hands this exact backend plan to the TYO server, which checks your passkey signature itself and runs tyo-new-product-keys once: the Cloudflare deploy token, the key-store services, the Clerk OAuth application and the runner group above.",
    b_approved: "waiting for TYO", b_provisioned: "done", b_failed: "failed", b_refused: "refused by TYO",
    k_deploy: "Deploys from Hayabuild", k_deploy_prod: "Production", k_deploy_stage: "Stage", k_deploy_access: "Deploy access", k_deploy_secrets: "Generated secrets", k_deploy_d1: "Creates D1 databases", k_deploy_r2: "Creates R2 buckets", k_deploy_run: "Deploy setup",
    deploy_prod: "check \"deploy\" on main", deploy_stage: "check \"deploy-stage\" on stage", deploy_workers_only: "these Workers only", deploy_routes: "routes on", deploy_d1: "D1 (the whole account: Cloudflare grants it no narrower)", deploy_containers: "Containers (the whole account: Cloudflare grants it no narrower)", deploy_passkey: "each deploy waits for your passkey", deploy_random: "random values no one sees",
    explain_deploy: "It also creates the Workers that do not exist yet (a placeholder until the first deploy), gives them the secrets above as random values no one sees, and lets Hayabuild deploy them from the repository: each deploy asks for your passkey first.",
    k_email: "Brand email", k_email_icon: "Mail icon", k_email_ids: "Recognised by", k_email_run: "Email setup",
    explain_email: "It also registers the brand with the mail sender, so the product's account mail (sign-in codes, new-device notices) carries its own name, colour and logo.", explain_email_sending: "It also onboards the domain for Cloudflare Email Sending (adding only the DNS records it lacks), so that mail comes from the product's own domain.", k_email_accent: "Brand colour", shared_address: "shared address",
    pool_eyebrow: "key pool change", k_pool_change: "Change", k_pool_provider: "Provider", k_pool_origin: "Environment", k_pool_member: "Member",
    origin_prod: "production", origin_test: "test", op_add: "add a member", op_set: "change a member", op_remove: "remove a member", cleared: "(cleared)",
    explain_pool: "Approving signs the gateway's key pools with this change and writes them where the gateway reads them; it applies within about a minute. The member names a gateway secret: no key is shown or sent here. Production and test keys never share a pool."
  },
  zh: {
    label: "产品 token", tab_approve: "批准", tab_tokens: "Token 列表", approve_title: "批准产品 token",
    approve_lead: "打开通知邮件里的链接，或输入申请的核对码。", req_eyebrow: "产品 token 申请",
    k_writes: "写入", k_providers: "服务商", k_valid: "有效期", k_audience: "Audience", k_asked_by: "申请方", k_note: "备注",
    k_asked: "申请时间", k_token: "Token", k_error: "错误", days: "{n} 天",
    explain: "批准后，按这份计划签一个网关 token，直接写进这个 Worker 的 secret。没有人会看到这个 token，它会替换 Worker 原来的那个。",
    tokens_title: "产品 token", tokens_lead: "provisioner 签过的所有 token。吊销后几分钟内网关就不再接受。",
    show_tokens: "用 passkey 查看", done_ok: "完成：token 已写进 {worker} 的 {secret}。", done_failed: "token 没写进去，已自动吊销：{error}",
    done: "{product}：{status}。", th_product: "产品", th_target: "写入", th_until: "到期",
    confirm_revoke: "吊销 {product} 的 token？它的 Worker 会立刻用不了网关。", no_tokens: "还没有产品 token。",
    k_ios: "iOS App", k_clerk: "Clerk 原生登录", clerk_on: "，登记到统一账号实例", k_group: "TestFlight 组", k_hayabuild: "Hayabuild", k_setup: "App Store 准备", internal_all: "内部，全部构建",
    every_merge: "每次合并发 TestFlight",
    explain_apple: "同时登记 Bundle ID，App 记录建好后建内部 TestFlight 测试组并加入团队的测试员，再把 App 登记到 Hayabuild。每一步都只补缺的部分。",
    s_added: "已添加", s_present: "已存在", s_waiting: "等待中", s_skipped: "不需要",
    k_backend: "TYO 后端", k_zones: "Cloudflare 域名", k_runner: "部署 runner", k_copy: "复制共享 key", k_workers: "写进 Worker", workers_note: "（这些 key 都写成 Worker 的 secret，已有的不动）", k_generate: "生成",
    k_oauth: "Clerk OAuth 应用", k_tenant: "Sandbank 租户", k_reason: "理由", k_backend_run: "TYO 执行", k_containers: "容器", containers_yes: "部署 token 另加 Workers Containers 和 Cloudchamber 写权限",
    k_domain: "注册域名", k_price: "价格", k_autorenew: "自动续费", k_domain_run: "注册结果", renew_on: "开", renew_off: "关",
    d_registering: "注册中", d_registered: "已注册", d_failed: "失败", d_action_required: "需要你在 Cloudflare 控制台处理",
    explain_domain: "同时在 Cloudflare Registrar 注册上面这个域名。批准后立即从账户默认的付款方式扣款，不能退款；如果那时价格涨了，就什么都不买。",
    explain_backend: "同时把这份后端计划交给 TYO 服务器：它自己核对你的 passkey 签名，然后执行一次 tyo-new-product-keys，建上面列的 Cloudflare 部署 token、key store 服务、Clerk OAuth 应用和 runner 组。",
    b_approved: "等 TYO 执行", b_provisioned: "完成", b_failed: "失败", b_refused: "TYO 拒绝执行",
    k_deploy: "从 Hayabuild 部署", k_deploy_prod: "生产", k_deploy_stage: "预发", k_deploy_access: "部署权限", k_deploy_secrets: "生成的 secret", k_deploy_d1: "建 D1 数据库", k_deploy_r2: "建 R2 桶", k_deploy_run: "部署准备",
    deploy_prod: "main 上的 deploy 检查", deploy_stage: "stage 上的 deploy-stage 检查", deploy_workers_only: "只这些 Worker", deploy_routes: "路由：", deploy_d1: "D1（整个账户，Cloudflare 只能这样给）", deploy_containers: "容器（整个账户，Cloudflare 只能这样给）", deploy_passkey: "每次部署都要你的 passkey 批准", deploy_random: "随机值，谁都看不到",
    explain_deploy: "同时建好还不存在的 Worker（第一次部署前是占位），把上面的 secret 以谁都看不到的随机值写进去，并允许 Hayabuild 从这个仓库部署它们：每次部署先要你的 passkey 批准。",
    k_email: "品牌邮件", k_email_icon: "邮件图标", k_email_ids: "识别", k_email_run: "邮件准备",
    explain_email: "同时把品牌登记给发信服务：产品的账户邮件（验证码、新设备提醒）用它自己的名字、颜色和图标。", explain_email_sending: "并给这个域名开通 Cloudflare 发信（只补缺的 DNS 记录），邮件从产品自己的域名发出。", k_email_accent: "品牌色", shared_address: "统一地址",
    pool_eyebrow: "key 池变更", k_pool_change: "变更", k_pool_provider: "服务商", k_pool_origin: "环境", k_pool_member: "成员",
    origin_prod: "生产", origin_test: "测试", op_add: "加入成员", op_set: "修改成员", op_remove: "移除成员", cleared: "（清除）",
    explain_pool: "批准后，网关的 key 池会按这次变更重新签名，写到网关读取的位置，约一分钟内生效。成员只写网关 secret 的名字，这里不显示也不传任何 key。生产和测试的 key 不会放进同一个池。"
  }
};

export function approvalPage(options: { base: string; title: string }): string {
  const config = JSON.stringify(options).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
${pageHead("Product tokens")}
<style>.sheet { background: var(--surface); border: 1px solid var(--line); border-radius: 24px; padding: 1.25rem; margin: 0 0 1rem; } .eyebrow { color: var(--muted); font-size: 13px; margin: 0 0 .25rem; }</style>
</head>
<body>
<main>
${pageTop()}

<div class="tabs" role="tablist">
  <button id="tab-approve" role="tab" aria-selected="true" data-i18n="tab_approve"></button>
  <button id="tab-list" role="tab" aria-selected="false" data-i18n="tab_tokens"></button>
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
    <p class="eyebrow" id="eyebrow" data-i18n="req_eyebrow"></p>
    <p class="subject" id="product"></p>
    <dl class="kv" id="details"></dl>
    <div class="actions" id="buttons">
      <button id="yes" class="go" data-i18n="approve_passkey"></button>
      <button id="no" class="danger" data-i18n="reject"></button>
    </div>
    <p class="hint" id="explain" data-i18n="explain"></p>
  </div>

  <div id="result"></div>
</section>

<section id="list" hidden>
  <h1 data-i18n="tokens_title"></h1>
  <p class="lead" data-i18n="tokens_lead"></p>
  <div class="card">
    <button id="load" class="go" data-i18n="show_tokens"></button>
    <div id="tokens"></div>
  </div>
</section>
${PAGE_FOOTER}
</main>

<script>
const CONFIG = ${config};
${i18nScript(TEXT, "provisioner")}
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
// Errors come as a note at the top of the screen; other notices stay in their place.
const notice = (box, text, kind) => { if (kind === "bad") { toast(text, "bad"); return; } box.replaceChildren(el("div", "notice " + (kind || ""), text)); };
const when = (iso) => iso ? new Date(iso).toLocaleString(LANG === "zh" ? "zh-CN" : LANG, { dateStyle: "medium", timeStyle: "short" }) : "";
const KIND = { approved: "ok", pending: "warn", failed: "bad", rejected: "bad", lapsed: "", revoked: "bad", live: "ok" };
const badge = (s) => el("span", "badge " + (KIND[s] || ""), status(s));

async function api(path, body) {
  const res = await fetch(CONFIG.base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw apiError(res.status, data);
  return data;
}

async function withPasskey(body) {
  const pk = (await api("/actions/options", body)).publicKey;
  const credential = await navigator.credentials.get({ publicKey: {
    challenge: unb64(pk.challenge), rpId: pk.rpId, timeout: pk.timeout, userVerification: pk.userVerification,
    allowCredentials: pk.allowCredentials.map((c) => ({ type: c.type, id: unb64(c.id), transports: c.transports }))
  } });
  return api("/actions/act", { ...body, credential: {
    id: credential.id, rawId: b64(credential.rawId), type: credential.type,
    response: { clientDataJSON: b64(credential.response.clientDataJSON), authenticatorData: b64(credential.response.authenticatorData), signature: b64(credential.response.signature) }
  } });
}

function chips(items) { const box = el("div", "chips"); for (const i of items) box.append(el("span", "chip", i)); return box; }

function showPool(r) {
  const c = r.change;
  $("product").textContent = r.product;
  $("head-state").replaceChildren(badge(r.status));
  $("eyebrow").textContent = t("pool_eyebrow");
  const rows = [[t("k_pool_change"), t("op_" + c.op)]];
  if (c.op === "add") {
    rows.push([t("k_pool_provider"), c.provider], [t("k_pool_origin"), t("origin_" + c.origin)]);
    for (const [k, v] of Object.entries(c.member)) rows.push([k, el("span", "mono", String(v))]);
  } else {
    rows.push([t("k_pool_member"), el("span", "mono", c.member)]);
    if (c.op === "set") for (const [k, v] of Object.entries(c.fields)) rows.push([k, v === null || v === "" || v === false ? t("cleared") : el("span", "mono", String(v))]);
  }
  rows.push([t("k_asked_by"), r.requestedBy], [t("k_note"), r.note], [t("k_asked"), when(r.createdAt)], [t("k_error"), r.error]);
  const dl = $("details"); dl.replaceChildren();
  for (const [k, v] of rows) {
    if (v === null || v === undefined || v === "") continue;
    dl.append(el("dt", "", k));
    const dd = el("dd"); if (v instanceof Node) dd.append(v); else dd.textContent = String(v); dl.append(dd);
  }
  const pending = r.status === "pending";
  $("buttons").hidden = $("explain").hidden = !pending;
  $("explain").textContent = t("explain_pool");
  $("yes").disabled = $("no").disabled = false;
  $("lookup").hidden = true;
  $("request").hidden = false;
}
function show(r) {
  if (r.kind === "pool") return showPool(r);
  $("eyebrow").textContent = t("req_eyebrow");
  $("product").textContent = r.product;
  $("head-state").replaceChildren(badge(r.status));
  const tokenPart = r.providers.length > 0;
  const target = tokenPart ? el("span", "mono", r.worker + " → " + r.secretName) : null;
  const a = r.apple;
  const b = r.backend ? (typeof r.backend === "string" ? JSON.parse(r.backend) : r.backend) : null;
  const d = r.domain || null;
  const e = r.email || null;
  const dp = r.deploy || null;
  const deploySteps = r.deployRun && r.deployRun.steps ? Object.entries(r.deployRun.steps).map(([k, v]) => k + ": " + v) : null;
  const emailSteps = r.emailRun && r.emailRun.steps ? Object.entries(r.emailRun.steps).map(([k, v]) => k + ": " + (String(v).startsWith("error") ? v : t("s_" + v))) : null;
  const steps = r.appleSetup && r.appleSetup.steps ? Object.entries(r.appleSetup.steps).map(([k, v]) => k + ": " + (String(v).startsWith("error") ? v : t("s_" + v))) : null;
  const dl = $("details"); dl.replaceChildren();
  for (const [k, v] of [[t("k_writes"), target], [t("k_providers"), tokenPart ? chips(r.providers) : null], [t("k_valid"), tokenPart ? t("days", { n: r.days }) : null], [t("k_audience"), tokenPart ? r.audience : null],
      [t("k_ios"), a ? el("span", "mono", a.name + " · " + a.bundleId) : null], [t("k_group"), a ? a.group + " (" + t("internal_all") + ")" : null],
      [t("k_clerk"), a ? el("span", "mono", a.bundleId + (a.hayabuild ? " (" + a.hayabuild.teamId + ")" : "") + " + " + a.bundleId + "://callback" + t("clerk_on")) : null],
      [t("k_hayabuild"), a && a.hayabuild ? el("span", "mono", a.hayabuild.id + " ← " + a.hayabuild.repo + " · " + t("every_merge")) : null],
      [t("k_setup"), steps ? chips(steps) : null],
      [t("k_backend"), b ? el("span", "mono", "deploy." + b.product + (b.stage ? " + deploy." + b.product + "-stage" : "")) : null],
      [t("k_zones"), b && b.zones.length ? chips(b.zones) : null],
      [t("k_runner"), b && (b.repo || b.runner !== "gha-deploy") ? el("span", "mono", (b.repo || "-") + " → " + b.runner) : null],
      [t("k_containers"), b && b.containers ? t("containers_yes") : null],
      [t("k_copy"), b && b.copy.length ? chips(b.copy) : null],
      [t("k_generate"), b && b.generate.length ? chips(b.generate) : null],
      [t("k_workers"), b && b.workers && b.workers.length ? el("span", "mono", b.workers.join(", ") + t("workers_note")) : null],
      [t("k_oauth"), b && b.oauthRedirects.length ? el("span", "mono", (b.oauthName || b.product) + ": " + b.oauthRedirects.join(", ")) : null],
      [t("k_tenant"), b && b.sandbankCredit ? "$" + b.sandbankCredit : null],
      ["Cloudflare Stream", b && b.stream ? (b.streamWorkers.join(", ") || "token") : null],
      [t("k_reason"), b ? b.reason : null],
      [t("k_domain"), d ? el("span", "mono", d.name + " · " + d.years + (d.years === 1 ? " yr" : " yrs")) : null],
      [t("k_price"), d ? d.total + " " + d.currency + (d.years > 1 ? " (" + d.registrationCost + " + " + d.renewalCost + " × " + (d.years - 1) + ")" : "") : null],
      [t("k_autorenew"), d ? (d.autoRenew ? t("renew_on") + " · " + d.renewalCost + " " + d.currency : t("renew_off")) : null],
      [t("k_domain_run"), r.domainRun ? t("d_" + r.domainRun.state) + (r.domainRun.message ? " · " + r.domainRun.message : "") : null],
      [t("k_email"), e ? el("span", "mono", e.sending ? e.name + " <no-reply@" + e.domain + ">" : e.name + " (" + t("shared_address") + ")") : null],
      [t("k_email_accent"), e && e.accent ? el("span", "mono", e.accent) : null],
      [t("k_email_icon"), e && e.iconUrl ? el("span", "mono", e.iconUrl) : null],
      [t("k_email_ids"), e ? chips(e.domains.concat(e.clientIds)) : null],
      [t("k_email_run"), emailSteps ? chips(emailSteps) : null],
      [t("k_deploy"), dp ? el("span", "mono", dp.repo) : null],
      [t("k_deploy_prod"), dp ? el("span", "mono", dp.production + " · " + t("deploy_prod")) : null],
      [t("k_deploy_stage"), dp && dp.stage ? el("span", "mono", dp.stage + " · " + t("deploy_stage")) : null],
      [t("k_deploy_access"), dp ? [t("deploy_workers_only")].concat(dp.zones.length ? [t("deploy_routes") + " " + dp.zones.join(", ")] : [], dp.d1 ? [t("deploy_d1")] : [], dp.containers ? [t("deploy_containers")] : [], [t("deploy_passkey")]).join("; ") : null],
      [t("k_deploy_d1"), dp && dp.databases && dp.databases.length ? el("span", "mono", dp.databases.flatMap((n) => [n].concat(dp.stage ? [n + "-stage"] : [])).join(", ")) : null],
      [t("k_deploy_r2"), dp && dp.buckets && dp.buckets.length ? el("span", "mono", dp.buckets.flatMap((n) => [n].concat(dp.stage ? [n + "-stage"] : [])).join(", ")) : null],
      [t("k_deploy_secrets"), dp && dp.secrets.length ? el("span", "mono", dp.secrets.join(", ") + " (" + t("deploy_random") + ")") : null],
      [t("k_deploy_run"), deploySteps ? chips(deploySteps) : null],
      [t("k_backend_run"), r.backendRun ? t("b_" + r.backendRun.state) + (r.backendRun.message ? " · " + r.backendRun.message : "") : null],
      [t("k_asked_by"), r.requestedBy], [t("k_note"), r.note], [t("k_asked"), when(r.createdAt)], [t("k_token"), r.token ? el("span", "mono", r.token) : null], [t("k_error"), r.error]]) {
    if (v === null || v === undefined || v === "") continue;
    dl.append(el("dt", "", k));
    const dd = el("dd"); if (v instanceof Node) dd.append(v); else dd.textContent = String(v); dl.append(dd);
  }
  const pending = r.status === "pending";
  $("buttons").hidden = $("explain").hidden = !pending;
  $("explain").textContent = [tokenPart ? t("explain") : "", a ? t("explain_apple") : "", b ? t("explain_backend") : "", d ? t("explain_domain") : "", e ? t("explain_email") : "", e && e.sending ? t("explain_email_sending") : "", dp ? t("explain_deploy") : ""].filter(Boolean).join(" ");
  $("yes").disabled = $("no").disabled = false;
  $("lookup").hidden = true;
  $("request").hidden = false;
}

let code = "";
async function find(value) {
  $("result").replaceChildren(); $("request").hidden = true;
  try { code = value; show((await api("/approvals/find", { code })).request); } catch (err) { notice($("result"), errMessage(err), "bad"); }
}
langListeners.push(() => { if (code && !$("request").hidden) find(code); });
$("find").onsubmit = (event) => { event.preventDefault(); find($("code").value); };
for (const [id, action] of [["yes", "approve"], ["no", "reject"]]) {
  $(id).onclick = async () => {
    $("yes").disabled = $("no").disabled = true;
    try {
      const r = (await withPasskey({ action, code })).request;
      show(r);
      if (r.kind === "pool") notice($("result"), t("done", { product: r.product, status: status(r.status) }), r.status === "approved" ? "ok" : "");
      else if (r.status === "approved" && r.providers.length) notice($("result"), t("done_ok", { worker: r.worker, secret: r.secretName }), "ok");
      else if (r.status === "approved") notice($("result"), t("done", { product: r.product, status: status(r.status) }), "ok");
      else if (r.status === "failed") notice($("result"), t("done_failed", { error: r.error || "" }), "bad");
      else notice($("result"), t("done", { product: r.product, status: status(r.status) }));
    } catch (err) { $("yes").disabled = $("no").disabled = false; notice($("result"), errMessage(err), "bad"); }
  };
}

$("load").onclick = async () => {
  const box = $("tokens");
  try {
    const data = await withPasskey({ action: "list" });
    $("load").hidden = true;
    const wrap = el("div", "table-wrap");
    const table = el("table");
    const head = table.insertRow(); for (const h of ["th_product", "th_target", "th_until", ""]) head.append(el("th", "", h ? t(h) : ""));
    for (const tk of data.tokens) {
      const tr = table.insertRow();
      const name = el("td"); name.append(el("div", "", tk.product), el("div", "muted mono tiny", tk.gid));
      const target = el("td"); target.append(el("div", "mono tiny", tk.worker + " → " + tk.secretName), chips(tk.providers));
      tr.append(name, target, el("td", "muted", tk.revokedAt ? "" : when(tk.expiresAt)));
      const td = el("td"); tr.append(td);
      if (tk.revokedAt) td.append(badge("revoked"));
      else {
        const b = el("button", "danger small", t("revoke"));
        b.onclick = async () => {
          if (!confirm(t("confirm_revoke", { product: tk.product }))) return;
          try { await withPasskey({ action: "revoke", token: tk.gid }); b.replaceWith(badge("revoked")); } catch (err) { toast(errMessage(err), "bad"); }
        };
        td.append(b);
      }
    }
    wrap.append(table);
    box.replaceChildren(wrap);
    if (!data.tokens.length) box.append(el("p", "hint", t("no_tokens")));
  } catch (err) { notice(box, errMessage(err), "bad"); }
};

const tab = (which) => {
  $("approve").hidden = which !== "approve"; $("list").hidden = which !== "list";
  $("tab-approve").setAttribute("aria-selected", String(which === "approve"));
  $("tab-list").setAttribute("aria-selected", String(which === "list"));
};
$("tab-approve").onclick = () => tab("approve");
$("tab-list").onclick = () => tab("list");

const fromHash = decodeURIComponent(location.hash.slice(1));
if (fromHash) { history.replaceState(null, "", location.pathname); $("code").value = fromHash; find(fromHash); }
</script>
</body>
</html>`;
}
