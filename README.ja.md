<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/logo/shipkey/shipkey-lockup-white.svg">
    <img src="brand/logo/shipkey/shipkey-lockup.svg" alt="shipkey" width="300">
  </picture>
</p>

<p align="center">
  <a href="https://github.com/chekusu/shipkey/blob/main/README.md">English</a> | <a href="https://github.com/chekusu/shipkey/blob/main/README.zh.md">中文</a> | <strong>日本語</strong>
</p>

# shipkey

たった1つのコマンドで、プロジェクトのすべての API キーをスキャン・バックアップ・同期。1Password & Bitwarden 対応。

クラウド上のコーディングエージェント向けに、このリポジトリには [gateway と issuer](#クラウドエージェント向けの鍵gateway-と-issuer) もあります。エージェントはパスキーで承認された短命なトークンでモデル API を呼び出し、本物のキーを持つことはありません。

## なぜ必要か

- マシンを変えると `.env` ファイルが失われる
- シークレットが GitHub、Cloudflare、ローカルファイルに散在
- 新メンバーが API キーの収集に何時間も費やす
- トークンに必要な権限を誰も覚えていない

shipkey がすべて解決します。

## クイックスタート

```bash
# インストール
curl -fsSL https://shipkey.dev/install.sh | bash

# プロジェクトが使うキーを見つけ、.env からパスワードマネージャーへ移す
shipkey scan
shipkey push --references     # 保管庫に保存し、ディスクには値の代わりに op:// 参照を残す
shipkey status                # 足りないもの、このディスクにしかないもの、古くなったもの
```

> **なぜ：** キーがローカルの `.env` に残るのは、パスワードマネージャーに一つずつ追加するのが面倒だからです。`shipkey push` は全部を一度に移します。`--references` を付けると平文もディスクから消え、コーディングエージェントや誤コミットから読めなくなります。

### npm でインストール

プロジェクトの devDependency としてインストールし、バージョンを固定することもできます：

```bash
# npm
npm install -D shipkey

# bun
bun add -d shipkey
```

`npx` / `bunx` で実行：

```bash
npx shipkey status
bunx shipkey pull
```

npm パッケージは [Bun](https://bun.sh) で動きます（起動行は `#!/usr/bin/env bun`）。Bun のインストールが必要です。スタンドアロンバイナリには不要です。

または `package.json` にスクリプトを追加：

```json
{
  "scripts": {
    "keys:status": "shipkey status",
    "keys:pull": "shipkey pull",
    "keys:push": "shipkey push"
  }
}
```

## 仕組み

```
shipkey scan     →  .env ファイル、ワークフロー、wrangler 設定を検出
                    providers と権限を含む shipkey.json を生成

shipkey push     →  .env の値をパスワードマネージャーへ移す
shipkey set      →  キーを一つ追加（入力またはパイプ）

shipkey status   →  保管庫に足りないもの、このディスクにしかないもの、
                    古い値のままの同期先

shipkey sync     →  保管庫から、キーが置かれるべき場所へ送る
                    （Cloudflare Worker secrets。shipkey ゲートウェイを含む）

shipkey rotate   →  キーを入れ替え、保存し、使われている場所すべてに同期
```

CLI は**運用者**の道具です。保管庫を読めるので、自分のマシンでだけ動かし、エージェントのサンドボックスには入れません。エージェントと CI は、キーの写しではなく [gateway と issuer](#クラウドエージェント向けの鍵gateway-と-issuer) から短命な認証情報を受け取ります。

## 対応バックエンド

| バックエンド | CLI | 読取 | 書込 | 一覧 |
|-------------|-----|------|------|------|
| [1Password](https://1password.com/) | `op` | ✅ | ✅ | ✅ |
| [Bitwarden](https://bitwarden.com/) | `bw` | ✅ | ✅ | ✅ |

`shipkey.json` でバックエンドを設定：

```json
{
  "backend": "bitwarden"
}
```

省略時のデフォルトは `"1password"` です（後方互換）。

## 対応プロバイダー

shipkeyは環境変数名からプロバイダーを自動検出します。40以上のプロバイダーにセットアップガイド付きで対応しています。

| カテゴリ | プロバイダー | 環境変数パターン |
|----------|-------------|-----------------|
| **AI** | OpenRouter | `OPENROUTER_*` |
| | OpenAI | `OPENAI_*` |
| | Anthropic | `ANTHROPIC_*`, `CLAUDE_API_*` |
| | Google AI | `GEMINI_*`, `GOOGLE_AI_*` |
| | Replicate | `REPLICATE_*` |
| | Hugging Face | `HUGGINGFACE_*`, `HF_*` |
| | fal.ai | `FAL_*` |
| | xAI | `XAI_*`, `GROK_*` |
| **決済** | Stripe | `STRIPE_*` |
| **認証** | Clerk | `CLERK_*` |
| | Auth0 | `AUTH0_*` |
| **ソーシャル / OAuth** | GitHub | `GITHUB_*` |
| | Google | `GOOGLE_*`, `GCP_*` |
| | Discord | `DISCORD_*` |
| | Slack | `SLACK_*` |
| | Reddit | `REDDIT_*` |
| | Product Hunt | `PRODUCTHUNT_*`, `PH_*` |
| **通信** | Agora | `AGORA_*` |
| | Twilio | `TWILIO_*` |
| | SendGrid | `SENDGRID_*` |
| | Resend | `RESEND_*` |
| **データベース** | Supabase | `SUPABASE_*` |
| | Turso | `TURSO_*` |
| | Upstash | `UPSTASH_*` |
| | Neon | `NEON_*` |
| | ClickHouse | `CLICKHOUSE_*` |
| | Redis | `REDIS_*` |
| | Database | `DATABASE_*`, `DB_*` |
| **開発プラットフォーム** | Expo | `EXPO_*` |
| | Daytona | `DAYTONA_*` |
| **インフラ** | Cloudflare | `CLOUDFLARE_*`, `R2_*` |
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
| **地図** | Mapbox | `MAPBOX_*` |
| | OpenWeather | `OPENWEATHER_*` |
| **アナリティクス** | Plausible | `PLAUSIBLE_*` |
| **フォーム** | Formspree | `FORMSPREE_*` |
| **セキュリティ** | Turnstile | `TURNSTILE_*` |
| **サンドボックス** | Sandbank | `SANDBANK_*`, `SANDBOX_*` |

認識されない変数は **General** グループに分類されます。新しいプロバイダーの追加は [issue](https://github.com/chekusu/shipkey/issues) でリクエストできます。

## コマンド

### `shipkey status [dir]`

現状を表示します。名前と状態だけで、値は出しません。

```bash
shipkey status                 # prod
shipkey status -e dev
shipkey status --json          # スクリプト用。対応が必要なとき終了コード 1
```

表示するもの：
- パスワードマネージャーの CLI と各同期先の CLI（`gh`、`wrangler`）が使えるか
- 設定にあって保管庫にまだないキー
- ローカルの env ファイルにあって**このディスクにしかない**キー、保管庫と値が違うキー
- 値を含むのに git に追跡されている、または `.gitignore` に入っていない env ファイル
- 同期先ごと：シークレットがあるか、保管庫の現在の値のままか（保管庫が変わると **stale**）。shipkey は最後に送った値のソルト付き指紋を `~/.shipkey/synced.json` に覚えています。別のマシンから同期したものは「not known」と表示されます。

### `shipkey set <FIELD> [dir]`

キーを一つ保存します。値はエコーなしの入力かパイプで渡し、コマンドライン引数にはしません。

```bash
shipkey set STRIPE_SECRET_KEY              # 入力を求める
pbpaste | shipkey set STRIPE_SECRET_KEY    # またはパイプ
shipkey set MY_KEY --provider Custom -e dev
```

`shipkey.json` にまだないフィールドは追加されます。

> ブラウザウィザード `shipkey setup` は 0.4.0 で削除しました。保管庫の隣にローカルのウェブサーバーを立てる必要があったためです。`scan`、`push`、`set`、`status` が同じ役割を果たします。

### `shipkey scan [dir]`

プロジェクトをスキャンして `shipkey.json` を生成。

```bash
shipkey scan                   # スキャンして設定を書き出し
shipkey scan --dry-run         # プレビューのみ（書き込みなし）
```

既存の `shipkey.json` は置き換えずに更新します。vault、backend、`rotation`、手書きの targets、各フィールドが属する provider はそのまま残り、スキャンで見つかったものが追加されます。

検出対象：
- `.env`、`.env.local`、`.env.example`、`.dev.vars`、`.envrc`
- GitHub Actions ワークフローの secrets
- Wrangler バインディング（KV、R2、D1、Queues、AI）
- `package.json` の依存関係（AWS SDK、Supabase、Stripe など）

プロバイダごとに必要な権限を自動推論。

### `shipkey push [dir]`

ローカルの環境変数をパスワードマネージャーにプッシュ。

```bash
shipkey push                   # prod 環境をプッシュ（デフォルト）
shipkey push -e dev            # dev 環境をプッシュ
shipkey push --vault myteam    # カスタム保管庫
shipkey push --references      # その後ディスク上の値を op:// 参照に置き換える
```

`--references`（1Password）を付けると、push した値は env ファイルの中で `op://` 参照に置き換わります。`op run --env-file .env -- <コマンド>` で実行すればコマンドは値を受け取り、ファイルにシークレットは残りません。保存した値と同じものだけを置き換え、参照が値として push し直されることはありません。

### `shipkey pull [dir]`

パスワードマネージャーからシークレットを取得してローカル env ファイルを生成。

> **ゲートウェイが扱えるキーには旧方式です。** pull したキーは、ディスク上の平文で長命なシークレットです。モデルやメディアの API は、エージェントやローカルのツールから短命なトークンで[ゲートウェイ](#クラウドエージェント向けの鍵gateway-と-issuer)経由で呼んでください。`pull` はゲートウェイが扱えないもの（データベース URL、webhook シークレットなど）に使うか、`push --references` と `op run` に切り替えてください。

```bash
shipkey pull                   # prod 環境を取得（デフォルト）
shipkey pull -e dev            # dev 環境を取得
shipkey pull --no-envrc        # .envrc の生成をスキップ
shipkey pull --no-dev-vars     # 既存の .dev.vars に触れない
```

`push`、`pull`、`list` のプロジェクト名と vault は `shipkey.json` から取ります（`--project`、`--vault` で上書き可。設定がなければディレクトリ名と `shipkey`）。`push -e <env>` は別の環境用のファイルを飛ばします（`dev` を push するときの `.env.production.local` など）。

環境別にローカルファイルを生成：

| 環境 | 通常プロジェクト | Cloudflare Workers |
|------|-----------------|-------------------|
| `dev` | `.env.development.local` | `.dev.vars` |
| `prod` | `.env.production.local` | `.dev.vars.production` |

その他：
- `.envrc` — `op://` 参照付き（1Password）または直接値（Bitwarden）、direnv 用。shipkey が生成したものではない `.envrc` は変更しません。

値を含むファイルはモード 600 で書き込みます。ルートに `wrangler.toml`、`wrangler.jsonc`、`wrangler.json` のいずれかがあるプロジェクトを Cloudflare Workers として扱います。それ以外では既存の `.dev.vars` を更新するだけで、新規作成はしません。

### `shipkey sync [target] [dir]`

シークレットを外部プラットフォームに同期。

```bash
shipkey sync                   # すべてのターゲットに同期
shipkey sync github            # GitHub Actions のみ
shipkey sync cloudflare        # Cloudflare Workers のみ
shipkey sync -e dev            # dev 環境の値を同期（既定は prod）
```

同期先にはフィールド名のリスト（`["NPM_TOKEN"]`）か、同期先で使う名前からフィールドまたは `op://` 参照への対応（`{ "CF_TOKEN": "CLOUDFLARE_API_TOKEN" }`）を書けます。

対応ターゲット：
- **Cloudflare Workers** — `wrangler secret put` でシークレットを設定。ゲートウェイのプロバイダーキーも、ゲートウェイの名前の下に並べればこの方法で保管庫から Worker に入ります。
- **GitHub Actions**（旧方式）— `gh secret set` でリポジトリシークレットを設定。保存したシークレットは長命な写しです。issuer の CI ルールなら、保存なしでワークフローに短命な認証情報を渡せます。issuer が発行できないものにだけ使ってください。

### `shipkey list [dir]`

パスワードマネージャーに保存されたすべてのシークレットを一覧表示。

```bash
shipkey list                   # 現在のプロジェクト
shipkey list --all             # すべてのプロジェクト
shipkey list -e prod           # 環境でフィルタ
```

## 設定

`shipkey.json` は `shipkey scan` で自動生成されます。手動編集も可能です。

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

## ストレージ構造

### 1Password

シークレットは保管庫内のアイテムとして、セクションで整理されます：

```
op://{vault}/{provider}/{project}-{env}/{FIELD}
```

例：

```
op://shipkey/Cloudflare/my-app-prod/CLOUDFLARE_API_TOKEN
op://shipkey/Stripe/my-app-dev/STRIPE_SECRET_KEY
```

### Bitwarden

シークレットはフォルダ内のセキュアノートとして、カスタム非表示フィールドで保存されます：

```
フォルダ: {vault}
  アイテム: {provider}（セキュアノート）
    フィールド: {project}-{env}.{FIELD}（非表示タイプ）
```

例：

```
フォルダ: shipkey
  アイテム: Cloudflare
    フィールド: my-app-prod.CLOUDFLARE_API_TOKEN = sk-xxx
  アイテム: Stripe
    フィールド: my-app-dev.STRIPE_SECRET_KEY = sk-xxx
```

## クラウドエージェント向けの鍵：gateway と issuer

クラウド上のコーディングエージェント（Claude Code on the web、Codex、Cursor のバックグラウンドエージェントなど）は、
完全には管理できないサンドボックスで動きながら、モデル API、パッケージレジストリ、デプロイ用トークンを必要とします。
長期間有効なキーをそうした環境に置けば、プロンプトインジェクションやログの漏洩がそのままキーの漏洩になります。
このリポジトリの 2 つの Cloudflare Worker がこの問題を解決します。どちらも自分の Cloudflare アカウントにデプロイ
するもので、shipkey プロジェクトが誰かのために運用することはありません。

| パッケージ | 役割 |
|---|---|
| [`packages/gateway`](packages/gateway/README.md) | API ゲートウェイ。エージェントは短命な **grant token** を「API キー」として使い、ゲートウェイが検証して本物のキーに差し替えます。本物のキーは Worker の secrets にしか存在しません。 |
| [`packages/issuer`](packages/issuer/README.md) | 所有者が **パスキー** で環境を承認した後に grant token を署名・更新・失効させます。ほかの短命な認証情報（Cloudflare API トークン、R2 認証情報、Tailscale auth key、JWT）も発行できます。 |

```
                 ┌────────────── issuer ──────────────┐
 環境 (agent) ──▶│ POST /grants      → 確認コード      │◀── 所有者：コードを入力し、
       │         │ GET  /grants/<id> → grant token、  │    パスキーで承認
       │         │                     gateway token  │
       │         │ GET  /revoked     → 失効した id ───┼──┐
       │         └────────────────────────────────────┘  │ 1 分ごとに読み込み
       │                                                 ▼
       └──（gateway token を SDK の API キーとして）──▶ gateway ──（本物のキー）──▶ provider
```

- **agent → gateway → provider。** エージェントは SDK の base URL を `https://<gateway>/<provider>` に向け、
  gateway token をキーとして使います。ゲートウェイはトークンの Ed25519 署名をオフラインで検証し（issuer への
  問い合わせなし）、有効期限・audience・provider の一覧を確認し、デプロイごとの allow/deny ルールを適用し、
  エージェントが認証情報として送ったものをすべて取り除いてから、本物のキーを付けて転送します。キーがサンドボックスに
  入ることはありません。
- **発行。** 環境が issuer に grant を申請し、確認コードを表示します。所有者は承認ページを開いてコードを入力し、
  パスキー（WebAuthn、ユーザー検証必須）で承認します。署名はそのリクエストと **マニフェスト**（各 grant が与える
  もの）のハッシュを対象とするため、ほかのものの承認には使えません。認証情報の有効期間は数時間で、1 回の承認で
  数日間は自動更新され、その後は再承認が必要です。
- **失効。** パスキー操作 1 回で、その環境のすべての grant、待機中のリクエスト、環境キーが無効になります。issuer は
  失効した grant id を公開し、ゲートウェイは 1 分ごとに一覧を読み直して、約 2 分以内に拒否します。ゲートウェイが
  15 分間一覧を読めない場合は、すべてのリクエストを拒否します（フェイルクローズ）。
- **シークレットを保存しない CI。** issuer のロードマップには GitHub Actions が含まれます。ワークフローが OIDC
  トークンを提示し、そのリポジトリ・ref・ワークフローファイルに限定された認証情報を受け取ります。現在の状況は
  issuer の README を参照してください。

### セルフホスト

Cloudflare アカウント、[Wrangler](https://developers.cloudflare.com/workers/wrangler/)、パスキーを持つデバイスが
必要です。デプロイ設定（ルート、マニフェスト、承認者）は自分のプライベートリポジトリで管理してください。この
リポジトリには誰のドメインもサービスも含まれていません。

1. **Issuer。** `packages/issuer/wrangler.jsonc` をコピーし、ルート、`RP_ID`、`ISSUER_URL` を設定してから、
   データベースと署名鍵を作成します：

   ```bash
   npx wrangler d1 create shipkey-issuer
   npx wrangler d1 migrations apply shipkey-issuer --remote
   openssl genpkey -algorithm ed25519 | npx wrangler secret put GRANT_SIGNING_KEY
   npx wrangler deploy
   ```

2. **承認者。** `https://<issuer>/register` を開いてパスキーを作成し、表示された JSON を `APPROVERS` に追加して
   再デプロイします。承認者の追加は、必ず自分でレビューする設定変更になります。
3. **マニフェスト。** `GRANT_MANIFEST` を設定します：トークンの有効期間、更新可能な期間、ゲートウェイの provider、
   grant が読める値や発行される認証情報。後から変更すると、すべての環境が再承認を求めます。
4. **Gateway。** `packages/gateway/wrangler.jsonc` をコピーし、ルート、`GRANT_PUBLIC_KEYS`
   （`https://<issuer>/jwks.json` の `x`）、`REVOCATION_URL`（`https://<issuer>/revoked`）、`GRANT_AUDIENCE`
   （issuer の `GATEWAY_AUDIENCE`）、`PROVIDERS` を設定します。各 provider のキーを
   `npx wrangler secret put OPENAI_API_KEY` で登録してデプロイします。provider のキーには、エージェントに必要な
   最小限の権限だけを与えてください。
5. **エージェント。** 環境内で `POST https://<issuer>/grants` を呼び、確認コードを所有者に見せ、
   `GET /grants/<id>` で grant を受け取り、SDK の base URL をゲートウェイに、API キーを gateway token に設定します。

すべての設定項目、トークン形式、既知の制限（例：開いた WebSocket は再検証されない、発行済みの JWT は期限前に
取り消せない）は、それぞれの README に記載されています。

### エージェント用プラグイン

[プラグイン](https://github.com/chekusu/shipkey-agent-plugin)を入れると、コーディングエージェントがあなた自身のデプロイを使います。issuer にグラントを
申請し、確認コードと承認リンク、QR コードを表示します（リンクはスマートフォンで
[shipkey アプリ](https://github.com/chekusu/shipkey-ios)を開きます）。パスキーで承認すると、エージェントのコマンドは gateway
経由で実行されます。デプロイが「Waiting for a passkey approval」で止まったときも、そのリンクを渡します。本物のキーが
エージェントの環境に入ることはありません。

```
/plugin install shipkey --marketplace chekusu/shipkey-agent-plugin   # Claude Code 2.1.275 以降
/plugin marketplace add chekusu/shipkey-agent-plugin                 # それ以前：続けて /plugin install shipkey@shipkey
codex plugin marketplace add chekusu/shipkey-agent-plugin            # Codex：続けて codex plugin add shipkey@shipkey
gemini extensions install https://github.com/chekusu/shipkey-agent-plugin  # Gemini CLI
```

インストール後、issuer のアドレスをエージェントに伝えてください。ほかのエージェントはスクリプトを直接実行できます：
`node plugins/shipkey/skills/shipkey/shipkey-agent.mjs --help` (https://github.com/chekusu/shipkey-agent-plugin)。

## 必要な環境

- [Bun](https://bun.sh) ランタイム
- 以下のいずれかのパスワードマネージャー CLI：
  - [1Password CLI](https://developer.1password.com/docs/cli/) (`op`)
    ```bash
    brew install --cask 1password-cli
    ```
  - [Bitwarden CLI](https://bitwarden.com/help/cli/) (`bw`)
    ```bash
    npm install -g @bitwarden/cli
    ```
- [GitHub CLI](https://cli.github.com/) (`gh`) — GitHub Actions への同期用
- [Wrangler](https://developers.cloudflare.com/workers/wrangler/) — Cloudflare Workers への同期用

## ライセンス

MIT
