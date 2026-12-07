<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/logo/shipkey/shipkey-lockup-white.svg">
    <img src="brand/logo/shipkey/shipkey-lockup.svg" alt="shipkey" width="300">
  </picture>
</p>

<p align="center">
  <strong>English</strong> | <a href="https://github.com/chekusu/shipkey/blob/main/README.zh.md">中文</a> | <a href="https://github.com/chekusu/shipkey/blob/main/README.ja.md">日本語</a>
</p>

# shipkey

Scan, backup, and sync all your project API keys with one command. Powered by 1Password & Bitwarden.

For cloud coding agents, the repository also has a [gateway and an issuer](#keys-for-cloud-agents-gateway-and-issuer): agents call model APIs with short-lived, passkey-approved tokens and never hold the real keys.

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

# Find the keys this project uses, then move them out of your .env files into your password manager
shipkey scan
shipkey push --references     # store them; leave op:// references on disk instead of the values
shipkey status                # what is missing, what is only on this disk, what is out of date
```

> **Why:** keys end up in local `.env` files because adding them to a password manager one by one is tedious. `shipkey push` moves all of them in one go; `--references` then takes the plain text off the disk, where coding agents and stray commits can read it.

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
npx shipkey status
bunx shipkey pull
```

The npm package runs on [Bun](https://bun.sh) (its launcher is `#!/usr/bin/env bun`), so Bun has to be installed; the standalone binary needs nothing.

Or add scripts to your `package.json`:

```json
{
  "scripts": {
    "keys:status": "shipkey status",
    "keys:pull": "shipkey pull",
    "keys:push": "shipkey push"
  }
}
```

## How It Works

```
shipkey scan     →  Detect .env files, workflows, wrangler configs
                    Generate shipkey.json with providers & permissions

shipkey push     →  Move what your .env files hold into the password manager
shipkey set      →  Add one key by typing or piping it in

shipkey status   →  What the vault lacks, what is only on this disk,
                    which destinations hold an old value

shipkey sync     →  Send keys from the vault to where they must live
                    (Cloudflare Worker secrets, including your shipkey gateway)

shipkey rotate   →  Replace a key, save it, sync it everywhere it is used
```

The CLI is the **operator's** tool: it reads your vault, so it runs on your own machine, never inside an agent's sandbox. Agents and CI get short-lived credentials from the [gateway and issuer](#keys-for-cloud-agents-gateway-and-issuer) instead of copies of your keys.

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

> **Legacy for keys the gateway serves.** A pulled key is a long-lived secret on disk. For model and media APIs, let agents and local tools call through your [gateway](#keys-for-cloud-agents-gateway-and-issuer) with a short-lived token instead. Keep `pull` for what the gateway cannot serve (database URLs, webhook secrets, …), or use `push --references` and `op run`.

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

## Keys for cloud agents: gateway and issuer

Cloud coding agents (Claude Code on the web, Codex, Cursor background agents, …) run in sandboxes you do not fully
control, yet they need model APIs, package registries and deploy tokens. Putting long-lived keys into those
environments means every prompt injection or leaked log is a leaked key. Two Cloudflare Workers in this repository
solve that. You deploy both in your own Cloudflare account; the shipkey project runs neither for anyone.

| Package | What it does |
|---|---|
| [`packages/gateway`](packages/gateway/README.md) | An API gateway. The agent uses a short-lived **grant token** as its "API key"; the gateway checks it and swaps in the real key, which only ever lives in the Worker's secrets. |
| [`packages/issuer`](packages/issuer/README.md) | Signs those grant tokens after the owner approves the environment with a **passkey**, renews them, revokes them, and can mint other short-lived credentials (Cloudflare API tokens, R2 credentials, Tailscale auth keys, a JWT). |
| [`packages/provisioner`](packages/provisioner/README.md) | Optional. Gives your own products (Workers) a long-lived, revocable gateway token after a passkey approval, written straight into the product Worker's secrets, so production code calls models through the same gateway. |
| [`packages/demo`](packages/demo/README.md) | Optional. A demo issuer for the approval app: made-up requests, no approver, nothing issued. For trying the app before you deploy the real thing. |

```
                 ┌────────────── issuer ──────────────┐
 environment ───▶│ POST /grants      → check code     │◀── owner: types the code,
   (agent)       │ GET  /grants/<id> → grant token,   │    approves with a passkey
       │         │                     gateway token  │
       │         │ GET  /revoked     → revoked ids ───┼──┐
       │         └────────────────────────────────────┘  │ read every minute
       │                                                 ▼
       └──(gateway token as the SDK's API key)──▶ gateway ──(real key)──▶ provider
```

- **Agent → gateway → provider.** The agent points its SDK's base URL at `https://<gateway>/<provider>` and uses the
  gateway token as the key. The gateway verifies the token's Ed25519 signature offline (no round trip to the issuer),
  checks its expiry, audience and provider list, applies the deployment's allow/deny rules, strips everything the
  agent sent as a credential, and forwards the request with the real key. The key never enters the sandbox.
- **Issuing.** An environment asks the issuer for a grant and prints a check code. Its owner opens the approval page,
  enters the code and approves with a passkey (WebAuthn, user verification required). The signature covers the exact
  request and the hash of the **manifest** (what every grant gives), so it cannot approve anything else. Credentials
  live for hours; an approval renews without the owner for a few days, then asks again.
- **Revoking.** One passkey action ends an environment's grants, waiting requests and environment key. The issuer
  publishes revoked grant ids; the gateway re-reads the list every minute and refuses them within about two minutes.
  If the gateway cannot read the list for 15 minutes, it refuses every request (fail closed).
- **CI without stored secrets.** The issuer's roadmap covers GitHub Actions: a workflow presents its OIDC token and
  gets credentials limited to its repository, ref and workflow file. See the issuer's README for its current state.

### Self-hosting

You need a Cloudflare account, [Wrangler](https://developers.cloudflare.com/workers/wrangler/) and a device with a
passkey. Keep your deployment configuration (routes, manifest, approvers) in your own private repository; nothing in
this one knows your domains or services.

1. **Issuer.** Copy `packages/issuer/wrangler.jsonc`, set the route, `RP_ID` and `ISSUER_URL`, then create the
   database and the signing key:

   ```bash
   npx wrangler d1 create shipkey-issuer
   npx wrangler d1 migrations apply shipkey-issuer --remote
   openssl genpkey -algorithm ed25519 | npx wrangler secret put GRANT_SIGNING_KEY
   npx wrangler deploy
   ```

2. **Approver.** Open `https://<issuer>/register`, create a passkey, add the JSON it shows to `APPROVERS`, deploy
   again. Adding an approver is always a configuration change you review.
3. **Manifest.** Set `GRANT_MANIFEST`: token lifetime, renewal window, the gateway providers, and any values or
   minted credentials grants may get. Changing it later makes every environment ask for approval again.
4. **Gateway.** Copy `packages/gateway/wrangler.jsonc`, set the route, `GRANT_PUBLIC_KEYS` (the `x` of
   `https://<issuer>/jwks.json`), `REVOCATION_URL` (`https://<issuer>/revoked`), `GRANT_AUDIENCE` (the issuer's
   `GATEWAY_AUDIENCE`) and `PROVIDERS`; put each provider key in with `npx wrangler secret put OPENAI_API_KEY`, and
   deploy. Use provider keys with the least permissions your agents need.
5. **Agents.** In the environment: `POST https://<issuer>/grants`, show the check code to the owner, collect the
   grant with `GET /grants/<id>`, then set the SDK's base URL to the gateway and its API key to the gateway token.

Both READMEs list every setting, the token format and the limits (for example: an open WebSocket is not re-checked against revocations; it closes at the token's expiry,
and a JWT already handed out cannot be recalled before it expires).

### Agent plugin

The [plugin](https://github.com/chekusu/shipkey-agent-plugin) does step 5 for a coding agent: it asks your issuer for a grant, shows you the
check code with an approval link and a QR code (the link opens the [shipkey app](https://github.com/chekusu/shipkey-ios)
on your phone), waits for your passkey, and runs the agent's commands through your gateway. It also turns a deploy's
"Waiting for a passkey approval" into a link you can open, and never holds a real key.

```
/plugin install shipkey --marketplace chekusu/shipkey-agent-plugin   # Claude Code 2.1.275 or later
/plugin marketplace add chekusu/shipkey-agent-plugin                 # older: then /plugin install shipkey@shipkey
codex plugin marketplace add chekusu/shipkey-agent-plugin            # Codex: then codex plugin add shipkey@shipkey
gemini extensions install https://github.com/chekusu/shipkey-agent-plugin  # Gemini CLI
```

Then tell the agent your issuer's address. Any other agent can run the script itself:
`node plugins/shipkey/skills/shipkey/shipkey-agent.mjs --help` (https://github.com/chekusu/shipkey-agent-plugin).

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
