<p align="center">
  <strong>English</strong> | <a href="https://github.com/chekusu/shipkey/blob/main/README.zh.md">中文</a> | <a href="https://github.com/chekusu/shipkey/blob/main/README.ja.md">日本語</a>
</p>

# shipkey

Scan, backup, and sync all your project API keys with one command. Powered by 1Password & Bitwarden.

## Why

- `.env` files get lost when you switch machines
- Secrets scattered across GitHub, Cloudflare, and local files
- New team members spend hours collecting API keys
- No one remembers which permissions a token needs

shipkey solves all of this.

## Quick Start

```bash
# Install (standalone binary)
curl -fsSL https://shipkey.dev/install.sh | bash

# Scan your project and launch the setup wizard
shipkey setup
```

> **Tip:** `shipkey setup` will automatically open a web-based wizard connected to a local API server, guiding you through each provider with step-by-step instructions and saving keys to your password manager (1Password or Bitwarden).

### Install via npm

You can also install shipkey as a project devDependency to pin the version per project:

```bash
# npm
npm install -D shipkey

# bun
bun add -d shipkey
```

Then run via `npx` / `bunx`:

```bash
npx shipkey setup
bunx shipkey pull
```

Or add scripts to your `package.json`:

```json
{
  "scripts": {
    "setup": "shipkey setup",
    "keys:pull": "shipkey pull",
    "keys:push": "shipkey push"
  }
}
```

## How It Works

```
shipkey scan     →  Detect .env files, workflows, wrangler configs
                    Generate shipkey.json with providers & permissions

shipkey setup    →  Open browser wizard to enter API keys
                    Save to password manager + env-specific local files

shipkey pull     →  Restore all keys from password manager to local files
                    New machine ready in seconds

shipkey sync     →  Push secrets to GitHub Actions, Cloudflare Workers
                    One command, all platforms
```

## Supported Backends

