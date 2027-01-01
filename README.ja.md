<div align="center">

<a href="https://shipkey.dev">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/logo/shipkey/shipkey-lockup-white.svg">
    <img src="brand/logo/shipkey/shipkey-lockup.svg" alt="shipkey" width="320">
  </picture>
</a>

### エージェントが申請、あなたが承認。

クラウドのコーディングエージェントのための鍵を、Face ID で承認。<br>
エージェントはあなたが動かすゲートウェイ経由で、期限付きトークンを使って API を呼びます。本物のキーはサンドボックスに入りません。

<p>
  <a href="https://www.npmjs.com/package/shipkey"><img src="https://img.shields.io/npm/v/shipkey?style=flat-square&labelColor=0d0d0d&color=00ff41&label=npm" alt="npm"></a>
  <a href="https://www.npmjs.com/package/shipkey"><img src="https://img.shields.io/npm/dm/shipkey?style=flat-square&labelColor=0d0d0d&color=00ff41" alt="downloads"></a>
  <a href="https://github.com/chekusu/shipkey/stargazers"><img src="https://img.shields.io/github/stars/chekusu/shipkey?style=flat-square&labelColor=0d0d0d&color=00ff41&logo=github" alt="stars"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-00ff41?style=flat-square&labelColor=0d0d0d" alt="MIT"></a>
  <a href="https://shipkey.dev"><img src="https://img.shields.io/badge/shipkey.dev-website-00ff41?style=flat-square&labelColor=0d0d0d" alt="website"></a>
</p>

<p>
  <a href="https://shipkey.dev/ja"><b>Web サイト</b></a> ·
  <a href="#クイックスタート"><b>クイックスタート</b></a> ·
  <a href="docs/ja/gateway.md"><b>ゲートウェイ</b></a> ·
  <a href="docs/ja/cli.md"><b>CLI</b></a> ·
  <a href="https://github.com/chekusu/shipkey-agent-plugin"><b>エージェント用プラグイン</b></a> ·
  <a href="https://github.com/chekusu/shipkey-ios"><b>iOS アプリ</b></a> ·
  <a href="https://apps.apple.com/app/id6842984376"><b>App Store</b></a>
</p>

<p><a href="README.md">English</a> · <a href="README.zh.md">中文</a> · <b>日本語</b></p>

<a href="https://shipkey.dev"><img src=".github/assets/hero-ja.jpg" alt="shipkey ゲートウェイ：エージェントが必要なものを伝え、あなたが Face ID で承認" width="100%"></a>

</div>

<br>

## shipkey とは

クラウドのコーディングエージェント（Claude Projects、Codex、Cursor、Gemini CLI）は、あなたが完全には管理できないサンドボックスで動きながら、モデル API やデプロイトークン、プライベートパッケージを必要とします。
長期有効なキーを置けば、プロンプトインジェクションも悪意ある依存も共有されたログも、すべてキーの漏洩になります。

shipkey が渡すのは別のものです：**あなたが動かすゲートウェイから、スマホで承認した、数時間だけ有効なトークン。**

| | |
|---|---|
| 🛡️ **ゲートウェイ** | あなたのアカウントに置く 2 つの Cloudflare Workers。エージェントは短命な grant token を API キーとして使い、ゲートウェイがエッジで検証して本物のキーに差し替えます。本物のキーは Worker の secrets にしかありません。 |
| 💬 **グループチャットのように申請** | エージェントは何を、なぜ必要かを伝えます：どのプロバイダ、どの Cloudflare 権限、どのキーを、いつまで。アイコンで表示され、書き込み可にはペンが付きます。 |
| 🔑 **Face ID で承認** | 決定はすべて、その申請そのものへのパスキー署名。ほかのものの承認には使えません。 |
| 🚀 **本番デプロイはあなたの承認待ち** | CI にデプロイ用シークレットは置きません。ワークフローは GitHub OIDC で身元を示し、あなたがコミットを承認するのを待って、Worker 1 つにだけ使える数分のトークンを受け取ります。 |
| 🗄️ **キーは自分の保管庫に** | 1Password、Bitwarden、または iPhone の Secure Enclave の鍵。`shipkey` CLI が `.env` のキーを保管庫に移し、ディスクには参照だけを残します。 |
| ⏱️ **短命が前提** | トークンは期限切れになり、数日は自動更新、その後また確認します。パスキー操作ひとつで環境を失効でき、失効リストが読めないときゲートウェイはすべて拒否します。 |

