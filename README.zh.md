<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/logo/shipkey/shipkey-lockup-white.svg">
    <img src="brand/logo/shipkey/shipkey-lockup.svg" alt="shipkey" width="300">
  </picture>
</p>

<p align="center">
  <a href="https://github.com/chekusu/shipkey/blob/main/README.md">English</a> | <strong>中文</strong> | <a href="https://github.com/chekusu/shipkey/blob/main/README.ja.md">日本語</a>
</p>

# shipkey

一条命令扫描、备份和同步项目中所有 API 密钥。支持 1Password 和 Bitwarden。

面向云端编码 agent，本仓库还提供 [gateway 与 issuer](#给云端-agent-的密钥gateway-与-issuer)：agent 用短期、经 passkey 批准的 token 调用模型 API，始终拿不到真实的 key。

## 为什么需要

- 换电脑时 `.env` 文件丢失
- 密钥散落在 GitHub、Cloudflare 和本地文件中
- 新成员花数小时收集 API 密钥
- 没人记得 Token 需要哪些权限

shipkey 解决所有这些问题。

## 快速开始

```bash
# 安装
curl -fsSL https://shipkey.dev/install.sh | bash

# 找出项目用到的 key，再把它们从 .env 搬进密码管理器
shipkey scan
shipkey push --references     # 存入保险库，磁盘上只留 op:// 引用，不留明文
shipkey status                # 缺什么、哪些只在本地磁盘上、哪些已经过期
```

> **为什么：** key 之所以留在本地 `.env` 里，是因为往密码管理器里一个一个加太麻烦。`shipkey push` 一次全部搬进去；加上 `--references` 再把明文从磁盘上拿掉，编码 agent 和误提交就读不到了。

### 通过 npm 安装

也可以作为项目 devDependency 安装，锁定每个项目的版本：

```bash
# npm
npm install -D shipkey

# bun
bun add -d shipkey
```

通过 `npx` / `bunx` 运行：

```bash
npx shipkey status
bunx shipkey pull
```

npm 包运行在 [Bun](https://bun.sh) 上（启动行是 `#!/usr/bin/env bun`），需要先装 Bun；独立二进制不需要。

或者在 `package.json` 中添加脚本：

```json
{
  "scripts": {
    "keys:status": "shipkey status",
    "keys:pull": "shipkey pull",
    "keys:push": "shipkey push"
  }
}
```

## 工作流程

```
shipkey scan     →  检测 .env 文件、工作流、wrangler 配置
                    生成包含 providers 和权限的 shipkey.json

shipkey push     →  把 .env 里的值搬进密码管理器
shipkey set      →  单独添加一个 key（输入或管道传入）

shipkey status   →  保险库缺什么、哪些只在本地磁盘上、
                    哪些同步目标还是旧值

shipkey sync     →  把 key 从保险库送到必须存放的地方
                    （Cloudflare Worker secrets，包括你的 shipkey 网关）

shipkey rotate   →  更换 key，保存，并同步到所有用到它的地方
```

CLI 是**运营者**的工具：它能读你的保险库，所以只在你自己的机器上运行，不进 agent 的沙箱。agent 和 CI 通过 [gateway 与 issuer](#给云端-agent-的密钥gateway-与-issuer) 拿短期凭证，而不是你的 key 的副本。

## 支持的后端

| 后端 | CLI | 读取 | 写入 | 列表 |
|------|-----|------|------|------|
| [1Password](https://1password.com/) | `op` | ✅ | ✅ | ✅ |
| [Bitwarden](https://bitwarden.com/) | `bw` | ✅ | ✅ | ✅ |

在 `shipkey.json` 中设置后端：

```json
{
  "backend": "bitwarden"
}
```

不指定时默认使用 `"1password"`（向后兼容）。

## 支持的 Provider

shipkey 会根据环境变量名自动识别 Provider，内置 40+ 个 Provider 及配置指引。

| 分类 | Provider | 环境变量模式 |
|------|----------|-------------|
| **AI** | OpenRouter | `OPENROUTER_*` |
| | OpenAI | `OPENAI_*` |
| | Anthropic | `ANTHROPIC_*`, `CLAUDE_API_*` |
| | Google AI | `GEMINI_*`, `GOOGLE_AI_*` |
| | Replicate | `REPLICATE_*` |
| | Hugging Face | `HUGGINGFACE_*`, `HF_*` |
| | fal.ai | `FAL_*` |
| | xAI | `XAI_*`, `GROK_*` |
| **支付** | Stripe | `STRIPE_*` |
| **认证** | Clerk | `CLERK_*` |
| | Auth0 | `AUTH0_*` |
| **社交 / OAuth** | GitHub | `GITHUB_*` |
| | Google | `GOOGLE_*`, `GCP_*` |
| | Discord | `DISCORD_*` |
| | Slack | `SLACK_*` |
| | Reddit | `REDDIT_*` |
| | Product Hunt | `PRODUCTHUNT_*`, `PH_*` |
| **通信** | Agora | `AGORA_*` |
| | Twilio | `TWILIO_*` |
| | SendGrid | `SENDGRID_*` |
| | Resend | `RESEND_*` |
| **数据库** | Supabase | `SUPABASE_*` |
| | Turso | `TURSO_*` |
| | Upstash | `UPSTASH_*` |
| | Neon | `NEON_*` |
| | ClickHouse | `CLICKHOUSE_*` |
| | Redis | `REDIS_*` |
| | Database | `DATABASE_*`, `DB_*` |
| **开发平台** | Expo | `EXPO_*` |
| | Daytona | `DAYTONA_*` |
| **基础设施** | Cloudflare | `CLOUDFLARE_*`, `R2_*` |
| | AWS | `AWS_*`, `EC2_*` |
| | Vercel | `VERCEL_*` |
| | Fly | `FLY_*` |
| | npm | `NPM_*` |
| | Sentry | `SENTRY_*` |
| **Web3** | Coinbase | `COINBASE_*` |
| | Alchemy | `ALCHEMY_*` |
| | WalletConnect | `WALLETCONNECT_*` |
| | Pimlico | `PIMLICO_*` |
| | Etherscan | `ETHERSCAN_*` |
| **CMS** | TinaCMS | `TINA_*` |
| | Notion | `NOTION_*` |
| **地图** | Mapbox | `MAPBOX_*` |
| | OpenWeather | `OPENWEATHER_*` |
| **分析** | Plausible | `PLAUSIBLE_*` |
| **表单** | Formspree | `FORMSPREE_*` |
| **安全** | Turnstile | `TURNSTILE_*` |
| **沙箱** | Sandbank | `SANDBANK_*`, `SANDBOX_*` |

未识别的变量会归入 **General** 分组。如需添加新 Provider，请 [提交 issue](https://github.com/chekusu/shipkey/issues)。

## 命令

### `shipkey status [dir]`

查看现状。只显示名字和状态，不显示任何值。

```bash
shipkey status                 # prod
shipkey status -e dev
shipkey status --json          # 给脚本用；有待处理的事项时退出码为 1
```

内容包括：
- 密码管理器的 CLI 和各同步目标的 CLI（`gh`、`wrangler`）是否就绪
- 配置里有、保险库里还没有的 key
- 本地 env 文件里**只在本机磁盘上**的 key，或与保险库不一致的 key
- 带有密钥值却被 git 跟踪、或没被 `.gitignore` 覆盖的 env 文件
- 每个同步目标：secret 是否存在，是否还是保险库里现在的值（保险库改过之后显示 **stale**）。shipkey 在 `~/.shipkey/synced.json` 里记下上次发送内容的加盐指纹；从别的机器同步的会显示“not known”。

### `shipkey set <FIELD> [dir]`

存入一个 key。值通过不回显的输入或管道传入，绝不作为命令行参数。

```bash
shipkey set STRIPE_SECRET_KEY              # 提示输入
pbpaste | shipkey set STRIPE_SECRET_KEY    # 或用管道
shipkey set MY_KEY --provider Custom -e dev
```

`shipkey.json` 里还没有的字段会被加进去。

> 浏览器向导 `shipkey setup` 已在 0.4.0 移除：它需要在保险库旁边开一个本地网页服务。`scan`、`push`、`set`、`status` 覆盖了它原来的功能。

### `shipkey scan [dir]`

扫描项目并生成 `shipkey.json`。

```bash
shipkey scan                   # 扫描并写入配置
shipkey scan --dry-run         # 预览，不写入文件
```

已有的 `shipkey.json` 会被更新而不是覆盖：vault、backend、`rotation`、手写的 targets 和每个字段所在的 provider 都保留，扫描到的新内容追加进去。

检测范围：
- `.env`、`.env.local`、`.env.example`、`.dev.vars`、`.envrc`
- GitHub Actions 工作流 secrets
- Wrangler bindings（KV、R2、D1、Queues、AI）
- `package.json` 依赖（AWS SDK、Supabase、Stripe 等）

自动推断每个服务商所需的权限。

### `shipkey push [dir]`

将本地环境变量推送到密码管理器。

```bash
shipkey push                   # 推送 prod 环境（默认）
shipkey push -e dev            # 推送 dev 环境
shipkey push --vault myteam    # 自定义保险库
shipkey push --references      # 然后把磁盘上的值换成 op:// 引用
```

加上 `--references`（1Password）后，env 文件里每个已推送的值会被替换成它的 `op://` 引用。用 `op run --env-file .env -- <命令>` 运行，命令照常拿到值，文件里不再有密钥。只有和刚存入的值相同的才会被替换，引用也不会被当成值再推回去。

### `shipkey pull [dir]`

从密码管理器拉取密钥并生成本地 env 文件。

> **对网关能代理的 key 来说是旧用法。** pull 下来的是长期有效、明文落盘的 key。模型和媒体 API 建议让 agent 和本地工具用短期令牌走[网关](#给云端-agent-的密钥gateway-与-issuer)。`pull` 留给网关代理不了的（数据库地址、webhook 密钥等），或者改用 `push --references` 加 `op run`。

```bash
shipkey pull                   # 拉取 prod 环境（默认）
shipkey pull -e dev            # 拉取 dev 环境
shipkey pull --no-envrc        # 跳过 .envrc 生成
shipkey pull --no-dev-vars     # 不动已有的 .dev.vars
```

`push`、`pull`、`list` 的项目名和 vault 取自 `shipkey.json`（`--project`、`--vault` 可覆盖；没有配置时用目录名和 `shipkey`）。`push -e <env>` 会跳过属于其他环境的文件，例如推送 `dev` 时跳过 `.env.production.local`。

按环境生成对应的本地文件：

| 环境 | 普通项目 | Cloudflare Workers |
|------|---------|-------------------|
| `dev` | `.env.development.local` | `.dev.vars` |
| `prod` | `.env.production.local` | `.dev.vars.production` |

此外还会生成：
- `.envrc` — 含 `op://` 引用（1Password）或直接值（Bitwarden），配合 direnv 使用。不是 shipkey 生成的 `.envrc` 不会被改动。

带密钥值的文件以 600 权限写入。根目录有 `wrangler.toml`、`wrangler.jsonc` 或 `wrangler.json` 的项目按 Cloudflare Workers 处理；其他项目只更新已有的 `.dev.vars`，不会新建。

### `shipkey sync [target] [dir]`

将密钥同步到外部平台。

```bash
shipkey sync                   # 同步所有目标
shipkey sync github            # 仅 GitHub Actions
shipkey sync cloudflare        # 仅 Cloudflare Workers
shipkey sync -e dev            # 同步 dev 环境的值（默认 prod）
```

目标位置可以写字段名列表（`["NPM_TOKEN"]`），也可以把目标处用的名字映射到某个字段或 `op://` 引用（`{ "CF_TOKEN": "CLOUDFLARE_API_TOKEN" }`）。

支持的目标：
- **Cloudflare Workers** — 通过 `wrangler secret put` 设置 secrets。网关的服务商 key 也是这样从保险库进入网关 Worker 的：把它们列在网关的名字下面。
- **GitHub Actions**（旧用法）— 通过 `gh secret set` 设置仓库 secrets。存进去的 secret 是长期副本；issuer 的 CI 规则可以让工作流不存 secret 就拿到短期凭证。只对 issuer 发不了的 secret 保留这种用法。

设置 `OP_SERVICE_ACCOUNT_TOKEN`（1Password 服务账号）后，shipkey 不需要桌面 App，可在服务器上无人值守运行。服务账号只授权该机器需要的保险库；不要把它放进 AI agent 的容器。

### `shipkey list [dir]`

列出密码管理器中存储的所有密钥。

```bash
shipkey list                   # 当前项目
shipkey list --all             # 所有项目
shipkey list -e prod           # 按环境过滤
```

## 配置

`shipkey.json` 由 `shipkey scan` 自动生成，也可以手动编辑。

```json
{
  "project": "my-app",
  "vault": "shipkey",
  "backend": "1password",
  "providers": {
    "Cloudflare": {
      "fields": ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]
    },
    "Stripe": {
      "fields": ["STRIPE_SECRET_KEY"]
    }
  },
  "targets": {
    "github": {
      "owner/repo": ["CLOUDFLARE_API_TOKEN", "STRIPE_SECRET_KEY"]
    }
  }
}
```

## 存储结构

### 1Password

密钥以条目形式存储在保险库中，按 Section 组织：

```
op://{vault}/{provider}/{project}-{env}/{FIELD}
```

示例：

```
op://shipkey/Cloudflare/my-app-prod/CLOUDFLARE_API_TOKEN
op://shipkey/Stripe/my-app-dev/STRIPE_SECRET_KEY
```

### Bitwarden

密钥以安全笔记形式存储在文件夹中，使用自定义隐藏字段：

```
文件夹: {vault}
  条目: {provider}（安全笔记）
    字段: {project}-{env}.{FIELD}（隐藏类型）
```

示例：

```
文件夹: shipkey
  条目: Cloudflare
    字段: my-app-prod.CLOUDFLARE_API_TOKEN = sk-xxx
  条目: Stripe
    字段: my-app-dev.STRIPE_SECRET_KEY = sk-xxx
```

## 给云端 agent 的密钥：gateway 与 issuer

云端编码 agent（Claude Code on the web、Codex、Cursor 后台 agent 等）运行在你无法完全掌控的沙箱里，却需要模型
API、包仓库和部署令牌。把长期有效的 key 放进这些环境，意味着每一次提示注入或日志泄露都是一次密钥泄露。本仓库里
的两个 Cloudflare Worker 解决这个问题。两者都由你部署在自己的 Cloudflare 账户里；shipkey 项目不替任何人运行它们。

| 包 | 作用 |
|---|---|
| [`packages/gateway`](packages/gateway/README.md) | API 网关。agent 把短期的 **grant token** 当作 "API key" 使用；网关校验后换成真实的 key，真实的 key 只存在于 Worker 的 secrets 里。 |
| [`packages/issuer`](packages/issuer/README.md) | 在所有者用 **passkey** 批准环境之后签发这些 grant token，负责续期和吊销，还能铸造其他短期凭据（Cloudflare API token、R2 凭据、Tailscale auth key、JWT）。 |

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

### 自托管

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

### Agent 插件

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

## 环境要求

- [Bun](https://bun.sh) 运行时
- 以下密码管理器 CLI 之一：
  - [1Password CLI](https://developer.1password.com/docs/cli/) (`op`)
    ```bash
    brew install --cask 1password-cli
    ```
  - [Bitwarden CLI](https://bitwarden.com/help/cli/) (`bw`)
    ```bash
    npm install -g @bitwarden/cli
    ```
- [GitHub CLI](https://cli.github.com/) (`gh`) — 用于同步到 GitHub Actions
- [Wrangler](https://developers.cloudflare.com/workers/wrangler/) — 用于同步到 Cloudflare Workers

## 许可证

MIT