| Backend | CLI | Read | Write | List |
|---------|-----|------|-------|------|
| [1Password](https://1password.com/) | `op` | ✅ | ✅ | ✅ |
| [Bitwarden](https://bitwarden.com/) | `bw` | ✅ | ✅ | ✅ |

Set the backend in `shipkey.json`:

```json
{
  "backend": "bitwarden"
}
```

Default is `"1password"` if omitted (backwards compatible).

## Supported Providers

shipkey auto-detects providers from your environment variable names. 40+ providers are supported with setup guides built in.

| Category | Provider | Env Pattern |
|----------|----------|-------------|
| **AI** | OpenRouter | `OPENROUTER_*` |
| | OpenAI | `OPENAI_*` |
| | Anthropic | `ANTHROPIC_*`, `CLAUDE_API_*` |
| | Google AI | `GEMINI_*`, `GOOGLE_AI_*` |
| | Replicate | `REPLICATE_*` |
| | Hugging Face | `HUGGINGFACE_*`, `HF_*` |
| | fal.ai | `FAL_*` |
| | xAI | `XAI_*`, `GROK_*` |
| **Payments** | Stripe | `STRIPE_*` |
| **Auth** | Clerk | `CLERK_*` |
| | Auth0 | `AUTH0_*` |
| **Social / OAuth** | GitHub | `GITHUB_*` |
| | Google | `GOOGLE_*`, `GCP_*` |
| | Discord | `DISCORD_*` |
| | Slack | `SLACK_*` |
| | Reddit | `REDDIT_*` |
| | Product Hunt | `PRODUCTHUNT_*`, `PH_*` |
| **Communication** | Agora | `AGORA_*` |
| | Twilio | `TWILIO_*` |
| | SendGrid | `SENDGRID_*` |
| | Resend | `RESEND_*` |
| **Databases** | Supabase | `SUPABASE_*` |
| | Turso | `TURSO_*` |
| | Upstash | `UPSTASH_*` |
| | Neon | `NEON_*` |
| | ClickHouse | `CLICKHOUSE_*` |
| | Redis | `REDIS_*` |
| | Database | `DATABASE_*`, `DB_*` |
| **Dev Platforms** | Expo | `EXPO_*` |
| | Daytona | `DAYTONA_*` |
| **Infrastructure** | Cloudflare | `CLOUDFLARE_*`, `R2_*` |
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
| **Maps** | Mapbox | `MAPBOX_*` |
| | OpenWeather | `OPENWEATHER_*` |
| **Analytics** | Plausible | `PLAUSIBLE_*` |
| **Forms** | Formspree | `FORMSPREE_*` |
| **Security** | Turnstile | `TURNSTILE_*` |
| **Sandbox** | Sandbank | `SANDBANK_*`, `SANDBOX_*` |

Unrecognized variables are grouped under **General**. To request a new provider, [open an issue](https://github.com/chekusu/shipkey/issues).

## Commands

### `shipkey setup [dir]`

Launch an interactive browser-based setup wizard.

```bash
shipkey setup                  # Current directory, prod env
shipkey setup -e dev           # Dev environment
shipkey setup --port 3000      # Specify API port
shipkey setup --no-open        # Don't auto-open browser
```

The wizard provides:
- Step-by-step guides for each provider (Cloudflare, AWS, Stripe, etc.)
- Auto-inferred permission recommendations from your project code
- One-click save to 1Password or Bitwarden
- CLI status checks (op/bw, gh, wrangler) with install instructions

### `shipkey scan [dir]`

Scan your project and generate `shipkey.json`.

```bash
shipkey scan                   # Scan and write config
shipkey scan --dry-run         # Preview without writing
```

Detects:
- `.env`, `.env.local`, `.env.example`, `.dev.vars`, `.envrc`
- GitHub Actions workflow secrets
- Wrangler bindings (KV, R2, D1, Queues, AI)
- `package.json` dependencies (AWS SDK, Supabase, Stripe, etc.)

Auto-infers required permissions per provider.

### `shipkey push [dir]`

Push local env values to your password manager.

```bash
shipkey push                   # Push prod env (default)
shipkey push -e dev            # Push dev env
shipkey push --vault myteam    # Custom vault
```

### `shipkey pull [dir]`

Pull secrets from your password manager and generate local env files.

```bash
shipkey pull                   # Pull prod env (default)
shipkey pull -e dev            # Pull dev env
shipkey pull --no-envrc        # Skip .envrc generation
shipkey pull --no-dev-vars     # Skip .dev.vars generation
```

Generates environment-specific local files:

| Environment | Regular projects | Cloudflare Workers |
|-------------|------------------|--------------------|
| `dev` | `.env.development.local` | `.dev.vars` |
| `prod` | `.env.production.local` | `.dev.vars.production` |

Also generates:
- `.envrc` with `op://` references for direnv (1Password) or direct values (Bitwarden)

### `shipkey sync [target] [dir]`

Sync secrets to external platforms.

```bash
shipkey sync                   # Sync all targets
shipkey sync github            # GitHub Actions only
shipkey sync cloudflare        # Cloudflare Workers only
```

Supported targets:
- **GitHub Actions** — sets repository secrets via `gh secret set`
- **Cloudflare Workers** — sets secrets via `wrangler secret put`
- **vas** — writes into a local workspace key store (`PUT /api/services/<service>/keys/<KEY>`). Only a loopback URL is accepted (default `http://127.0.0.1:18111`, override with `SHIPKEY_VAS_URL`); the admin token comes from `SHIPKEY_VAS_ADMIN_TOKEN` or `WORKSPACE_KEY_STORE_ADMIN_TOKEN`. In `shipkey.json`: `"targets": { "vas": { "workspace": ["OPENAI_API_KEY"] } }`.

### Running unattended (servers)

Set `OP_SERVICE_ACCOUNT_TOKEN` to a [1Password service account](https://developer.1password.com/docs/service-accounts/) token and shipkey uses it instead of the desktop app. Grant the service account only the vaults that machine needs; shipkey will not create vaults with it. Keep the token on trusted machines only, never inside an AI agent's container: whoever can read it can read those vaults.

### `shipkey rotate <field> [dir]`

Replace a secret with a fresh one at its provider, save it to your password manager, and sync it to every target that lists it. The new value is never printed.

```bash
shipkey rotate CLOUDFLARE_API_TOKEN
```

Configure it under `rotation` in `shipkey.json`:

```json
"rotation": {
  "CLOUDFLARE_API_TOKEN": { "rotator": "cloudflare", "options": { "account_id": "…" }, "admin_field": "CLOUDFLARE_ADMIN_TOKEN" }
}
```

Order: rotate at the provider → save (3 tries; if all fail the value goes to `~/.shipkey/recovery/`, mode 600) → sync targets → revoke the old value only if every target took the new one.

Rotators:
- **cloudflare** — rolls an API token in place (same id and permissions). `account_id` for account-owned tokens. Rolling needs API Tokens Write; use `admin_field` to name a separate admin token. Cloudflare invalidates the old value at once.

### `shipkey list [dir]`

List all stored secrets in your password manager.

```bash
shipkey list                   # Current project
shipkey list --all             # All projects
shipkey list -e prod           # Filter by environment
```

## Configuration

`shipkey.json` is auto-generated by `shipkey scan`. You can also edit it manually.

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

## Storage Structure

### 1Password

Secrets are stored as items in a vault, organized by section:

```
op://{vault}/{provider}/{project}-{env}/{FIELD}
```

Example:

```
op://shipkey/Cloudflare/my-app-prod/CLOUDFLARE_API_TOKEN
op://shipkey/Stripe/my-app-dev/STRIPE_SECRET_KEY
```

### Bitwarden

Secrets are stored as Secure Note items in a folder, using custom hidden fields:

```
Folder: {vault}
  Item: {provider}  (Secure Note)
    Field: {project}-{env}.{FIELD}  (Hidden)
```

Example:

```
Folder: shipkey
  Item: Cloudflare
    Field: my-app-prod.CLOUDFLARE_API_TOKEN = sk-xxx
  Item: Stripe
    Field: my-app-dev.STRIPE_SECRET_KEY = sk-xxx
```

## Requirements

- [Bun](https://bun.sh) runtime
- One of the following password manager CLIs:
  - [1Password CLI](https://developer.1password.com/docs/cli/) (`op`)
    ```bash
    brew install --cask 1password-cli
    ```
  - [Bitwarden CLI](https://bitwarden.com/help/cli/) (`bw`)
    ```bash
    npm install -g @bitwarden/cli
    ```
- [GitHub CLI](https://cli.github.com/) (`gh`) — for GitHub Actions sync
- [Wrangler](https://developers.cloudflare.com/workers/wrangler/) — for Cloudflare Workers sync

## License

MIT
