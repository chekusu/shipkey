# shipkey provisioner

A Cloudflare Worker that gives a product (a Worker of your own) a token for the [shipkey gateway](../gateway), after
the owner approved the exact plan with a passkey. The product then calls model APIs through the gateway, and the
provider keys stay in the gateway.

```
agent ──(asks: product, Worker, providers)──▶ provisioner ──(mail)──▶ owner
owner ──(passkey: approves the plan)──▶ provisioner ──(writes the token)──▶ product Worker's secret
product Worker ──(token)──▶ gateway ──(real key)──▶ provider
```

- The provisioner signs product tokens with **its own** Ed25519 key, not the issuer's. Product tokens are long-lived
  (up to `MAX_DAYS`) and revocable; the gateway trusts this key by listing it in `GRANT_PUBLIC_KEYS`.
- The token goes straight into the product Worker's secrets (`PUT /accounts/<id>/workers/scripts/<worker>/secrets`)
  and is not kept, logged or answered. The database holds token ids, names and dates only.
- A new token for the same Worker and secret revokes the one it replaces once it is written. A write that fails
  revokes the new token at once.
- It never writes into `PROTECTED_WORKERS` (the issuer, the gateway, itself), and the secret name must be
  `GATEWAY_TOKEN` or `<PREFIX>_GATEWAY_TOKEN`, so an approval cannot overwrite another kind of secret.

## Who may ask

`POST /requests` takes a gateway token from an environment the [issuer](../issuer) approved (`Authorization: Bearer
sk1.…`, or `x-shipkey-token: sk1.…` where a proxy drops `Authorization`; checked with `REQUESTER_PUBLIC_KEYS`). That makes a request worth mailing: it comes from a known environment.
Asking does nothing by itself.

```
POST /provision/requests
{"product": "acme-app", "worker": "acme-app", "providers": ["openai", "gemini"], "days": 365, "note": "launch"}
-> {"request": {...}, "code": "ABCD-EFGH", "approveUrl": "https://…/provision/#ABCD-EFGH", "notified": "sent"}
GET  /provision/requests/<id>   -> {"status": "pending" | "approved" | "rejected" | "failed" | "lapsed", "token": "pg-…"}
```

`worker` defaults to `product`, `secretName` to `GATEWAY_TOKEN`, `days` to `MAX_DAYS`. A request lapses after 24 hours.
The token is written into the Worker right after the approval, and one whose write fails is revoked, so a request for a
Worker that does not exist yet is refused (`409 worker_missing`) unless its `deploy` block creates that Worker first.

## An iOS app (optional)

A request may carry an `apple` block instead of, or as well as, `providers`. After the approval the provisioner makes
what an iOS app needs before its first TestFlight build, with its own App Store Connect key (`ASC_*`):

```
POST /provision/requests
{"product": "acme-app", "providers": [], "apple": {
  "bundleId": "com.acme.app", "name": "Acme", "sku": "com.acme.app", "locale": "en-US", "group": "Internal",
  "hayabuild": {"id": "acme-app-ios", "repo": "acme/app", "project": "Acme.xcodeproj", "scheme": "Acme", "teamId": "ABCDE12345",
                "prepare": "xcodegen generate", "releasePaths": ["App/**", "project.yml"]}}}
```

1. Registers the bundle ID.
2. Looks for the app record. **Apple has no API that creates one**, so the setup waits for it: the asker creates it
   (for example from a browser session already signed in to App Store Connect) and calls `POST /requests/<id>/retry`.
   `GET /requests/<id>` shows `apple.appRecord` with the fields to fill in while it waits. If it is still missing after
   a retry, the owner gets one mail with a link.
3. Creates the internal TestFlight group (all builds) and adds the testers (`APPLE_TESTERS`, or every Admin and the
   Account Holder of the team). Without a group an upload succeeds and nobody sees the build.
4. With `hayabuild`, registers the app with Hayabuild (`PUT /ci/operator/release-apps/<id>`), agent uploads and a
   TestFlight upload on every merge on. A missing route or token waits. `repo` is `owner/name` on GitHub, or the
   repository's URL on Chekusu's Forgejo (`https://git.chekusu.com/chekusu/app`, or `forgejo:chekusu/app`): Hayabuild
   already reaches that server with its own bot, so no one connects it or pastes a token, and the plan needs no other step.
