# shipkey CLI 参考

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
| | TrustedRouter | `TRUSTEDROUTER_*` |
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

> **对网关能代理的 key 来说是旧用法。** pull 下来的是长期有效、明文落盘的 key。模型和媒体 API 建议让 agent 和本地工具用短期令牌走[网关](gateway.md)。`pull` 留给网关代理不了的（数据库地址、webhook 密钥等），或者改用 `push --references` 加 `op run`。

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
