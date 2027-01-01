<div align="center">

<a href="https://shipkey.dev">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/logo/shipkey/shipkey-lockup-white.svg">
    <img src="brand/logo/shipkey/shipkey-lockup.svg" alt="shipkey" width="320">
  </picture>
</a>

### Agent 来申请，你来批准。

给云端编程 Agent 的密钥，用 Face ID 批准。<br>
Agent 经你自己部署的网关调用 API，拿到的是会过期的令牌，真实密钥永远不进沙箱。

<p>
  <a href="https://www.npmjs.com/package/shipkey"><img src="https://img.shields.io/npm/v/shipkey?style=flat-square&labelColor=0d0d0d&color=00ff41&label=npm" alt="npm"></a>
  <a href="https://www.npmjs.com/package/shipkey"><img src="https://img.shields.io/npm/dm/shipkey?style=flat-square&labelColor=0d0d0d&color=00ff41" alt="downloads"></a>
  <a href="https://github.com/chekusu/shipkey/stargazers"><img src="https://img.shields.io/github/stars/chekusu/shipkey?style=flat-square&labelColor=0d0d0d&color=00ff41&logo=github" alt="stars"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-00ff41?style=flat-square&labelColor=0d0d0d" alt="MIT"></a>
  <a href="https://shipkey.dev"><img src="https://img.shields.io/badge/shipkey.dev-website-00ff41?style=flat-square&labelColor=0d0d0d" alt="website"></a>
</p>

<p>
  <a href="https://shipkey.dev/zh"><b>官网</b></a> ·
  <a href="#快速开始"><b>快速开始</b></a> ·
  <a href="docs/zh/gateway.md"><b>网关</b></a> ·
  <a href="docs/zh/cli.md"><b>CLI</b></a> ·
  <a href="https://github.com/chekusu/shipkey-agent-plugin"><b>Agent 插件</b></a> ·
  <a href="https://github.com/chekusu/shipkey-ios"><b>iOS App</b></a> ·
  <a href="https://apps.apple.com/app/id6842984376"><b>App Store</b></a>
</p>

<p><a href="README.md">English</a> · <b>中文</b> · <a href="README.ja.md">日本語</a></p>

<a href="https://shipkey.dev"><img src=".github/assets/hero-zh.jpg" alt="shipkey 网关：每个 Agent 说清要什么，你用 Face ID 批准" width="100%"></a>

</div>

<br>

## shipkey 是什么？

云端编程 Agent（Claude Projects、Codex、Cursor、Gemini CLI）跑在你无法完全掌控的沙箱里，却需要模型 API、部署令牌和私有包。
把长期有效的 key 放进去，任何一次提示注入、恶意依赖或被分享出去的日志，都等于泄露了 key。

shipkey 给它们的是另一样东西：**一枚只管几小时的令牌，来自你自己部署的网关，在手机上批准。**

| | |
|---|---|
| 🛡️ **网关** | 部署在你自己账号里的两个 Cloudflare Workers。Agent 把短期授权令牌当作 API key 用，网关在边缘节点检查后换上真实密钥；真实密钥只存在 Worker 的 secrets 里。 |
| 💬 **像群聊一样申请** | 每个 Agent 说清要什么、为什么：哪些服务商、哪些 Cloudflare 权限、哪些 key、用多久。你看到的是图标，可写的带一支笔。 |
| 🔑 **Face ID 批准** | 每个决定都是一次 passkey 签名，签的正是这一份申请，不能拿去批准别的。 |
| 🚀 **上生产，先等你点头** | CI 里不存部署密钥。工作流用 GitHub OIDC 证明身份，等你批准这次提交，拿到一个只能部署一个 Worker、几分钟就失效的令牌。 |
| 🗄️ **key 留在你的密钥库** | 1Password、Bitwarden，或者 iPhone Secure Enclave 里的密钥。`shipkey` CLI 把 `.env` 里的 key 搬进密钥库，磁盘上只留引用。 |
| ⏱️ **天生短期** | 令牌会过期，几天内自动续期，之后再问你。一次 passkey 操作就能吊销一个环境；网关读不到吊销列表时拒绝所有请求。 |