5. Sign-in with Chekusu accounts: the app is registered with the unified Clerk instance (its bundle ID under the team's
   App ID prefix, the `hayabuild.teamId` or `APPLE_TEAM_ID`) and `<bundleId>://callback` is allowlisted for SSO.
   Without both, Clerk's iOS SDK cannot sign in. Clerk has that only in its Platform API, which this Worker holds no key
   for, so it is the asker's step, like the app record: the approval page and mail show it as part of the plan, and
   `GET /requests/<id>` names it in `apple.clerk` (`bundleId`, `appIdPrefix`, `redirectUrl`, `how`). The asker does it
   with the Clerk connector (`create_ios_application`, `create_redirect_url`) right after the approval.

Every step looks first and only adds what is missing. What waits is tried again on every cron run (30 minutes) for
14 days; the owner gets a mail when it is done or gives up. The block is part of the approved plan (and of the passkey
challenge); a plan without one hashes as before.

## A server-side setup (optional)

Some of what a new product needs cannot be done from a Worker: on our TYO server it is a key-store service with a
Cloudflare deploy token, a Clerk OAuth application, the deploy runner group, a stage service, generated secrets and a
Sandbank tenant (`tyo-new-product-keys` in chekusu/cloud.sandbank.dev). A request may carry a `backend` block for
that, so the owner approves the whole product with one passkey touch:

```
POST /provision/requests
{"product": "acme-app", "note": "new product", "apple": {...},
 "backend": {"repo": "chekusu/acme-app", "zones": ["acme.app"], "stage": true, "copy": ["DEEPSEEK_API_KEY"],
             "generate": ["MEDIA_LINK_SECRET"], "oauthRedirects": ["https://api.acme.app/oauth/chekusu/callback"],
             "oauthName": "Acme", "sandbankCredit": 10}}
```