<a id="keys-for-cloud-agents-gateway-and-issuer"></a>

## 仕組み

```mermaid
sequenceDiagram
    autonumber
    participant A as エージェントのサンドボックス
    participant I as あなたの issuer
    participant P as あなた（スマホ）
    participant G as あなたのゲートウェイ
    participant M as モデル API
    A->>I: 権限を申請（何を、なぜ、いつまで）
    I-->>P: 承認リクエスト
    P->>I: Face ID で承認（パスキー署名）
    I-->>A: grant token（数時間有効）
    A->>G: API 呼び出し（トークンを API キーとして）
    G->>G: 署名・期限・プロバイダ・ルールを確認
    G->>M: 同じリクエストを本物のキーで
    M-->>A: レスポンス
```

エージェントはプロバイダのキーを一度も見ません。ゲートウェイはトークンをオフラインで検証（Ed25519）するので数ミリ秒しか増えず、HTTP、ストリーミング、WebSocket の API に使えます。[ゲートウェイと issuer の詳細 →](docs/ja/gateway.md)

## エージェントが申請できるもの

申請の各項目は「アイコン + 短い言葉」。アプリでも承認ページでも同じです：

<img src=".github/assets/permissions-ja.jpg" alt="権限アイコン：モデルゲートウェイ、Cloudflare トークン、機能、その他の認証情報" width="100%">

## クイックスタート

<a id="self-hosting"></a>

**1. issuer とゲートウェイをデプロイ**（2 つの Cloudflare Workers を自分のアカウントに）：

```bash
git clone https://github.com/chekusu/shipkey && cd shipkey/packages/issuer
npx wrangler d1 create shipkey-issuer && npx wrangler d1 migrations apply shipkey-issuer --remote
openssl genpkey -algorithm ed25519 | npx wrangler secret put GRANT_SIGNING_KEY
npx wrangler deploy                      # その後 https://<issuer>/register でパスキーを登録
cd ../gateway && npx wrangler secret put OPENAI_API_KEY && npx wrangler deploy
```

