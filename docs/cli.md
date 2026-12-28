# shipkey CLI reference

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
| | TrustedRouter | `TRUSTEDROUTER_*` |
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

### `shipkey status [dir]`

Show where things stand. Names and states only, never a value.

```bash
shipkey status                 # prod
shipkey status -e dev
shipkey status --json          # for scripts; exits 1 when something needs doing
```

It reports:
- whether the password manager's CLI and each target's CLI (`gh`, `wrangler`) are ready
- configured keys the vault does not hold yet
- keys in local env files that are **only on this disk**, or differ from the vault
- env files with values that git tracks, or that `.gitignore` does not cover
- per destination: whether each secret is there, and whether it is still the value the vault holds (**stale** after the vault changed). shipkey remembers a salted fingerprint of what it last sent in `~/.shipkey/synced.json`; a secret synced from another machine shows as "not known".

### `shipkey set <FIELD> [dir]`

Store one key. The value is typed without echo, or piped in; it is never a command-line argument.

```bash
shipkey set STRIPE_SECRET_KEY              # asks for it
pbpaste | shipkey set STRIPE_SECRET_KEY    # or pipe it
shipkey set MY_KEY --provider Custom -e dev
```

A field that `shipkey.json` does not list yet is added to it.

> `shipkey setup`, the browser wizard, was removed in 0.4.0: it needed a local web server next to your vault. `scan`, `push`, `set` and `status` cover what it did.

### `shipkey scan [dir]`

Scan your project and generate `shipkey.json`.

```bash
shipkey scan                   # Scan and write config
shipkey scan --dry-run         # Preview without writing
```

An existing `shipkey.json` is updated, not replaced: its vault, backend, `rotation`, hand-written targets and the provider each field sits under are kept, and what the scan found is added.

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
shipkey push --references      # then replace the values on disk by op:// references
```

With `--references` (1Password), each pushed value in your env files is replaced by its `op://` reference. Run your commands with `op run --env-file .env -- <command>` and they get the values; the files no longer hold secrets. Only a value equal to the one just stored is replaced, and a reference is never pushed back as a value.

### `shipkey pull [dir]`

Write keys from your password manager into local env files, in plain text.

> **Legacy for keys the gateway serves.** A pulled key is a long-lived secret on disk. For model and media APIs, let agents and local tools call through your [gateway](gateway.md) with a short-lived token instead. Keep `pull` for what the gateway cannot serve (database URLs, webhook secrets, …), or use `push --references` and `op run`.

```bash
shipkey pull                   # Pull prod env (default)
shipkey pull -e dev            # Pull dev env
shipkey pull --no-envrc        # Skip .envrc generation
shipkey pull --no-dev-vars     # Leave an existing .dev.vars alone
```

`push`, `pull` and `list` take the project name and the vault from `shipkey.json` (`--project` and `--vault` override them; without a config they fall back to the directory name and `shipkey`). `push -e <env>` skips files named for another environment, such as `.env.production.local` when pushing `dev`.

Generates environment-specific local files:

| Environment | Regular projects | Cloudflare Workers |
|-------------|------------------|--------------------|
| `dev` | `.env.development.local` | `.dev.vars` |
| `prod` | `.env.production.local` | `.dev.vars.production` |

Also generates:
- `.envrc` with `op://` references for direnv (1Password) or direct values (Bitwarden). An `.envrc` that shipkey did not write is left as it is.

Files with values are written with mode 600. A project counts as Cloudflare Workers when its root has `wrangler.toml`, `wrangler.jsonc` or `wrangler.json`; elsewhere an existing `.dev.vars` is updated but none is created.

### `shipkey sync [target] [dir]`

Sync secrets to external platforms.

```bash
shipkey sync                   # Sync all targets
shipkey sync github            # GitHub Actions only
shipkey sync cloudflare        # Cloudflare Workers only
shipkey sync -e dev            # Values of the dev environment (default: prod)
```

A destination lists field names (`["NPM_TOKEN"]`), or maps the name it uses to a field or an `op://` reference (`{ "CF_TOKEN": "CLOUDFLARE_API_TOKEN" }`).

Supported targets:
- **Cloudflare Workers** — sets secrets via `wrangler secret put`. This is also how your gateway's provider keys get from the vault into the gateway Worker: list them under its name.
- **GitHub Actions** (legacy) — sets repository secrets via `gh secret set`. A stored secret is a long-lived copy; the issuer's CI rules give a workflow short-lived credentials without one. Keep this for secrets the issuer cannot mint.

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

Order: rotate at the provider → keep the new value in `~/.shipkey/recovery/` (mode 600) until it is saved → save (3 tries; if all fail the recovery file stays and is named) → sync targets → revoke the old value only if every target took the new one. Each step that fails says what state it left: nothing is lost if the command is interrupted after the provider issued the new value.

For a provider with no rotation API (most model and payment APIs), rotate by hand without losing the rest of the procedure:

```bash
shipkey rotate OPENAI_API_KEY --manual
```

You make the new key in the provider's dashboard and enter it (not shown, never an argument); shipkey saves it, syncs every target that lists it, and only then tells you to delete the old key, which keeps working until you do. `"rotation": { "OPENAI_API_KEY": { "rotator": "manual" } }` makes that the default for a field.

Rotators:
- **manual** — you supply the new value; the old one is yours to delete once every target has the new one.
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