<a id="keys-for-cloud-agents-gateway-and-issuer"></a>

## 工作原理

```mermaid
sequenceDiagram
    autonumber
    participant A as Agent 沙箱
    participant I as 你的 issuer
    participant P as 你（手机）
    participant G as 你的网关
    participant M as 模型 API
    A->>I: 申请授权（要什么、为什么、多久）
    I-->>P: 审批请求
    P->>I: 用 Face ID 批准（passkey 签名）
    I-->>A: 授权令牌，几小时有效
    A->>G: 调 API，令牌当作 API key
    G->>G: 检查签名、有效期、服务商、你的规则
    G->>M: 同一个请求，换上真实密钥
    M-->>A: 响应
```

Agent 始终看不到服务商的 key。网关离线验证令牌（Ed25519），只多几毫秒，HTTP、流式和 WebSocket API 都能用。[网关与 issuer 详解 →](docs/zh/gateway.md)

## Agent 能申请什么

申请里的每一项都是「图标 + 两三个字」，App 和审批页上一模一样：

<img src=".github/assets/permissions-zh.jpg" alt="权限图标：模型网关、Cloudflare 令牌、能力和其他凭据" width="100%">

## 快速开始

<a id="self-hosting"></a>

**1. 部署 issuer 和网关**（两个 Cloudflare Workers，部署在你自己的账号里）：

```bash
git clone https://github.com/chekusu/shipkey && cd shipkey/packages/issuer
npx wrangler d1 create shipkey-issuer && npx wrangler d1 migrations apply shipkey-issuer --remote
openssl genpkey -algorithm ed25519 | npx wrangler secret put GRANT_SIGNING_KEY
npx wrangler deploy                      # 然后在 https://<issuer>/register 登记你的 passkey
cd ../gateway && npx wrangler secret put OPENAI_API_KEY && npx wrangler deploy
```

