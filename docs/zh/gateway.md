# Gateway 与 issuer

云端编码 agent（Claude Projects、Codex、Cursor 后台 agent 等）运行在你无法完全掌控的沙箱里，却需要模型
API、包仓库和部署令牌。把长期有效的 key 放进这些环境，意味着每一次提示注入或日志泄露都是一次密钥泄露。本仓库里
的两个 Cloudflare Worker 解决这个问题。两者都由你部署在自己的 Cloudflare 账户里；shipkey 项目不替任何人运行它们。

| 包 | 作用 |
|---|---|
| [`packages/gateway`](../../packages/gateway/README.md) | API 网关。agent 把短期的 **grant token** 当作 "API key" 使用；网关校验后换成真实的 key，真实的 key 只存在于 Worker 的 secrets 里。 |
| [`packages/issuer`](../../packages/issuer/README.md) | 在所有者用 **passkey** 批准环境之后签发这些 grant token，负责续期和吊销，还能铸造其他短期凭据（Cloudflare API token、R2 凭据、Tailscale auth key、JWT）。 |
| [`packages/node`](../../packages/node/README.md) | 可选。把 issuer 和网关合成一个程序，跑在你自己的机器上，只在你的 Tailscale tailnet 内可访问；服务商的 key 从 1Password 读取。不需要 Cloudflare 账户。 |

```
                 ┌────────────── issuer ──────────────┐
 环境 (agent) ──▶│ POST /grants      → 核对码          │◀── 所有者：输入核对码，
       │         │ GET  /grants/<id> → grant token、  │    用 passkey 批准
       │         │                     gateway token  │
       │         │ GET  /revoked     → 已吊销的 id ───┼──┐
       │         └────────────────────────────────────┘  │ 每分钟读取一次
       │                                                 ▼
       └──（把 gateway token 当作 SDK 的 API key）──▶ gateway ──（真实 key）──▶ provider
```

- **agent → gateway → provider。** agent 把 SDK 的 base URL 指向 `https://<gateway>/<provider>`，把 gateway token
  当作 key。网关离线校验 token 的 Ed25519 签名（不需要回访 issuer），检查过期时间、audience 和 provider 列表，应用
  部署方配置的 allow/deny 规则，去掉 agent 发来的所有凭据，再带上真实的 key 转发请求。key 不会进入沙箱。
- **签发。** 环境向 issuer 申请 grant 并打印核对码。所有者打开审批页面，输入核对码，用 passkey 批准（WebAuthn，
  要求用户验证）。签名覆盖这一次请求以及 **manifest**（每个 grant 给什么）的哈希，因此不能用来批准别的东西。凭据
  有效期以小时计；一次批准可在几天内自动续期，之后需要重新批准。
- **吊销。** 一次 passkey 操作即可结束某个环境的全部 grant、等待中的请求和环境 key。issuer 公布已吊销的 grant id；
  网关每分钟重新读取列表，约两分钟内拒绝它们。如果网关连续 15 分钟读不到列表，就拒绝所有请求（失败关闭）。
- **CI 不存密钥。** issuer 的路线图包含 GitHub Actions：workflow 出示它的 OIDC token，换取仅限于该仓库、ref 和
  workflow 文件的凭据。当前状态见 issuer 的 README。

## 自托管

两种方式。**部署在 Cloudflare 上**（见下文）：Worker 在离每个 agent 最近的边缘节点运行，key 存为 Worker secrets。
**部署在你自己的机器上**（[`packages/node`](../../packages/node/README.md)）：一个程序，跑在你的 Tailscale tailnet 里，
key 从 1Password 保险库读进内存，吊销立即生效；代价是要有一台机器一直开着，agent 也要加入 tailnet。在 tailnet 里不等于
被批准：第一次申请仍然要你用 passkey 批准。

你需要一个 Cloudflare 账户、[Wrangler](https://developers.cloudflare.com/workers/wrangler/) 和一台带 passkey 的
设备。部署配置（路由、manifest、审批人）放在你自己的私有仓库里；本仓库不包含任何人的域名或服务。

1. **Issuer。** 复制 `packages/issuer/wrangler.jsonc`，设置路由、`RP_ID` 和 `ISSUER_URL`，然后创建数据库和签名密钥：

   ```bash
   npx wrangler d1 create shipkey-issuer
   npx wrangler d1 migrations apply shipkey-issuer --remote
   openssl genpkey -algorithm ed25519 | npx wrangler secret put GRANT_SIGNING_KEY
   npx wrangler deploy
   ```

2. **审批人。** 打开 `https://<issuer>/register`，创建 passkey，把页面显示的 JSON 加入 `APPROVERS`，再部署一次。
   添加审批人始终是一次需要你审查的配置变更。
3. **Manifest。** 设置 `GRANT_MANIFEST`：token 有效期、续期窗口、网关的 provider，以及 grant 可以读取的值或铸造的
   凭据。之后修改它会让每个环境重新申请批准。
4. **Gateway。** 复制 `packages/gateway/wrangler.jsonc`，设置路由、`GRANT_PUBLIC_KEYS`（`https://<issuer>/jwks.json`
   里的 `x`）、`REVOCATION_URL`（`https://<issuer>/revoked`）、`GRANT_AUDIENCE`（issuer 的 `GATEWAY_AUDIENCE`）和
   `PROVIDERS`；用 `npx wrangler secret put OPENAI_API_KEY` 写入各 provider 的 key，然后部署。provider 的 key 只给
   agent 所需的最小权限。
5. **Agent。** 在环境里：`POST https://<issuer>/grants`，把核对码给所有者看，用 `GET /grants/<id>` 领取 grant，然后
   把 SDK 的 base URL 设为网关、API key 设为 gateway token。

两个 README 列出了全部配置项、token 格式和已知限制（例如：已建立的 WebSocket 不会被再次检查；已发出的 JWT 在过期
前无法收回）。

## Agent 插件

[插件](https://github.com/chekusu/shipkey-agent-plugin)让 coding agent 用上你自己的部署：向 issuer 申请授权，把核对码、审批链接和二维码给你（链接在手机上会打开
[shipkey App](https://github.com/chekusu/shipkey-ios)），等你用 passkey 批准后，通过你的 gateway 运行它的命令。部署在等
「Waiting for a passkey approval」时，它也会把链接交给你。真实的 key 始终不进 agent 的环境。

```
/plugin install shipkey --marketplace chekusu/shipkey-agent-plugin   # Claude Code 2.1.275 及以上
/plugin marketplace add chekusu/shipkey-agent-plugin                 # 旧版本：再执行 /plugin install shipkey@shipkey
codex plugin marketplace add chekusu/shipkey-agent-plugin            # Codex：再执行 codex plugin add shipkey@shipkey
gemini extensions install https://github.com/chekusu/shipkey-agent-plugin  # Gemini CLI
```

装好后把 issuer 的地址告诉 agent。其他 agent 可以直接运行脚本：
`node plugins/shipkey/skills/shipkey/shipkey-agent.mjs --help` (https://github.com/chekusu/shipkey-agent-plugin)。
