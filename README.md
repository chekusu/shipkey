<div align="center">

<a href="https://shipkey.dev">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/logo/shipkey/shipkey-lockup-white.svg">
    <img src="brand/logo/shipkey/shipkey-lockup.svg" alt="shipkey" width="320">
  </picture>
</a>

### Your agents ask. You approve.

Keys for cloud coding agents, approved with Face ID.<br>
Agents call APIs through a gateway you run, with tokens that expire. The real keys never enter the sandbox.

<p>
  <a href="https://www.npmjs.com/package/shipkey"><img src="https://img.shields.io/npm/v/shipkey?style=flat-square&labelColor=0d0d0d&color=00ff41&label=npm" alt="npm"></a>
  <a href="https://www.npmjs.com/package/shipkey"><img src="https://img.shields.io/npm/dm/shipkey?style=flat-square&labelColor=0d0d0d&color=00ff41" alt="downloads"></a>
  <a href="https://github.com/chekusu/shipkey/stargazers"><img src="https://img.shields.io/github/stars/chekusu/shipkey?style=flat-square&labelColor=0d0d0d&color=00ff41&logo=github" alt="stars"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-00ff41?style=flat-square&labelColor=0d0d0d" alt="MIT"></a>
  <a href="https://shipkey.dev"><img src="https://img.shields.io/badge/shipkey.dev-website-00ff41?style=flat-square&labelColor=0d0d0d" alt="website"></a>
</p>

<p>
  <a href="https://shipkey.dev"><b>Website</b></a> ·
  <a href="#quick-start"><b>Quick start</b></a> ·
  <a href="docs/gateway.md"><b>Gateway</b></a> ·
  <a href="docs/cli.md"><b>CLI</b></a> ·
  <a href="https://github.com/chekusu/shipkey-agent-plugin"><b>Agent plugin</b></a> ·
  <a href="https://github.com/chekusu/shipkey-ios"><b>iOS app</b></a> ·
  <a href="https://apps.apple.com/app/id6842984376"><b>App Store</b></a>
</p>

<p><b>English</b> · <a href="README.zh.md">中文</a> · <a href="README.ja.md">日本語</a></p>

<a href="https://shipkey.dev"><img src=".github/assets/hero-en.jpg" alt="The shipkey gateway: each agent asks for what it needs, and you approve it with Face ID" width="100%"></a>

</div>

<br>

## What is shipkey?

Cloud coding agents (Claude Projects, Codex, Cursor, Gemini CLI) run in sandboxes you don't fully control, yet
they need model APIs, deploy tokens and package registries. Put a long-lived key in there and every prompt injection,
malicious dependency or shared log is a leaked key.

shipkey gives them something else: **a token that lasts hours, from a gateway you run, approved on your phone.**

| | |
|---|---|
| 🛡️ **Gateway** | Two Cloudflare Workers in your own account. The agent uses a short-lived grant token as its API key; the gateway checks it at the edge and swaps in the real key, which only lives in the Worker's secrets. Or one program on your own machine, inside your Tailscale tailnet ([shipkey node](packages/node/README.md)). |
| 💬 **Agents ask like a group chat** | Each agent says what it needs and why: which providers, which Cloudflare permissions, which keys, for how long. You see it as icons, with a pen on what it may write. |
| 🔑 **Face ID approval** | Every decision is a passkey signature over exactly that request. Nothing more can be approved with it. |
| 🚀 **Production waits for your yes** | CI holds no deploy secrets. A workflow proves itself with GitHub OIDC, waits for you to approve the commit, and gets a token for one Worker that expires in minutes. |
| 🗄️ **Keys stay in your vault** | 1Password, Bitwarden, or a key in your iPhone's Secure Enclave. The `shipkey` CLI moves the keys in your `.env` files into the vault and leaves only references on disk. |
| ⏱️ **Short-lived by design** | Tokens expire, renew for a few days, then ask again. One passkey action revokes an environment; the gateway refuses everything if it cannot read the revocation list. |

<a id="keys-for-cloud-agents-gateway-and-issuer"></a>

## How it works

```mermaid
sequenceDiagram
    autonumber
    participant A as Agent sandbox
    participant I as Your issuer
    participant P as You (phone)
    participant G as Your gateway
    participant M as Model API
    A->>I: Ask for a grant (what, why, how long)
    I-->>P: Approval request
    P->>I: Approve with Face ID (passkey signature)
    I-->>A: Grant token, valid for hours
    A->>G: API call, grant token as the API key
    G->>G: Check signature, expiry, provider, your rules
    G->>M: Same call, with the real key
    M-->>A: Response
```

The agent never sees a provider key. The gateway verifies tokens offline (Ed25519), so it adds only a few
milliseconds, and works for HTTP, streaming and WebSocket APIs. [More on the gateway and issuer →](docs/gateway.md)

## What an agent can ask for

Every item in a request is an icon and two or three words, the same in the app and on the approval page:

<img src=".github/assets/permissions-en.jpg" alt="Permission icons: model gateway providers, Cloudflare token permissions, capabilities and other credentials" width="100%">

## Quick start

<a id="self-hosting"></a>

**1. Deploy your issuer and gateway** (two Cloudflare Workers, in your own account):

```bash
git clone https://github.com/chekusu/shipkey && cd shipkey/packages/issuer
npx wrangler d1 create shipkey-issuer && npx wrangler d1 migrations apply shipkey-issuer --remote
openssl genpkey -algorithm ed25519 | npx wrangler secret put GRANT_SIGNING_KEY
npx wrangler deploy                      # then register your passkey at https://<issuer>/register
cd ../gateway && npx wrangler secret put OPENAI_API_KEY && npx wrangler deploy
```