先にそれぞれの `wrangler.jsonc` でルート、承認者、grant で渡すものを設定します。[セルフホストガイド](docs/ja/gateway.md#セルフホスト)にすべての設定があります。

**Cloudflare を使わない場合**：両方を一つのプログラムにまとめ、いちばん信頼できるマシンで [Tailscale](https://tailscale.com) の tailnet 内に置くこともできます。プロバイダーのキーは 1Password の保管庫から読み込みます（サービスアカウント、読み取り専用）。tailnet 上のほかのデバイスやエージェントは、あなたが承認した短命なトークンだけを受け取ります：

```bash
git clone https://github.com/chekusu/shipkey && cd shipkey && bun install
bun packages/node/src/cli.ts init && bun packages/node/src/cli.ts serve
tailscale serve --bg --https=443 http://127.0.0.1:8787
bun packages/node/src/cli.ts invite      # shipkey アプリでスキャン、またはスマホで開く：承認者になる
```

tailnet にいることは承認ではありません。最初の申請には今までどおりパスキーでの承認が要ります。詳しくは [shipkey node](packages/node/README.md)。

**2. コーディングエージェントにプラグインを入れる：**

| エージェント | インストール |
|---|---|
| Claude Code | `/plugin marketplace add chekusu/shipkey-agent-plugin` のあと `/plugin install shipkey@shipkey` |
| Codex | `codex plugin marketplace add chekusu/shipkey-agent-plugin` のあと `codex plugin add shipkey@shipkey` |
| Gemini CLI | `gemini extensions install https://github.com/chekusu/shipkey-agent-plugin` |
| Cursor ほか | 参照： [shipkey-agent-plugin](https://github.com/chekusu/shipkey-agent-plugin) |

**3. issuer のアドレスを伝えて承認。** `/shipkey:gateway https://keys.example.com` と伝えると、エージェントが確認コード、リンク、QR コードを表示します。アプリかブラウザでパスキーで承認すれば、以後 SDK はコードを変えずにゲートウェイを通ります。

### 自分のパソコンで

`shipkey` CLI はキーを平文の `.env` から保管庫に移します：

```bash
curl -fsSL https://shipkey.dev/install.sh | bash   # または：npm i -g shipkey

shipkey scan                  # プロジェクトで使うキーをすべて検出（40 以上のプロバイダ）
shipkey push --references     # 1Password に移し、ディスクには op:// 参照だけ（Bitwarden は `push`、ファイルはそのまま）
shipkey status                # 足りないもの、このディスクだけにあるもの、古いもの
shipkey sync cloudflare       # キーを必要な場所へ（ゲートウェイの Worker secrets など）
```

`push`、`pull`、`set`、`sync`、`rotate` などすべて：[CLI リファレンス →](docs/ja/cli.md)

## アプリ

承認はポケットの中で。ゲートウェイはエージェントのグループチャット、保管庫は横に並び、署名のたびに鍵が錠前で回ります。

<a href="https://github.com/chekusu/shipkey-ios"><img src=".github/assets/app-ja.jpg" alt="shipkey iOS アプリ：エージェントが申請、内容がひと目でわかる、Face ID で署名、本番はあなたの承認待ち、キーは自分の保管庫に" width="100%"></a>

<a href="https://apps.apple.com/app/id6842984376"><img src=".github/assets/app-store-ja.svg" alt="App Store からダウンロード" height="48"></a>

アプリがなくても、どのブラウザでも承認ページからパスワードマネージャーのパスキーで承認できます。アプリのソースは [chekusu/shipkey-ios](https://github.com/chekusu/shipkey-ios) にあります。Android アプリは [`apps/android`](apps/android/README.md) にあり、今のところ自分でビルドします。

## 対応環境

| クラウド環境 | ガイド |
|---|---|
| Claude Projects | [shipkey.dev/ja/agents/claude-code-on-the-web](https://shipkey.dev/ja/agents/claude-code-on-the-web) |
| Codex クラウド | [shipkey.dev/ja/agents/codex-cloud](https://shipkey.dev/ja/agents/codex-cloud) |
| Cursor Cloud Agents | [shipkey.dev/ja/agents/cursor-cloud-agents](https://shipkey.dev/ja/agents/cursor-cloud-agents) |
| Gemini CLI（CI 上） | [shipkey.dev/ja/agents/gemini-cli](https://shipkey.dev/ja/agents/gemini-cli) |

モデルゲートウェイ：OpenAI、Anthropic、Gemini、DeepSeek、xAI、OpenRouter、TrustedRouter、Ark、ElevenLabs、Fish Audio、fal、RunPod、Browser Use、App Store Connect。base URL を設定できる SDK ならどれでも使えます。

## リポジトリ構成

| パス | 内容 |
|---|---|
| [`src/`](src) | `shipkey` CLI |
| [`packages/gateway`](packages/gateway/README.md) | API ゲートウェイの Worker |
| [`packages/issuer`](packages/issuer/README.md) | grant、パスキー承認、更新、失効、認証情報の発行 |
| [`packages/provisioner`](packages/provisioner/README.md) | 任意：一度の承認で自分のプロダクトにゲートウェイトークンを |
| [`packages/demo`](packages/demo/README.md) | 任意：アプリを試すためのデモ issuer |
| [`apps/android`](apps/android/README.md) | Android 版の承認アプリ |
| [`packages/core`](packages/core) | 共有コード（`@shipkey/core`） |
| [`brand/`](brand/logo/shipkey/README.md) | ロゴファイルと使い方 |

関連： [shipkey-agent-plugin](https://github.com/chekusu/shipkey-agent-plugin) ·
[shipkey-ios](https://github.com/chekusu/shipkey-ios) · [shipkey.dev](https://github.com/chekusu/shipkey.dev)

## コントリビュート

issue と PR を歓迎します。開発するには：

```bash
bun install
(cd packages/core && bun run build)
bun test
```

セキュリティの問題を見つけたら、公開 issue ではなく [chekusu.com](https://chekusu.com) からメンテナーに非公開で連絡してください。

## ライセンス

[MIT](LICENSE)

<br>

<div align="center">
  <sub>Made by <a href="https://chekusu.com"><b>Chekusu</b></a> · <a href="https://shipkey.dev">shipkey.dev</a></sub>
</div>