先在各自的 `wrangler.jsonc` 里设好路由、批准人和授权能给什么：[自托管指南](docs/zh/gateway.md#自托管)逐项说明。

**不用 Cloudflare？** 也可以把两者合成一个程序，跑在你最信任的那台机器上，放在你的 [Tailscale](https://tailscale.com) tailnet 里，服务商的 key 从 1Password 保险库读取（服务账户，只读）。tailnet 里的其他设备和 agent 只拿到你批准的短期 token：

```bash
git clone https://github.com/chekusu/shipkey && cd shipkey && bun install
bun packages/node/src/cli.ts init && bun packages/node/src/cli.ts serve
tailscale serve --bg --https=443 http://127.0.0.1:8787
bun packages/node/src/cli.ts invite      # 用 shipkey App 扫码，或在手机上打开：成为批准人
```

在 tailnet 里不等于被批准：第一次申请仍然要你用 passkey 批准。详见 [shipkey node](packages/node/README.md)。

**2. 给编程 Agent 装上插件：**

| Agent | 安装 |
|---|---|
| Claude Code | `/plugin marketplace add chekusu/shipkey-agent-plugin` 然后 `/plugin install shipkey@shipkey` |
| Codex | `codex plugin marketplace add chekusu/shipkey-agent-plugin` 然后 `codex plugin add shipkey@shipkey` |
| Gemini CLI | `gemini extensions install https://github.com/chekusu/shipkey-agent-plugin` |
| Cursor 及其他 | 见 [shipkey-agent-plugin](https://github.com/chekusu/shipkey-agent-plugin) |

**3. 告诉它 issuer 地址，然后批准。** 说 `/shipkey:gateway https://keys.example.com`。Agent 会显示核对码、链接和二维码，用 passkey 在 App 或浏览器里批准。之后它的 SDK 都走你的网关，代码不用改。

### 在你自己的电脑上

`shipkey` CLI 把 key 从明文 `.env` 搬进你的密钥库：

```bash
curl -fsSL https://shipkey.dev/install.sh | bash   # 或者：npm i -g shipkey

shipkey scan                  # 找出项目用到的每一把 key（识别 40 多家服务商）
shipkey push --references     # 搬进 1Password，磁盘上只留 op:// 引用（Bitwarden 用 `push`，本地文件不变）
shipkey status                # 缺什么、哪些只在本机、哪些过期了
shipkey sync cloudflare       # 把 key 送到该去的地方，比如网关 Worker 的 secrets
```

`push`、`pull`、`set`、`sync`、`rotate` 等全部命令：[CLI 参考 →](docs/zh/cli.md)

## App

在口袋里完成批准。网关是你的 Agent 群聊，密钥库平铺并列，每次签名都是一把钥匙在锁里转动。

<a href="https://github.com/chekusu/shipkey-ios"><img src=".github/assets/app-zh.jpg" alt="shipkey iOS App：Agent 来申请，看清要什么，用 Face ID 签名，上生产先等你点头，key 留在你的密钥库" width="100%"></a>

<a href="https://apps.apple.com/app/id6842984376"><img src=".github/assets/app-store-zh.svg" alt="在 App Store 下载" height="48"></a>

没有 App 也行：任何浏览器里的审批页都能用密码管理器里的 passkey 批准。App 源码在 [chekusu/shipkey-ios](https://github.com/chekusu/shipkey-ios)。安卓 App 在 [`apps/android`](apps/android/README.md)，目前需要自己构建。

## 支持的环境

| 云环境 | 指南 |
|---|---|
| Claude Projects | [shipkey.dev/zh/agents/claude-code-on-the-web](https://shipkey.dev/zh/agents/claude-code-on-the-web) |
| Codex 云端 | [shipkey.dev/zh/agents/codex-cloud](https://shipkey.dev/zh/agents/codex-cloud) |
| Cursor Cloud Agents | [shipkey.dev/zh/agents/cursor-cloud-agents](https://shipkey.dev/zh/agents/cursor-cloud-agents) |
| Gemini CLI（CI 里） | [shipkey.dev/zh/agents/gemini-cli](https://shipkey.dev/zh/agents/gemini-cli) |

模型网关：OpenAI、Anthropic、Gemini、DeepSeek、xAI、OpenRouter、TrustedRouter、火山方舟、ElevenLabs、Fish Audio、fal、RunPod、Browser Use、App Store Connect。任何能设置 base URL 的 SDK 都能用。

## 仓库结构

| 路径 | 内容 |
|---|---|
| [`src/`](src) | `shipkey` CLI |
| [`packages/gateway`](packages/gateway/README.md) | API 网关 Worker |
| [`packages/issuer`](packages/issuer/README.md) | 授权、passkey 审批、续期、吊销、签发凭据 |
| [`packages/provisioner`](packages/provisioner/README.md) | 可选：批准一次，给你自己的产品发网关令牌 |
| [`packages/demo`](packages/demo/README.md) | 可选：用来试用 App 的演示 issuer |
| [`apps/android`](apps/android/README.md) | 审批 App 安卓版 |
| [`packages/core`](packages/core) | 共享代码（`@shipkey/core`） |
| [`brand/`](brand/logo/shipkey/README.md) | Logo 文件和用法 |

相关仓库： [shipkey-agent-plugin](https://github.com/chekusu/shipkey-agent-plugin) ·
[shipkey-ios](https://github.com/chekusu/shipkey-ios) · [shipkey.dev](https://github.com/chekusu/shipkey.dev)

## 参与贡献

欢迎提 issue 和 PR。本地开发：

```bash
bun install
(cd packages/core && bun run build)
bun test
```

发现安全问题？请不要公开提 issue，通过 [chekusu.com](https://chekusu.com) 私下联系维护者。

## 许可证

[MIT](LICENSE)

<br>

<div align="center">
  <sub>由 <a href="https://chekusu.com"><b>Chekusu</b></a> 出品 · <a href="https://shipkey.dev">shipkey.dev</a></sub>
</div>