Set the routes, your approvers and what a grant may give in each `wrangler.jsonc` first: the
[self-hosting guide](docs/gateway.md#self-hosting) walks through every setting.

**No Cloudflare?** Run both as one program on the machine you trust most, inside your
[Tailscale](https://tailscale.com) tailnet, with provider keys read from a 1Password vault (service account, read
only). Every other device and agent on the tailnet gets only short-lived tokens you approve:

```bash
git clone https://github.com/chekusu/shipkey && cd shipkey && bun install
bun packages/node/src/cli.ts init && bun packages/node/src/cli.ts serve
tailscale serve --bg --https=443 http://127.0.0.1:8787
bun packages/node/src/cli.ts invite      # scan with the shipkey app, or open on your phone: your approver
```

Being on the tailnet is not an approval: the first grant still needs your passkey. See
[shipkey node](packages/node/README.md).

**2. Give your coding agent the plugin:**

| Agent | Install |
|---|---|
| Claude Code | `/plugin marketplace add chekusu/shipkey-agent-plugin` then `/plugin install shipkey@shipkey` |
| Codex | `codex plugin marketplace add chekusu/shipkey-agent-plugin` then `codex plugin add shipkey@shipkey` |
| Gemini CLI | `gemini extensions install https://github.com/chekusu/shipkey-agent-plugin` |
| Cursor and others | see [shipkey-agent-plugin](https://github.com/chekusu/shipkey-agent-plugin) |

**3. Tell it your issuer and approve.** Say `/shipkey:gateway https://keys.example.com`. The agent shows a check code,
a link and a QR code; approve with your passkey, in the app or in the browser. From then on its SDKs call your gateway,
unchanged.

### On your own machine

The `shipkey` CLI gets keys out of plain-text `.env` files and into your vault:

```bash
curl -fsSL https://shipkey.dev/install.sh | bash   # or: npm i -g shipkey

shipkey scan                  # find every key this project uses (40+ providers recognised)
shipkey push --references     # move them into 1Password and leave op:// references on disk (Bitwarden: plain `push`, files stay as they are)
shipkey status                # what is missing, what is only on this disk, what is out of date
shipkey sync cloudflare       # send keys where they must live, such as your gateway's Worker secrets
```

`push`, `pull`, `set`, `sync`, `rotate` and the rest: [CLI reference →](docs/cli.md)

## The app

Approve from your pocket. The gateway is a group chat of your agents; your vaults sit side by side; every signature
plays a key turning in the lock.

<a href="https://github.com/chekusu/shipkey-ios"><img src=".github/assets/app-en.jpg" alt="The shipkey iOS app: agents ask, you see exactly what, sign with Face ID, production waits for your yes, keys stay in your vault" width="100%"></a>

<a href="https://apps.apple.com/app/id6842984376"><img src=".github/assets/app-store-en.svg" alt="Download on the App Store" height="48"></a>

The approval page in any browser does the same with a passkey from your password manager. The app's source is at
[chekusu/shipkey-ios](https://github.com/chekusu/shipkey-ios). An Android app is in [`apps/android`](apps/android/README.md);
build it yourself for now.

## Works with

| Cloud environment | Guide |
|---|---|
| Claude Projects | [shipkey.dev/agents/claude-code-on-the-web](https://shipkey.dev/agents/claude-code-on-the-web) |
| Codex cloud | [shipkey.dev/agents/codex-cloud](https://shipkey.dev/agents/codex-cloud) |
| Cursor Cloud Agents | [shipkey.dev/agents/cursor-cloud-agents](https://shipkey.dev/agents/cursor-cloud-agents) |
| Gemini CLI (in CI) | [shipkey.dev/agents/gemini-cli](https://shipkey.dev/agents/gemini-cli) |

Model gateway: OpenAI, Anthropic, Gemini, DeepSeek, xAI, OpenRouter, TrustedRouter, Ark, ElevenLabs, Fish Audio,
fal, RunPod, Browser Use, App Store Connect. Any SDK that takes a base URL works.

## Repository

| Path | What |
|---|---|
| [`src/`](src) | The `shipkey` CLI |
| [`packages/gateway`](packages/gateway/README.md) | The API gateway Worker |
| [`packages/issuer`](packages/issuer/README.md) | Grants, passkey approval, renewal, revocation, minted credentials |
| [`packages/provisioner`](packages/provisioner/README.md) | Optional: gateway tokens for your own products, after one approval |
| [`packages/demo`](packages/demo/README.md) | Optional: a demo issuer for trying the app |
| [`apps/android`](apps/android/README.md) | The approval app for Android |
| [`packages/core`](packages/core) | Shared code (`@shipkey/core`) |
| [`brand/`](brand/logo/shipkey/README.md) | Logo files and usage |

Related: [shipkey-agent-plugin](https://github.com/chekusu/shipkey-agent-plugin) ·
[shipkey-ios](https://github.com/chekusu/shipkey-ios) · [shipkey.dev](https://github.com/chekusu/shipkey.dev)

## Contributing

Issues and pull requests are welcome. To work on it:

```bash
bun install
(cd packages/core && bun run build)
bun test
```

Found a security problem? Please don't open a public issue; reach the maintainers privately through
[chekusu.com](https://chekusu.com).

## License

[MIT](LICENSE)

<br>

<div align="center">
  <sub>Made by <a href="https://chekusu.com"><b>Chekusu</b></a> · <a href="https://shipkey.dev">shipkey.dev</a></sub>
</div>
