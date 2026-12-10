# Gateway と issuer

クラウド上のコーディングエージェント（Claude Projects、Codex、Cursor のバックグラウンドエージェントなど）は、
完全には管理できないサンドボックスで動きながら、モデル API、パッケージレジストリ、デプロイ用トークンを必要とします。
長期間有効なキーをそうした環境に置けば、プロンプトインジェクションやログの漏洩がそのままキーの漏洩になります。
このリポジトリの 2 つの Cloudflare Worker がこの問題を解決します。どちらも自分の Cloudflare アカウントにデプロイ
するもので、shipkey プロジェクトが誰かのために運用することはありません。

| パッケージ | 役割 |
|---|---|
| [`packages/gateway`](../../packages/gateway/README.md) | API ゲートウェイ。エージェントは短命な **grant token** を「API キー」として使い、ゲートウェイが検証して本物のキーに差し替えます。本物のキーは Worker の secrets にしか存在しません。 |
| [`packages/issuer`](../../packages/issuer/README.md) | 所有者が **パスキー** で環境を承認した後に grant token を署名・更新・失効させます。ほかの短命な認証情報（Cloudflare API トークン、R2 認証情報、Tailscale auth key、JWT）も発行できます。 |
| [`packages/node`](../../packages/node/README.md) | 任意。issuer とゲートウェイを一つのプログラムとして自分のマシンで動かし、Tailscale の tailnet 内からだけ届くようにします。プロバイダーのキーは 1Password から読み込みます。Cloudflare アカウントは不要です。 |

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

## セルフホスト

方法は二つあります。**Cloudflare 上**（以下）：Worker が各エージェントに最も近いエッジで動き、キーは Worker の secrets に置きます。
**自分のマシン上**（[`packages/node`](../../packages/node/README.md)）：Tailscale の tailnet 内で動く一つのプログラムで、
キーは 1Password の保管庫からメモリに読み込み、失効は即時です。そのかわり常時動いているマシンが一台必要で、エージェントも
tailnet に参加する必要があります。tailnet にいることは承認ではありません。最初の申請には今までどおりパスキーでの承認が要ります。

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

## エージェント用プラグイン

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