The fields and their rules are those of a TYO product request (`src/backend.ts`; `product` and `reason` default to
the request's `product` and `note`). The provisioner runs none of it. After the approval it keeps the passkey
assertion and hands the plan to the TYO runner, which pulls `GET /backend/approved` with its own token (its sha256 is
`BACKEND_RUNNER_TOKEN_SHA256`) and reports `POST /backend/<id>/result` (`provisioned`, `failed` or `refused`).
Each plan comes with the parts its hash covers, the nonce and the assertion, so the runner rebuilds the passkey
challenge and checks the owner's signature against its own pinned copy of the passkey before it runs anything: neither
this Worker nor whoever controls it can start a run, and a plan is handed out for 7 days at most and run once.
`GET /requests/<id>` shows the outcome under `backend`.

A product deployed from Hayabuild never reads the key store, so `workers` (up to 4 Worker names) has the TYO run put
every key `deploy.<product>` holds (copied, generated, the OAuth client, the Sandbank token; never the Cloudflare
token) on those Workers as secrets; a secret a Worker already has stays. With a `deploy` block in the same plan its
Workers are created before the plan is handed over. `workers` is in the canonical form only when given. With a `backend` block the plan hash gets an apple slot
(`null` without an apple block) and then the backend's canonical form; plans without one hash as before.

## A domain (optional)

A request may carry a `domain` block: a domain to register with Cloudflare Registrar, paid by the account's default
payment method. The agent asks; only the owner's passkey buys, and the agent never holds a token that could.

```
POST /provision/requests
{"product": "acme-app", "note": "launch site", "domain": "acme.app"}
{"product": "acme-app", "domain": {"name": "acme.app", "years": 2, "autoRenew": true}}
-> {"request": {..., "domain": {"name": "acme.app", "years": 2, "autoRenew": true, "privacy": "redaction",
                                "currency": "USD", "registrationCost": "14.20", "renewalCost": "16.50", "total": "30.70"}}, ...}
GET  /provision/requests/<id>   -> {..., "domain": {"name": "acme.app", "state": "registering" | "registered" | "failed" | "action_required", "message": "…"}}
```

1. Asking checks the name with `POST /registrar/domain-check` (with `CLOUDFLARE_REGISTRAR_TOKEN`) and puts the price
   into the plan. A name that is taken, premium, on an extension the API cannot register, or over `DOMAIN_MAX_TOTAL_USD`
   for the whole term is refused there (`domain_not_offered`). `years` defaults to 1, `autoRenew` to off, WHOIS
   redaction is always on.
2. The notice and the page show the domain, the years and the total; the passkey signs them (the plan hash covers the
   domain's canonical form, after the apple and backend slots).
3. Approving checks the name again and stops when it is gone or now costs more than approved. Otherwise it sends
   `POST /registrar/registrations` once. The attempt is recorded before it is sent and never sent again: a 202, an
   error 5xx or no answer is only polled (`GET …/registration-status`) by `GET /requests/<id>` and the cron, for up to
   3 days. The owner gets a mail when it is registered, failed, or needs a step in the dashboard.

The account needs a default payment method, a default registrant contact and the accepted Domain Registration
Agreement (all in the dashboard). A registration cannot be refunded.

## Brand email (optional)

A product's account mail (sign-in codes, new-device notices) should look like the product: its name, its brand colour
and its logo. A request may carry an `email` block for that; the brand id is the request's `product`.

```
POST /provision/requests
{"product": "acme-app", "email": {"domain": "acme.app", "name": "Acme", "accent": "#2563EB",
                                  "iconUrl": "https://acme.app/email-icon.png", "clientIds": ["<OAuth client id>"],
                                  "domains": ["acme.app"]}}
GET  /provision/requests/<id>   -> {..., "email": {"domain": "acme.app", "state": "waiting" | "done" | "failed",
                                                   "steps": {"brand": "added"}}}
```

`name`, `accent` (the brand colour) and `iconUrl` (the logo, a 128 px PNG the product hosts) are required. `domains`
(default `[domain]`) and `clientIds` say which sign-ins mean this product. By default the mail goes out from the mail
sender's shared address; add `"sending": true` to send from `no-reply@<domain>` instead. After the approval:

1. **brand**: every approved brand (the latest approval per product) is signed with this provisioner's key and written
   into `BRAND_STORE` under `BRAND_STORE_KEY` (default `brands`), in the pools' envelope:
   `{"doc": base64url(JSON {v: 1, at, brands}), "sig": Ed25519("shipkey-brands:v1." + doc)}`. The mail sender reads it
   and checks the signature with this provisioner's public key (`/jwks.json`). It is written again on every cron run.
   An entry has `mailDomain` only with `"sending": true`.
2. **sending** (only with `"sending": true`): onboards the domain for Cloudflare Email Sending
   (`POST /zones/<zone>/email/sending/subdomains`).
3. **dns** (only with `"sending": true`): adds the records Cloudflare lists for it (`…/subdomains/<tag>/dns`) that the
   zone lacks. No record is changed or removed; an existing SPF or DMARC record at the same name is kept, since a second
   one breaks both.

Steps 2 and 3 use `CLOUDFLARE_EMAIL_TOKEN` (Email Sending Edit, DNS Edit and Zone Read on the product zones). Without
it, or while the domain is not a zone in the account yet (say, registered by the same plan), they wait and are tried
again every 30 minutes for 14 days; `POST /requests/<id>/retry` runs them now. The owner gets a mail when it is done or
gives up. `EMAIL_BLOCKED_DOMAINS` lists domains (and their subdomains) no brand may use. A request with an email
block is refused without `BRAND_STORE`. The plan hash covers the block's canonical form, after the apple, backend and
domain slots; plans without one hash as before.

## Deploys from Hayabuild (optional)

A product whose code Hayabuild builds can deploy its Workers from there with no key in the repository or in Hayabuild:
a merge to main deploys production, a push to `stage` deploys stage. A request may carry a `deploy` block for that:

```
POST /provision/requests
{"product": "acme-app", "providers": ["deepseek"],
 "deploy": {"repo": "https://git.chekusu.com/chekusu/acme-app", "production": "acme-app", "stage": "acme-app-stage",
            "zones": ["acme.app"], "d1": true, "secrets": ["MEDIA_LINK_SECRET"],
            "databases": ["acme-assistant"], "buckets": ["acme-media"]}}
GET  /provision/requests/<id>   -> {..., "deploy": {"state": "waiting" | "done" | "failed", "workers": {"acme-app": "<id>", ...},
                                                    "databases": {"acme-assistant": "<uuid>", "acme-assistant-stage": "<uuid>"},
                                                    "steps": {"acme-app": "created", "acme-app:secrets": "added 1", "d1:acme-assistant": "created",
                                                              "r2:acme-media": "created", "zones": "found", "rules": "published"}}}
```

`repo` is the repository's https URL on a server in `DEPLOY_GIT_SOURCES` (default GitHub and `git.chekusu.com`, whose
Hayabuild source id is `forgejo`: the job token's `repository` is then `forgejo:chekusu/acme-app`). `production`
defaults to the request's `worker`, `stage` to `<production>-stage` (`null` for none); neither may be a protected
Worker. `zones` are the zones the Workers' routes and custom domains are on, `d1` says the deploy applies D1
migrations, `containers` (default false) that it pushes container images, and `secrets` (up to 10 names, never the gateway token) are generated once per Worker. `databases` and
`buckets` (up to 4 names each) are the D1 databases and R2 buckets the Workers bind: each name is production's, and
stage gets `<name>-stage`; naming a database sets `d1`. After the approval, before the gateway token is written and
before the backend plan is handed to the TYO runner:

1. each Worker that does not exist is created as a placeholder that answers 503 until its first deploy; an existing
   Worker is left as it is;
2. each named secret the Worker lacks gets 32 random bytes, written straight into the Worker and nowhere else
   (`wrangler deploy` keeps a Worker's secrets, so CI never needs them; a secret a product already has elsewhere is
   copied by whoever holds it, not by this);
3. each D1 database and R2 bucket that does not exist is created (location hint `apac`); an existing one is left as it
   is, and the status shows the databases' ids for `wrangler.jsonc`;
4. the zones' ids are looked up (a zone that is not in the account yet, say registered by the same plan, waits);
5. every approved deploy (the latest approval per Worker) is signed with this provisioner's key and written into
   `DEPLOY_RULES_STORE` under `DEPLOY_RULES_STORE_KEY` (default `deploy-rules`), in the pools' envelope:
   `{"doc": base64url(JSON {v: 1, at, rules}), "sig": Ed25519("shipkey-deploy-rules:v1." + doc)}`. An entry names the
   repository, its server, the branch and check (`refs/heads/main` + `deploy`, `refs/heads/stage` + `deploy-stage`),
   the Worker's id, the zones' ids, `d1` and `containers`. The issuer reads it (`DEPLOY_RULES_KEYS`, its README "Provisioned deploy
   rules") and makes each entry a CI rule that always waits for the owner's passkey on each commit. It is written
   again on every cron run.

The steps use `CLOUDFLARE_DEPLOY_TOKEN` (Workers Scripts Write and Zone Read, plus D1 Edit and Workers R2 Storage Edit
for `databases` and `buckets`; default `CLOUDFLARE_PROVISION_TOKEN`).
What fails or waits is tried again every 30 minutes for 14 days; `POST /requests/<id>/retry` runs it now. A request
with a deploy block is refused without `DEPLOY_RULES_STORE`, a Cloudflare token or the signing key. The plan hash
covers the block's canonical form, after the apple, backend, domain and email slots; plans without one hash as before.

The repository's `hayabuild.json` then has the two checks, each running a script that asks the issuer for a token
with `hayabuild-id-token <issuer>` and deploys with it (see the issuer's README).

## Password manager to gateway (optional)

The owner's password manager is where provider keys live; the gateway Worker's secrets are a copy of it. The owner
connects one vault from the approval app ([chekusu/shipkey-ios](https://github.com/chekusu/shipkey-ios)) with a
service account's token and a mapping: this field of that item is that secret of the gateway. `src/vault.ts`.

| Endpoint | Authorised by | Does |
|---|---|---|
| `POST /app/requests` | a paired device's signature (as the issuer's `/app/inbox`) | the product token requests waiting for the owner, newest first: `{requests: [{code, approveUrl, request}]}`. The app reads one with `/approvals/find` and decides it with a passkey through `/actions/options` and `/actions/act`, as the page does |
| `POST /app/vault` | a paired device's signature (as the issuer's `/app/inbox`) | the state: the configuration key, the keys the gateway holds, the connection, the plans |
| `POST /vault/connect[/options]` | an approver's passkey | connects a vault, or changes its mapping |
| `POST /vault/disconnect[/options]` | an approver's passkey | forgets the token, stops the sync |
| `POST /keys/plans[/options]` | an approver's passkey | a key plan |
| `POST /keys/plans/<id>/remove[/options]` | an approver's passkey | ends a plan (the key stays) |
| `GET /keys/agent/plans`, `POST /keys/agent/plans/<id>/result` | the key agent's token | plans that wait for a key; what became of one |

- **The token.** The app seals the service account's token to this deployment's configuration key (the issuer's
  [sealed format](../issuer/README.md), under the name `VAULT_TOKEN`). It is kept sealed in D1 and opened in memory
  for a sync. The configuration key is derived from `VAULT_SEAL_KEY`, or from `PROVISION_SIGNING_KEY` when that is
  not set; replacing that secret means connecting the vault again.
- **The sync.** On connecting and on every scheduled run, the mapped fields are read and the ones whose value changed
  are written into the secrets of `GATEWAY_WORKER`. The code writes that one Worker and only secrets `GATEWAY_KEYS`
  names. Give it a token of its own for that Worker alone as `CLOUDFLARE_GATEWAY_TOKEN` (permission "Individual
  Workers Editor" on the one script), so the limit is the token's too; without it `CLOUDFLARE_PROVISION_TOKEN` is
  used, which can write every Worker. What was last written is kept as a keyed digest. The state and the
  audit log name secrets and never hold a value. A field that cannot be read, or a write that fails, is named in
  `lastSync.failed` and tried again at the next run. Disconnecting or removing a mapping leaves the gateway's secret
  as it is.
- **What is signed.** `/options` takes the same body as the action and binds it into the challenge
  (`shipkey-provisioner:v1`, action, target, hash, nonce): `vault-connect` signs the kind, the vault, the whole
  mapping and the hash of the sealed token; `key-plan` every field of the plan and the hash of the sealed key.
- **Paired devices** are the issuer's: bind the issuer's D1 database as `ISSUER_DB`. This Worker only reads the
  `devices` table from it.

```
connect  { kind: "1password", name: "<vault>", items: [{ item, field, secret }], token? }      field: "<field>" or "<section>/<field>"
plan     { provider, keyName, item, rotateDays?, mode: "manual" | "agent", value? }
```

### Key plans

A plan is the owner's signature under "this provider's key is kept in that item and rotated that often". The key
always reaches the gateway through the vault and the sync.

- `manual`: the owner made the key and pasted it into the app. It arrives sealed (`KEY_VALUE`), is stored in the
  plan's item (the field that secret is already read from when it is mapped to that item, else `credential`), mapped to
  the provider's secret and dropped. When the rotation is due the plan
  waits for the owner's next key.
- `agent`: a key agent, a browser session that runs outside this Worker, makes the key. It reads the plans that
  wait (`GET /keys/agent/plans`, with the configuration key), and answers `POST /keys/agent/plans/<id>/result` with
  `{state: "waiting", handoff}` when the owner has to sign in (the app shows that page), `{state: "failed", detail}`,
  or `{state: "created", value}` with the key sealed as `KEY_VALUE`. Agent plans are taken only with
  `KEY_AGENT_TOKEN_SHA256` set and for providers listed with `"automated": true`. This package has no agent.

A vault the service account cannot write takes no plans: there is nowhere to keep a new key.

### 1Password

`src/index.ts` reads no password manager and has no dependency. A deployment that connects 1Password installs the
SDK, builds its loader and names the other entry point:

```
bun install                  # or: npm install --no-save @1password/sdk@<the version in package.json>
bun run build:1password      # writes src/generated/op-core.mjs from @1password/sdk-core
```

```jsonc
"main": "src/with-1password.ts",
"compatibility_flags": ["nodejs_compat"],
"alias": { "@1password/sdk-core": "./src/generated/op-core.mjs" }
```

1Password publishes the SDK's core as WebAssembly with a Node.js loader; the script changes only how the module is
loaded, so it runs in a Worker (about 4 MB compressed: a paid Workers plan). Create the service account for a vault
that holds the gateway's keys and nothing else: a service account's vault access cannot be changed later, and
whatever it can read, this Worker can read. Give it write access if key plans should store keys there. Names in a
mapping may hold letters, digits, spaces, `-`, `_` and `.`, as 1Password's secret references do.

## Key pools (optional)

The gateway can hold several keys per provider in pools (the gateway's README, "Key pools"): production and test
apart, subscription and gifted quota used before paid keys. With `POOL_STORE` the pools are kept here, and a coding
agent maintains them through the shipkey plugin; every change waits for the owner's passkey. `src/pools.ts`.

| Endpoint | Who | |
|---|---|---|
| `GET /pools` | a gateway token (as `/requests`) | the pools now, with the fields the gateway ignores (`credit`, `window`, `limit`, `terms`, `note`) |
| `POST /pools/changes` | a gateway token | proposes one change; answers its id, check code and approval link, and mails the owner |
| `GET /pools/changes/<id>` | anyone with the id | its state |

```
{op: "add",    pool, provider, origin: "test" | "prod", member: {id, secret, kind: "plan" | "credit" | "paid", account?, weight?, creditExpires?, credit?, window?, limit?, terms?, note?}}
{op: "set",    pool, member: "<id>", fields: {kind?, account?, weight?, creditExpires?, paused?, credit?, window?, limit?, terms?, note?}}   null clears a field
{op: "remove", pool, member: "<id>"}
```

- A change is approved on the same page and with the same endpoints as a product token request
  (`/approvals/find`, `/actions/options`, `/actions/act`, by check code). The passkey signs the change's id and the
  hash of its canonical form, so a signature approves that change and nothing else.
- On approval the change is applied to the pools of that moment and checked again with the gateway's own rules: one
  pool per provider and origin, a secret in pools of one origin only. A change that no longer fits is refused then.
- A member names a gateway secret, never a key: it must be one of `GATEWAY_KEYS` (which the vault sync writes) or
  `POOL_SECRETS`. A member's `secret` cannot be changed; remove it and add another.
- The new pools are signed with `PROVISION_SIGNING_KEY` (over `shipkey-pools:v1.` + the document, so a pools signature
  can never pass for a token) and written to `POOL_STORE` under `POOL_STORE_KEY`. The scheduled run writes them again,
  so a failed write (`error: "store_pending"`) is made good within 30 minutes. The gateway lists this provisioner's
  public key in `POOL_PUBLIC_KEYS`.

## Approving

The notice links to the approval page with the check code in the URL fragment. The page shows the plan (product,
Worker, secret, providers, lifetime, audience, who asked); the passkey challenge is
`sha256("shipkey-provisioner:v1\n<action>\n<request id>\n<plan hash>\n<nonce>")`, one-time and valid for 5 minutes, so a
signature approves this plan of this request and nothing else. The same page lists product tokens (behind a passkey)
and revokes them.

## Revocation

`GET /revoked` lists revoked product tokens that have not expired, in the gateway's format. Point the gateway at it,
or merge it into the issuer's list with the issuer's `REVOCATION_UPSTREAMS`, so the gateway keeps reading one list.

Products run on these tokens for months, so their traffic should not stop when that list cannot be read. Bind the
gateway's `REVOCATIONS` KV namespace here too and give this provisioner its own `REVOCATION_STORE_KEY` (the issuer
writes under another): the revoked ids are then written there on every revocation, replacement and failed write, and
on every scheduled run, and the gateway reads them through its binding (the gateway's README, "Revocation"). A
revocation whose write to the store fails answers `storePending`; the next scheduled run writes it.

## Configuration

| Variable | |
|---|---|
| `BASE_PATH` | Where it is mounted (default `/provision`). |
| `RP_ID`, `ORIGIN`, `APPROVE_URL` | The passkey relying party (share the issuer's), the page origin and the link in notices. |
| `APPROVERS` | Passkeys that may approve: `[{id, name, publicKey}]`, as the issuer's `/register` shows them. |
| `ANDROID_APPS` | Optional. The Android builds whose passkey signatures count, as in the issuer's setting of the same name. |
| `REQUESTER_PUBLIC_KEYS`, `REQUESTER_AUDIENCE` | Whose gateway tokens may ask. |
| `GATEWAY_AUDIENCE` | `aud` of product tokens (the gateway's `GRANT_AUDIENCE`). |
| `PROVIDERS` | Gateway routes a product may be given. |
| `PROTECTED_WORKERS` | Workers never written to. |
| `MAX_DAYS` | Longest product token (default 365, at most 730). |
| `REVOCATIONS`, `REVOCATION_STORE_KEY` | Optional Workers KV binding shared with the gateway, and the key this provisioner writes its revoked token ids under (default `revoked`; "Revocation" above). |
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_PROVISION_TOKEN` | The account, and a token that may write Worker secrets (secret). |
| `NOTIFY_EMAIL_TOKEN`, `NOTIFY_FROM`, `NOTIFY_FROM_NAME`, `NOTIFY_TO` | Approval notices through Cloudflare Email Sending. |
| `NOTIFY_LOCALE` | `zh` for notices in Chinese (default English). The page follows the browser's language and has a switch. |
| `NOTIFY_ASSETS_URL` | Where the mails' icons are served: the lockup, permission tiles and row icons as PNGs (mail clients do not show SVG). Default `https://shipkey.dev/brand/mail`. A mail client fetches them when a mail is opened, so that host sees the request (not the mail). To serve them yourself, copy [shipkey.dev's `public/brand/mail/`](https://github.com/chekusu/shipkey.dev/tree/main/packages/web/public/brand/mail) to any static host and set its URL. |
| `PROVISION_SIGNING_KEY` | Ed25519 private key, PKCS#8 (secret). Its public key is at `/jwks.json`. |
| `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_PRIVATE_KEY` | App Store Connect API key, Admin or App Manager (the `.p8` is a secret). Without it `apple` requests cannot be approved. |
| `ASC_API` | Default `https://api.appstoreconnect.apple.com`. |
| `APPLE_TEAM_ID`, `APPLE_TESTERS` | Default team of a release app; internal testers (emails of team users). |
| `BACKEND_RUNNER_TOKEN_SHA256` | sha256 (base64url) of the TYO runner's token. Without it `backend` requests are refused. |
| `CLOUDFLARE_REGISTRAR_TOKEN` | A token that may check and register domains (Registrar write) and nothing else (secret). Without it `domain` requests are refused. |
| `DOMAIN_MAX_TOTAL_USD` | The most one domain plan may cost for its whole term (default 100). |
| `HAYABUILD_API`, `HAYABUILD_OPERATOR_TOKEN`, `HAYABUILD_USER_ID`, `HAYABUILD_ASC_KEY` | Where release apps are registered, the operator token (secret), for whom, and with which of Hayabuild's keys (default `chekusu`). |
| `GATEWAY_WORKER`, `GATEWAY_KEYS` | The Worker a connected vault is copied into, and the provider keys it holds: known ids (`"openai"`, `"gemini"`, ...; `src/vault.ts`) or `{id, name, secret, console, permissions, automated}`. Without them no vault can be connected. |
| `CLOUDFLARE_GATEWAY_TOKEN` | Optional secret: a token that may edit `GATEWAY_WORKER` and nothing else. The sync writes with it instead of `CLOUDFLARE_PROVISION_TOKEN`. |
| `ISSUER_DB` | The issuer's D1 database (a binding): paired devices are read from it. |
| `VAULT_SEAL_KEY` | Optional secret the configuration key is derived from (default: `PROVISION_SIGNING_KEY`). |
| `POOL_STORE`, `POOL_STORE_KEY` | KV binding the signed pools are written to (the gateway's `POOL_STORE`) and the key (default `pools`). Without it no pool change is taken. |
| `POOL_PROVIDERS` | The gateway routes a pool may be for (default `PROVIDERS`). |
| `POOL_SECRETS` | Gateway secrets a member may name besides those in `GATEWAY_KEYS`. |
| `DEPLOY_RULES_STORE`, `DEPLOY_RULES_STORE_KEY` | KV binding the signed deploy rules are written to (the issuer's `DEPLOY_RULES_STORE`) and the key (default `deploy-rules`). Without it `deploy` requests are refused. |
| `CLOUDFLARE_DEPLOY_TOKEN` | Optional secret: Workers Scripts Write and Zone Read, for the deploy steps (default `CLOUDFLARE_PROVISION_TOKEN`). |
| `DEPLOY_GIT_SOURCES` | `{"<server URL>": "<Hayabuild source id>"}`: the servers deploys are offered for (default `{"https://github.com": "", "https://git.chekusu.com": "forgejo"}`). |
| `KEY_AGENT_TOKEN_SHA256` | sha256 (base64url) of the key agent's token. Without it no agent plan is taken. |

## Deploy

Copy `wrangler.jsonc` into your own deployment, create the D1 database, apply the migrations, deploy, then
`openssl genpkey -algorithm ed25519 | npx wrangler@4 secret put PROVISION_SIGNING_KEY` and add the public key from
`/jwks.json` to the gateway's `GRANT_PUBLIC_KEYS`.

## Develop

```
bun test   # in packages/provisioner
```
