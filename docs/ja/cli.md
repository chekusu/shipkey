# shipkey CLI リファレンス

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
| | TrustedRouter | `TRUSTEDROUTER_*` |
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

> **ゲートウェイが扱えるキーには旧方式です。** pull したキーは、ディスク上の平文で長命なシークレットです。モデルやメディアの API は、エージェントやローカルのツールから短命なトークンで[ゲートウェイ](gateway.md)経由で呼んでください。`pull` はゲートウェイが扱えないもの（データベース URL、webhook シークレットなど）に使うか、`push --references` と `op run` に切り替えてください。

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
