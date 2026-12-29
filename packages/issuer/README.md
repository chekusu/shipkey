# shipkey issuer

A Cloudflare Worker that hands cloud coding environments (Claude Code on the web, Codex, …) **short-lived,
revocable credentials after their owner approves them once with a passkey**. It is the issuer the
[gateway](../gateway/README.md) trusts: it signs the gateway tokens and publishes the revocation list.

Like the gateway, this is something you deploy in your own Cloudflare account, with your own configuration. Nothing in
this package knows your domains, services or approvers.

## How a grant works

```
environment                         issuer                                owner (approval page)
  POST /grants {env} ─────────────▶ pending; returns id, claim, check code
  prints the check code  ·································▶ types the code, approves with Face ID
                                                         ◀── POST /grants/<id>/approve (passkey assertion)
  GET /grants/<id> (x-grant-claim) ▶ issued once: grant token, gateway token, JWT (12 h)
  POST /grants (x-cloud-grant-token)▶ renewed without the owner for renewDays (7 days)
```

- **Check code.** The requester prints an 8-character code (and a link that carries it); the approval page never lists
  it, so approving means opening the code your own session shows. A wrong code is refused and counted; it never
  closes the request (a grant id is no secret), and guessing is throttled per client. Only a request that proves its
  environment (environment key, grant token) gets it mailed.
- **Passkey.** The challenge an approver signs is a hash of the action, the grant, its environment, the manifest's
  hash and a one-time nonce, so a signature cannot approve another request or another manifest, and is good once.
- **Renewal.** Inside the approved window and while the manifest is unchanged, a request carrying the current grant's
  token (a running container) or the **environment key** (handed out once at approval; a new container of the same
  environment) is approved at once. Anything else waits for the owner again.
- **Limits on renewal.** A grant renews **once** with its token: a second renewal of the same grant answers
  `409 already_renewed` and is reported to the owner, because it means the token is used in two places (or a container
  retried; it then renews with the environment key). An environment holds at most `MAX_LIVE_GRANTS` (60) live grants
  at a time; beyond that a request answers `429 too_many_live_grants`, so neither a loop nor a stolen credential can
  mint without end (Cloudflare caps the tokens of an account). A renewal that was approved by itself and not collected
  within an hour lapses.
- **Waiting requests.** A request of an environment approved before waits for a day (`KNOWN_TTL_HOURS`), at most ten
  per environment. Every new container of an environment asks once when the manifest changes: the owner is mailed
  once per environment, and approving one request approves the others that came with the same environment key.
- **Strangers.** A request with neither is anonymous: it gets a free environment name, waits in its own, smaller
  queue (per client address, an IPv6 /64 counting as one, and per hour) and lapses after 30 minutes. The queue is
  small and shared, so whoever can reach the issuer can keep it full for a while: an issuer on the open internet
  hands new environments an enrolment code (below), or sets `ANONYMOUS_REQUESTS` to `false`.
- **Revocation.** Revoking ends every live grant of the environment, its waiting requests and its environment key,
  and changes its per-environment seal keys.
  Grant tokens stop at once; the ids are published at `/revoked` until the grants expire (and written to the
  `REVOCATIONS` store when the deployment has one), and the gateway refuses their gateway tokens within about two
  minutes. Minted Cloudflare tokens and Tailscale keys are deleted. A JWT
  already handed out cannot be recalled: services that accept it check only the signature and `exp`, so it lives
  until the grant's expiry. Keep `tokenHours` short when the manifest has `jwt`.

## API

Paths are relative to `BASE_PATH` (default: the root).

| | |
|---|---|
| `POST /grants` | `{"env", "note", "why", "account", "profile", "capabilities"}` → `201` with `id`, `status`, `code`, `claim`. Headers `x-cloud-grant-token` (or `Authorization: Bearer`) or `x-cloud-env-key` renew. `profile` asks for a profile of the manifest, `capability` for a capability (below); `x-cloud-enroll-code` is a new environment's enrolment code (below). |
| `GET /grants/<id>` | Header `x-grant-claim`. While pending: the status. Once approved: issues, once, `token`, `gatewayToken`, `jwtToken` and their expiry. With `x-grant-partial: 1` a Cloudflare token that cannot be minted right now is reported as `"cloudflare": "failed"` and everything else is issued; without it the claim answers 502 and is tried again. |
| `POST /grants/<id>/mint/<cloudflare\|tailscale>` | With the grant token: mints a credential the claim left out (`"failed"`, or `"on_demand"` under `MINT_ON_DEMAND`). Once per grant and kind; it expires with the grant. |
| `GET /services/<service>/env` | With the grant token: the values the grant reads, `KEY='value'` lines (`?format=json` for JSON). |
| `GET /services/<service>/keys/<KEY>` | One value. |
| `POST /admin/enroll[/options]` | Behind a passkey: `{"profile", "hours"}` → a one-time enrolment `code` for a new environment (24 hours by default, at most 168). |
| `GET /revoked` | `{"revoked": [ids]}` for the gateway's `REVOCATION_URL`. Cached 30 s. |
| `GET /jwks.json` | The public keys the issuer's JWTs verify with (EdDSA). |
| `GET /keys.json` | Every public key by what it signs, raw base64url: `{"gateway": […], "jwt": […], "sign": […]}`. |
| `POST /approvals/find` | `{"code"}` → the waiting request with that check code. |
| `POST /grants/<id>/<approve\|reject\|revoke>/options` | WebAuthn request options (`{"code"}` to approve). Only the approve options, which need the check code, describe the request. |
| `POST /grants/<id>/<approve\|reject\|revoke>` | `{"code", "credential"}`: the assertion. Approving returns `envKeyValue` once. |
| `GET /` | The approval page: type a check code, approve or reject with a passkey; list grants and revoke. |
| `POST /admin/list/options`, `POST /admin/list` | Every grant of the last 30 days and every live one, behind a passkey assertion. |
| `GET /register` | A page that creates an approver passkey and shows what to add to `APPROVERS`. |
| `GET /.well-known/apple-app-site-association` | At the domain's root: the apps in `APPLE_APP_IDS`, for passkeys (`webcredentials`) and approval links (`applinks`). `404` when none is configured. |
| `GET /config-key.json` | The public key secrets are sealed to for `<NAME>_SEALED` settings ("Sealed settings" below). `404` without `SEAL_ROOT_KEY`. |
| `GET /pair` | The pairing page: says how to pair the app, and pairs a device key with a passkey when the app opens it. |
| `POST /devices/pair/options`, `POST /devices/pair` | `{"publicKey", "name"[, "credential"]}`: an approver's passkey pairs a device (its P-256 key, SPKI base64url). |
| `POST /devices/<id>/remove[/options]` | An approver's passkey removes a paired device. |
| `POST /app/inbox` | Signed by a paired device: the requests and deploy approvals that wait, and the paired devices. Its body may report the device's push token (`pushToken`, `bundleId`, `pushEnvironment`). |
| `POST /app/unpair` | Signed by a paired device: forget it. |
| `GET /.well-known/shipkey.json` | At the domain's root: what this deployment is (name, relying party, origin, where the API is), for an app that pairs with it. |
| `GET /healthz` | Says the issuer is up. |
| `POST /oauth/token` | A [workload authorization grant](#workload-authorization-grant) (`grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer`, `assertion`, `resource`) → an access token naming the agent, for 5 minutes. |
| `GET /.well-known/oauth-authorization-server{base}`, `GET /.well-known/oauth-protected-resource{base}[/mcp]` | At the domain's root, with `WAG_ISSUERS` set: the authorization server's metadata (RFC 8414, with the WAG grant profile) and the API's and MCP server's (RFC 9728). |
| `POST /mcp` | A remote MCP server (Streamable HTTP, stateless): the agent's requests as tools. It never hands out a credential ("MCP" below). |

## Configuration

| | |
|---|---|
| `DB` | D1 database; apply `migrations/` with `wrangler d1 migrations apply`. |
| `GRANT_MANIFEST` | What every grant gives (below). |
| `APPROVERS` | `[{"id", "name", "publicKey"}]`: credential id and SPKI public key (base64url) from `/register`. ES256 and Ed25519. Optional `"person"` and `"role"` ("Several people" below). |
| `MEMBER_PROFILES` | Optional: the manifest profiles a member may approve for their own environments ("Several people" below). Default none. |
| `RP_ID`, `RP_ORIGIN` | The passkeys' relying party, and the approval page's origin (default `https://<RP_ID>`). |
| `ISSUER_URL` | `iss` of the JWTs. |
| `GRANT_SIGNING_KEY` | Secret: Ed25519 private key, PKCS#8 (PEM or base64). Signs gateway tokens, and everything else unless the next two are set. |
| `JWT_SIGNING_KEY`, `CI_SIGNING_KEY` | Secrets, optional: a key of their own for the JWTs and for `/ci/sign` ("One key per purpose" below). |
| `JWT_COMBINED` | `false`: no JWT that names every audience, only `jwtTokens` (one per audience). |
| `GRANT_PREVIOUS_PUBLIC_KEYS` | Public keys still published during a rotation. |
| `GATEWAY_AUDIENCE` | `aud` of gateway tokens. |
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_ISSUER_TOKEN` | Secret token with "API Tokens Write": mints the manifest's `cloudflare` token (and its R2 S3 credentials). |
| `TAILSCALE_OAUTH_CLIENT_ID`, `TAILSCALE_OAUTH_CLIENT_SECRET` | Secrets: an OAuth client with `auth_keys` that owns the manifest's `tailscale` tags. |
| `SEAL_ROOT_KEY` | Secret, at least 32 characters: derives the manifest's `seal` keys. Losing or changing it changes every seal key of every version, so nothing sealed before can be opened. To rotate one key, raise its version in the manifest instead (below). |
| `NOTIFY_TO`, `NOTIFY_FROM`, `NOTIFY_FROM_NAME`, `NOTIFY_EMAIL_TOKEN` | Approval notices through Cloudflare Email Sending (the token is a secret). |
| `NOTIFY_LOCALE` | `zh` for notices in Chinese (default English). The pages follow the browser's language and have a switch. |
| `NOTIFY_ASSETS_URL` | Where the mails' icons are served: the lockup, permission tiles and row icons as PNGs (mail clients do not show SVG). Default `https://shipkey.dev/brand/mail`. A mail client fetches them when a mail is opened, so that host sees the request (not the mail). To serve them yourself, copy [shipkey.dev's `public/brand/mail/`](https://github.com/chekusu/shipkey.dev/tree/main/packages/web/public/brand/mail) to any static host and set its URL. |
| `ALERT_EVENTS` | Which alerts are mailed to `NOTIFY_TO` (below). Unset: all but `ci_token`. |
| `MAX_LIVE_GRANTS`, `KNOWN_TTL_HOURS` | Live grants per environment (default 60); hours a known environment's request waits (default 24). |
| `ANONYMOUS_REQUESTS` | `false`: a request from an environment the issuer does not know is refused unless it carries an enrolment code. Default: accepted, into the strangers' queue. |
| `MINT_ON_DEMAND` | `true`: the claim mints no Cloudflare token and no Tailscale key; the grant asks for them at `/grants/<id>/mint/<kind>` when it needs them. Only for clients that do. |
| `REVOCATION_UPSTREAMS` | While moving from another issuer: its revocation list URLs. `/revoked` then lists theirs too (503 when one cannot be read), so the gateway reads one list. |
| `REVOCATIONS`, `REVOCATION_STORE_KEY` | Optional Workers KV binding shared with the gateway, and the key this issuer writes under (default `revoked`). The revoked ids are written there on every revocation and every scheduled run, so the gateway can read them without reaching the issuer (the gateway's README, "Revocation"). A revocation whose write fails answers `storePending` and is written by the next run. |
| `DEPLOY_RULES_STORE`, `DEPLOY_RULES_STORE_KEY`, `DEPLOY_RULES_KEYS`, `DEPLOY_RULES_ISSUER` | Optional: the KV binding the provisioner writes its signed Hayabuild deploy rules into, the key (default `deploy-rules`), the provisioner's public keys they must be signed with, and the Hayabuild API they take tokens from (default `https://api.haya.build`). "Provisioned deploy rules" below. |
| `APNS_KEY` (secret) or `APNS_KEY_SEALED`, `APNS_KEY_ID` | Optional. Apple's push key (`.p8`), as a Worker secret or sealed ("Sealed settings" below), and its id: paired devices get a push where a mail is sent ("Paired devices" below). |
| `APPLE_APP_IDS`, `APPLE_APP_LINK_PATHS` | Optional. `["<team id>.<bundle id>"]`: the native apps that may use this domain's passkeys and open its approval links ("A native app" below); more link paths, e.g. `"/provision/*"`. |
| `PUSH_RELAY_URL` | Optional. A [push relay](../push-relay/README.md) for devices of an app whose push key this deployment does not hold (a [node](../node/README.md) with the published app): the app hands in a relay ticket (`pushTicket` on `/app/inbox`) instead of its token, and a push carries only the ticket and the kind. |
| `WAKE_PR` | Optional. `owner/repo#number`: the pull request on which a decided request is noted, which wakes the session waiting for it ("Waking the session that waits" below). |
| `PUSH_RELAY_HOST` | Optional. A host name routed to this Worker (e.g. `push.example.com`) on which it serves the [push relay](../push-relay/README.md) with its own push key (`APNS_KEY` or `APNS_KEY_SEALED`, `APNS_KEY_ID`) for the apps in `APPLE_APP_IDS` (one team). Only the relay answers there. The ticket key is derived from `SEAL_ROOT_KEY`, so replacing that key voids the tickets and the apps register again. |
| `GATEWAY_URL`, `DEPLOYMENT_KIND` | Optional. Named in `/.well-known/shipkey.json` (`gateway`, `kind`: `workers` or `node`) for apps and plugins. |
| `PROVISIONER_URL` | Optional. Where this deployment's [provisioner](../provisioner) answers, e.g. `https://issuer.example.com/provision`. `/.well-known/shipkey.json` names it, and a paired app reads the vault connection and key plans there (it takes the address only on the issuer's own origin). |
| `WAG_ISSUERS` | Optional. The agent platforms whose workload authorization grants are accepted ("Workload Authorization Grant" below). Unset: none, and the OAuth endpoints answer 404. |
| `MCP_AUTH` | `required`: `/mcp` answers a request that proves no identity with `401` and a `WWW-Authenticate` pointing at the metadata, so an MCP client starts MCP authorization. Default: such a request is served as a stranger. |
| `APPROVE_URL`, `BASE_PATH`, `ANONYMOUS_TTL_MINUTES`, `RATE_LIMITER`, `CLOUDFLARE_API`, `TAILSCALE_API` | Optional. |
| `<SERVICE>__<KEY>` | Secrets: the values grants read, e.g. `WORKSPACE__SHARED_TEST_TOKEN` for `read.keys.workspace`. |

### The manifest

```jsonc
{
  "tokenHours": 12,          // lifetime of one grant's credentials (1-72)
  "renewDays": 7,            // how long one approval renews (1-30)
  "read": { "keys": { "workspace": ["SHARED_TEST_TOKEN"] } },
  "gateway": { "providers": ["openai", "gemini"] },
  "jwt": { "audiences": ["registry.example.com"] }
}
```

An approval signs the manifest's hash. Editing it means every environment is approved again, which is the point:
nobody gets more than what was approved.

```jsonc
  // an account API token with these permission groups (by name), expiring with the grant
  "cloudflare": [
    { "scope": "account", "permissions": ["Workers Scripts Read"] },
    { "scope": "zones", "permissions": ["DNS Read"] },
    { "scope": "r2-bucket", "bucket": "my-bucket", "permissions": ["Workers R2 Storage Bucket Item Read"] }
  ],
  // an ephemeral, pre-approved, reusable auth key with these tags
  "tailscale": { "tags": ["tag:agents"] },
  // a 32-byte encryption key per name (base64url, under sealKeys.<name>); see "Seal keys"
  "seal": {
    "names": ["notes"],                                    // version 1, the same in every environment
    "keys": [
      { "name": "browser-profile", "version": 2,           // rotated: raise the version
        "previous": [{ "version": 1, "until": "2027-01-10" }] },   // still opens version 1 until then
      { "name": "scratch", "scope": "env" }                // a key of its own for each environment
    ]
  }
```

Without the issuer secrets for them, the grant reports these as `not_configured`. Minted Cloudflare tokens of
expired and revoked grants are deleted by the scheduled sweep (Cloudflare keeps expired tokens listed until then).
The sweep also lists the account's tokens and deletes any that is named after one of this issuer's grants
(`grant <env> <grant id>`) but that the grant does not record: a token minted for a claim whose record was lost.

### Profiles

One manifest for every environment means every environment holds everything: the session that only needs the
browser profile's key also holds the deploy token. A manifest can name profiles, each a whole manifest of its own
(nothing is inherited, so what a profile gives is read in one place):

```jsonc
{
  "tokenHours": 12, "renewDays": 7, "gateway": { "providers": ["openai"] }, "cloudflare": [ ... ],
  "profiles": {
    "browser": { "tokenHours": 12, "renewDays": 7, "seal": { "keys": [{ "name": "browser-profile", "scope": "env" }] } },
    "deploy":  { "tokenHours": 2,  "renewDays": 1, "cloudflare": [ ... ] }
  }
}
```

A request says which it wants: `POST /grants {"env", "profile": "browser"}`. The approval page shows the profile and
exactly what it gives, and the passkey signs that. The environment key remembers the profile it was approved for:
renewals that name no profile stay in it, and a request for another profile waits for a new approval. An approval
for one profile is never one for another, and changing one profile only makes its own environments ask again. A
request without `profile` from an environment that has none gets the manifest itself, as before.

### Capabilities

A capability is something only some environments need for some tasks (sending mail, writing one zone's DNS): a grant of
its own next to the environment's grant, so the shared manifest stays small and stable.

```jsonc
"capabilities": {
  "email-send": { "mode": "standing", "description": "Send mail from the product domains",
                  "effect": "sends mail as the product domains", "worst": "a wrong mail reaches customers", "tier": "red",
                  "cloudflare": [{ "scope": "account", "permissions": ["Email Sending Write"] }] },
  "zone.write": { "mode": "once", "tokenHours": 2, "cloudflare": [{ "scope": "zones", "permissions": ["DNS Write"] }] }
}
```

`POST /grants {"env", "capability": "email-send", "note": "why"}` with the environment's key or a live grant token of it
(a stranger cannot ask for one). It waits for the owner's passkey like any request; the approval page and the mail name
the capability, its description and exactly what it gives. The claim carries only what the capability's manifest lists.

- `standing`: the approval is remembered for that environment and that capability (`env_caps`) for `renewDays`; its other
  containers get it by themselves while the capability's manifest is unchanged.
  The environment key (or an agent's workload authorization grant) asks as often as its containers need. A grant
  token proves less: the environment's own grant gets each standing capability once while that one is live, and the
  capability's grant renews once with its own token; a second ask answers `409 capability_already_given` (or
  `already_renewed`) and is reported to the owner, like a second renewal.
- `once` (default): only this request, collected within 30 minutes, never renewed.

Approving a capability never touches the environment key, and changing or adding one capability never makes an
environment ask again for its grant or its other capabilities. Revoking the environment ends its capabilities too.
`mode` and `description` are not part of the hash: a capability changed from `standing` to `once` keeps existing
approvals until their window ends.

#### What approving does, and how risky it is

`effect` says in plain words what approving does, `worst` the worst that can happen with it, and `tier` how careful the
approver must be: `green` (read-only or undone easily), `yellow` (writes or spends within a limit) or `red` (spends,
publishes, cannot be undone or changes access). A capability without a tier is `red`. The approval page and the mail
lead with them, before the agent's reason and the technical detail: the mail's subject is `[tier] effect (env)`, and on
the page a red capability's detail is folded and must be opened before the approve button works. None of the three is
part of the hash: rewording them, or rating a capability, asks nobody again.

A `green` standing capability is kept by use: each time the environment uses it (its own grant is collected, or the
environment's grant that carries it), its window moves to a full `renewDays` from then, up to 90 days after the approval
that gave it. Yellow and red capabilities keep the window they were approved with.

#### Several people

Without more, every entry in `APPROVERS` may approve everything. To let colleagues answer for their own environments and
keep the rest for yourself, name whose each passkey is and give the colleagues the role `member`:

```json
"APPROVERS": [
  { "id": "…", "name": "Ann", "publicKey": "…", "person": "ann" },
  { "id": "…", "name": "Ben's phone", "publicKey": "…", "person": "ben", "role": "member" },
  { "id": "…", "name": "Ben's laptop", "publicKey": "…", "person": "ben", "role": "member" }
],
"MEMBER_PROFILES": ["member"]
```

| Request of a member's environment | Who approves |
|---|---|
| Renewals inside an approved window | nobody, as before |
| `green` and `yellow` capabilities, and a grant with a profile in `MEMBER_PROFILES` | the member |
| `red` capabilities (asked for, or ticked on a grant), any request that declares a `spend`, any other profile | the member confirms, an owner approves |
| Deploys, and everything at the provisioner | an owner |

- **Confirming** (`POST /grants/<id>/confirm`) is a passkey signature over the same request. It gives nothing: it says
  the request is the member's and wanted, and only then are the owners told. An owner may approve without waiting for it.
  After it the agent can no longer change its reason.
- **Whose an environment is** follows from a signature: the member who made its enrolment code, or who first confirmed or
  approved its request with the check code. The `account` an agent sends is a label and decides nothing. Environments from
  before belong to the owners. Each person needs environments (and environment keys) of their own: people who share one
  cannot be told apart.
- A member sees, rejects and revokes only their own environments, and pairs and removes only their own phones. Mail goes
  to `NOTIFY_TO`, once an owner is needed; a member is told by push.
- A member's `/app/inbox` also has `decided`: how their requests of the last 14 days ended (`approved`, `rejected` or
  `lapsed`), by whom and when.
- A new environment's key is shown to whoever approves it. Let members enrol with a profile of `MEMBER_PROFILES`, so they
  approve and see it themselves; when an owner approves the first request, the owner has to hand the key over.
- **Removing somebody**: take their entries out of `APPROVERS`. Their phones stop working at once, their environments
  renew nothing any more, and the next scheduled run revokes them. Renaming a `person` does the same.
- The list is configuration on purpose: whoever can write the database must not be able to add an approver. A role that
  is neither `owner` nor `member`, or a list without an owner, is refused.
- The shared `seal` keys and buckets of the base manifest reach every environment that gets it. Give members a profile
  without what only the owners' environments should open.
- The provisioner has its own `APPROVERS`; only the owners in it count. Give an owner the same `person` in both, or
  their phone is not recognised there.

#### Weekly digest

On Mondays, the first scheduled run at or after 00:00 UTC (09:00 in Tokyo) mails the owner one look back over the last 7
days: approvals by tier and by approver, requests that waited and how they ended (rejected, lapsed, still waiting),
grants that renewed by themselves, the busiest environments, the standing capabilities held and which end within a week.
It goes out once a week (table `digests`); a failed send is tried again by the next run. Usage of what was granted
(gateway calls, mail sent) is not known to the issuer, and the digest says so.

#### Chosen on the approval page

The standing capabilities are also what the owner picks for an environment when approving its grant, so each
environment holds only what it needs and the shared manifest can keep just what every session needs at start:

- A grant request may name the standing capabilities its session would like: `POST /grants {"env", "capabilities":
  ["asc.api"]}`. They grant nothing by themselves; unknown names are dropped.
- `POST /approvals/find` answers, for an environment's request, `choices`: every standing capability with what it gives,
  its state for this environment (`held`, `changed` since its approval, `none`), whether the session asked for it, and
  whether it starts ticked (held, changed, asked for, or `"default": true` for an environment never approved before).
- The approval sends the ticked list with both steps: `POST /grants/<id>/approve/options {"code", "capabilities": [...]}`
  and `POST /grants/<id>/approve {"code", "capabilities": [...], "credential"}`. The passkey signs the list with each
  capability's current hash (the challenge's manifest line becomes `<grant hash>\ncapabilities:<digest>`), so another
  list, or a capability changed in between, does not verify. The environment then holds exactly that list (`env_caps`),
  each for its own `renewDays`; unticking one takes it away for new grants (issued ones keep it until they expire).
  An approval without `capabilities` (an older approval app) leaves what the environment holds as it is.
- The environment's own grant carries every standing capability it holds, folded into its credentials (gateway
  providers, JWT audiences, Cloudflare policies, seal keys, read keys joined; lifetimes stay the grant's). The claim says
  which in `capabilities: {"held": [...], "changed": [...]}`. A capability changed since its approval is left out until
  it is approved again (`changed`), and the grant and the other capabilities renew as before; adding a capability to the
  manifest changes nobody's grant.
- A capability's own request (`"capability"`) still works as before, for `once` capabilities and for asking one
  standing capability between approvals.

### Why the agent asks

A request may carry `why` (up to 500 characters: why this environment needs the grant now, in the agent's own words, such as "new product Tuwa: DNS and mail") and `account` (the account the environment belongs to; a label like the environment name, not proof). The approval mail leads with them, and the approval page and app show them first. An agent that asked without a reason explains a waiting request with `POST /grants/<id>/why {"why"}` and the request's claim (`x-grant-claim`); a request that was mailed without a reason is then mailed and pushed once more, with it.

### What it costs

A request that spends says so apart from its reason, so the approver reads the amount and not a paragraph:
`POST /grants {"title": "Render test", "spend": {"limitUsd": 8, "estimateUsd": 5, "services": ["runpod", "fal"]}, ...}`.
`title` is the task in a few words (80 characters); `limitUsd` the most it will spend, `estimateUsd` what it expects,
`services` where, as gateway provider names. A malformed `spend` is refused (`spend_invalid`). Both are written once
with the request: a reason can be added later, an amount cannot be changed under the approver. The mail's subject, the
approval page and the app lead with them. They are the agent's word: neither the issuer nor the gateway stops at the
amount, and the capability still gives every route in its manifest.

### Enrolment codes

A new environment's first request is anonymous: anyone on the internet can make one, so it is not mailed, waits an
hour at most, and shares a small queue with every other stranger. The owner can instead make an enrolment code on
the approval page (Grants → A new environment; one passkey touch) and hand it to the new environment, which sends it
as `x-cloud-enroll-code` with its first request. That request is mailed and waits like a known environment's. The
code is good for one request, expires (24 hours by default), is stored only as a hash, and approves nothing: the
request still needs the passkey. With `ANONYMOUS_REQUESTS=false` a request without a code or an environment key is
refused, so strangers cannot fill the queue or the approval page at all.

### Seal keys

A seal key lets environments keep data in shared storage (an R2 bucket, say) encrypted, so that whoever can read the
storage but holds no grant learns nothing. Each key is HMAC-SHA256 under `SEAL_ROOT_KEY` of a label made of its name,
its version and, for a per-environment key, the environment: it is stored nowhere and is the same every time it is
derived. Without the secret the grant reports `seal: "not_configured"` and `sealKeys: null`; a client must then
refuse to write in plaintext.

A grant carries, for every name:

```jsonc
"sealKeys": { "browser-profile": "<current key>" },        // what clients from before versions read
"seals": { "browser-profile": {
  "version": 2, "scope": "shared", "key": "<current key>",  // seal with this one, and write the version next to the data
  "previous": [{ "version": 1, "key": "<old key>", "until": "2027-01-10T00:00:00.000Z" }]   // only for opening old data
} }
```

**What a key does not do.** An environment that held a grant keeps the key it was given: ending or revoking the
grant takes away its access to the storage (the minted Cloudflare token is deleted), not its knowledge of the key.
And every holder of a shared key can seal data the others will open. So:

- **Rotate** a key when an environment that held it is no longer trusted (revoked after a wrong approval, a
  compromised container), or on a schedule. Raise `version` in `seal.keys` (a name listed in `seal.names` is version
  1: move it to `seal.keys`). The manifest's hash changes, so no environment gets the new key by renewing: each one is
  approved again with a passkey, and one you do not approve never holds it.
- To keep old data readable through a planned rotation, list the old version under `previous` with a date. Until
  then grants carry it for opening only; clients seal with the current key, so data is re-sealed as it is next
  written. After the date the issuer stops handing it out by itself (the manifest does not change, so no new
  approval), and clients refuse data still sealed with it. After a leak, leave `previous` out: the old data stays
  closed to everyone and is created again (sign in again).
- **`"scope": "env"`** gives each environment its own key (the environment's name is part of the label), for data that
  only that environment reads: no other environment can open it or seal something it will accept. Revoking an
  environment changes its key for good, also for whoever is approved under the same name later, so what the revoked
  one sealed cannot be opened again. Use `"shared"` (the default) only for data several environments must read.
- Version 1 of a shared key is the key issuers before versions gave for that name, so upgrading changes nothing.

### Tailscale

Revoking a grant deletes its auth key, so the environment cannot enrol new nodes. It does not remove nodes already
enrolled with it: Tailscale does not say which nodes a key enrolled, an enrolled node stays authorised after its key
expires, and tagged nodes have node-key expiry off by default. The keys are ephemeral, so a node goes away when its
container stops; a container that keeps running after its grant is revoked keeps its node until it is removed in
the Tailscale admin console (or by an automation that knows the nodes, e.g. by hostname). Give the manifest's tags
an ACL that reaches only what a grant may reach anyway.

### Notices

When an environment that was approved before has to be approved again (its window is over, or the manifest changed),
the owner gets an email with a link straight to the request (`<APPROVE_URL>#<check code>`): the page opens it, and
approving is one passkey touch. Such a request proves which environment asks (its environment key or grant token). A
stranger's request mails nobody: anyone can ask under any name, so only the asking session shows its code, as a link
to the same page.

### Alerts

Besides approval notices, the owner is mailed when something happens that should not wait for someone to read the
Worker's logs. Each alert is sent at most once an hour per environment or rule (cleanup: every six hours).

| | |
|---|---|
| `environment_approved` | A request from an environment not approved before was approved. |
| `renewal_refused` | A grant's token was used to renew a second time. |
| `limit_reached` | An environment reached its limit of live grants or waiting requests. |
| `cleanup_pending` | The sweep could not delete minted credentials of ended grants. |
| `ci_refused` | A GitHub Actions run with a valid OIDC token matched no CI rule. |
| `ci_token` | A CI run was given a Cloudflare token. Off unless `ALERT_EVENTS` lists it: every deploy would mail. |

`ALERT_EVENTS` (a list, or comma separated) replaces the default set; an empty list mails none.

### Values

The issuer does not talk to a secret manager at request time. Values grants may read are Worker secrets, written by
your deployment job from wherever you keep them (for example a 1Password service account in CI). A grant reads a
value only while both the manifest it was issued under and the current manifest list it.

### The signing key

Generate it where it is used and nowhere else, for example
`openssl genpkey -algorithm ed25519 | npx wrangler secret put GRANT_SIGNING_KEY`. It is never shown and needs no
backup: losing it only means rotating.

To rotate: add the new public key to the gateway's `GRANT_PUBLIC_KEYS` and deploy it; put the old public key in
`GRANT_PREVIOUS_PUBLIC_KEYS` and the new private key in `GRANT_SIGNING_KEY`; after `tokenHours`, remove the old key
from both. The public key of the current one is `gateway` in `/keys.json`.

### One key per purpose

By default one key signs three things: gateway tokens, the JWTs, and `/ci/sign` signatures (the messages differ, so
one can never pass for another, but whoever has the key can make all three). With `JWT_SIGNING_KEY` and
`CI_SIGNING_KEY` set, each has its own, and a leak of one leaves the other two intact:

- `/jwks.json` then lists only the JWT key (and `GRANT_PREVIOUS_PUBLIC_KEYS`), so a service that trusts the JWKS does
  not accept a JWT signed with the gateway key or the CI key.
- `/keys.json` names all three; `/ci/sign` answers its `publicKey` as before.
- A key that is set but cannot be read signs nothing (`jwt: "not_configured"`, `/ci/sign` 503); the grant signing key
  never stands in for it.

Moving an existing deployment: put the current public key in `GRANT_PREVIOUS_PUBLIC_KEYS` (JWT verifiers keep
accepting tokens issued before), set `JWT_SIGNING_KEY`, and remove the old key from the list after `tokenHours`.
For `CI_SIGNING_KEY`, whatever verifies the signatures needs the new public key first; a verifier with one pinned key
should hold two (the current and the next), or it cannot be moved without a gap.

### One JWT per audience

`jwtTokens` holds one JWT per audience of the manifest, each with a single `aud`: a service that receives its own
cannot present it to another service. `jwtToken` (also `npmToken`) is the JWT that names every audience, kept for
clients that read it; once they send `jwtTokens[<audience>]` instead, set `JWT_COMBINED=false`. A JWT cannot be
recalled before it expires; a service that wants revocation to reach it checks its `grant` claim against `/revoked`.

## MCP

`POST {base}/mcp` is a remote [MCP](https://modelcontextprotocol.io) server, so any MCP host (Codex, ChatGPT, Claude,
Cursor, ...) can ask this issuer for an approval with tools instead of a script. It is stateless Streamable HTTP: one
JSON-RPC message per POST, answered with JSON; `GET` answers 405 (no event stream), and a request from a browser page
of another origin is refused.

| Tool | |
|---|---|
| `get_deployment` | The deployment's name, where the person approves, whether new environments need an enrolment code, its profiles. |
| `request_grant` | `{why, env?, profile?, capabilities?, enroll_code?}`: a request for the environment's grant. A check code, the approval link, and a `ticket`. Asks nothing while the environment's approval holds. |
| `wait_for_approval` | `{ticket, seconds?}`: pending, approved, rejected or lapsed; waits up to 50 s while pending. |
| `add_reason` | `{ticket, why}`: the reason of a waiting request (the agent's `why`, as `POST /grants/<id>/why`). |
| `list_capabilities` | The manifest's capabilities: mode, tier, what approving does, and whether the environment holds each. |
| `request_capability` | `{capability, why}`: a standing capability for the environment. Asks nothing when it is held. |
| `get_status` | The environment's approval window, its standing capabilities, its live grants and what waits. |
| `check_deploy` | `{link}`: a deploy approval's state, from its link or `ca-…` id. Read only. |

What it leaves out is the point:

- **No credential goes through it.** It returns no grant token, gateway token, JWT, environment key or provider key, and
  it never collects a grant. The claim of a request it makes is sealed in the `ticket` (AES-GCM, with a key derived
  from `GRANT_SIGNING_KEY`), which only these tools open, and only to read the request's state, add its reason, or end
  an approved request that nobody will collect (so it does not count as a live grant). The credentials reach the
  environment as they always do: the owner gets the **environment key** when they approve a new environment and adds
  it to the environment's secrets; there the plugin's script (`shipkey-agent ensure`) gets the grant without asking
  again while the approval lasts.
- **It approves nothing.** Every request waits for the owner's passkey with its check code, exactly like one from the
  script, and goes through the same queues and limits (a stranger's request lapses after 30 minutes; with
  `ANONYMOUS_REQUESTS=false` it needs an enrolment code).
- **It knows an environment by what the script sends**: `x-cloud-env-key`, or a live grant token in
  `x-cloud-grant-token` (or `Authorization: Bearer`), and a new environment's `x-cloud-enroll-code` (or the tool's
  `enroll_code`). A host sends them as headers of the server: the plugin's MCP settings read them from
  `SHIPKEY_ENV_KEY`, and in Claude Code on the web the network secret for the issuer's host adds the key by itself.
  Without them the caller is a stranger: it can ask for a grant and read `get_deployment`, nothing else.
  `list_capabilities`, `request_capability` and `get_status` answer only an environment that proves itself.
- A capability of mode `once` belongs to the one request that collects it, so the tools refuse it: ask for it with
  `shipkey-agent need <name>` where the commands run.

Requests from hosted clients (ChatGPT, say) come from their provider's addresses, so the per-IP limits (`RATE_LIMITER`,
the strangers' queue) are shared by everyone who uses the issuer through that provider. That is fine for one person's
deployment; a shared one should ask for enrolment codes.

## Workload Authorization Grant

Agent platforms give each agent a short-lived identity of its own: a JWT signed by the platform, the
[Workload Authorization Grant](https://datatracker.ietf.org/doc/draft-carleton-workload-authz-grant/) (WAG). Claude
Managed Agents and Claude Tag issue them. The issuer accepts one in place of an environment key or an enrolment code:
**the grant says who the agent is; the owner's passkey still decides what it gets.**

```
agent (its platform)                         issuer                                owner
  POST /oauth/token  assertion=<WAG> ──────▶ checks it, once → access_token (5 min, no refresh token)
  POST /grants  Authorization: Bearer … ───▶ environment wag-<registration>-<hash of sub>
                                             first time: waits, mailed with the agent's nickname ──▶ passkey
                                             inside the approved window: approved by itself
```

- **Trust is per platform, made once.** `WAG_ISSUERS` lists the Workload Identity Providers you trust. No agent is
  registered: a new agent of a trusted platform is accepted on its first grant (up to `maxAgents`), as a new
  environment that waits for your passkey like any known environment's request (mailed, not in the strangers' queue).
- **What an agent gets is what you approve.** The access token holds no credential and approves nothing; it only says
  which agent asks. Each agent is an environment of its own, approved, renewed, given capabilities and revoked like
  any other. A fresh grant renews it inside the approved window the way the environment key does (no key is handed
  out for it); after the window, a manifest change or a revocation, it waits for the owner again.
- **An agent's name is the agent's.** Names that start with `wag-` are reserved: a request without a workload
  authorization grant that asks for one answers `400 env_name_reserved`, with or without `WAG_ISSUERS`. An agent is
  only ever answered from an environment approved for an agent. An environment of such a name that was approved
  another way (by an issuer from before the names were reserved) gets nothing more, neither for the agent nor for its
  own key or tokens (`409 env_not_agents`), and the owner is told: revoke it on the approval page, and the agent asks
  again as a new one. [UPGRADING.md](UPGRADING.md) says how to find them.
- **Where the access token works.** `Authorization: Bearer skwa1.…` (or `x-cloud-wag-token`) on the API (`/grants`,
  `/grants/<id>/…`) when the token was asked for `resource={base}`, and on `/mcp` when it was asked for
  `resource={base}/mcp`. A grant token then goes in `x-cloud-grant-token`, since a platform's proxy may own the
  `Authorization` header. An expired or wrong token answers `401` with `WWW-Authenticate: Bearer error="invalid_token"`,
  so the platform exchanges a new grant.
- **Checks on every grant** (WAG 6.1, and Anthropic's notes for Managed Agents and Claude Tag): `typ`; the registration
  by `iss` exactly (and the registration's claim, for an issuer that serves many organizations); the signature only
  under that issuer's keys, read from the `jwks_uri` of `<iss>/.well-known/openid-configuration` (whose `issuer` must be
  `iss`) and re-read for an unknown `kid`; `alg` the key's own (ES256, EdDSA or RS256; never `none` or HMAC); `aud` this
  issuer (`{origin}{base}`, or the token endpoint) and nothing else; `nbf`/`exp` with a minute of skew and at most an
  hour of lifetime; the registration's `subjects`; and each `jti` once. `nickname` is shown, never trusted. Errors are
  OAuth errors whose `error_description` says whether the owner or the platform must act (WAG 7).

```jsonc
"WAG_ISSUERS": [
  // Claude Managed Agents: one issuer per customer organization (Console → your organization's issuer URL).
  { "name": "ma", "issuer": "https://identity.anthropic.com/issuers/iss_…" },
  // Claude Tag: one issuer for every organization, so pin yours by its tenant claim, and preferably its agents.
  { "name": "tag", "issuer": "https://identity.anthropic.com/agents", "claim": { "name": "tenant", "value": "org_…" },
    "subjects": ["wimse://identity.anthropic.com/org/org_…/agent/*"], "typ": ["oauth-wag+jwt", "JWT"] }
]
```

| Field | |
|---|---|
| `name` | 1-20 of `a-z0-9-`: part of its agents' environment names. |
| `issuer` | `iss`, matched exactly. |
| `claim` | `{"name", "value"}`: a claim the grant must carry with this value. Required when two registrations share an issuer. |
| `subjects` | Optional: the agents (`sub`) allowed; a trailing `*` matches a prefix. Default every agent of the issuer (and claim). |
| `typ` | The `typ` headers accepted, default `["oauth-wag+jwt"]`. Claude Tag's identity tokens are based on WAG but are not all typed as one. |
| `jwksUri` | Optional: the keys' URL, instead of the issuer's discovery document. |
| `maxAgents` | The most agents (distinct `sub`) this registration brings, default 100. |

To point Managed Agents at the issuer's MCP server, add `{base}/mcp` as an MCP server with a workload authorization
grant credential: it finds the token endpoint through `/.well-known/oauth-protected-resource{base}/mcp`. For Claude Tag,
connect `{origin}{base}/oauth/token` as an authorization server (Issuer URL `{origin}{base}`, Resource `{origin}{base}`)
and allow the issuer's host. Credentials still reach an agent only through a grant it collects after the passkey.

Shipkey does not issue WAGs itself: a WAG is the platform's statement about its own agent, presented to someone else's
authorization server; the issuer's tokens (gateway tokens, JWTs) are access tokens for the services you run.

## A native app

The approval pages are not the only way to sign. A native app ([shipkey for iOS](https://github.com/chekusu/shipkey-ios))
asks the system for the same passkey and posts the assertion to the same endpoints: iOS puts the origin
`https://<RP_ID>` into a native assertion, so nothing in the verification differs. iOS only lets an app do that for
a domain that names the app, and the app for a domain it was built with:

```jsonc
"APPLE_APP_IDS": ["ABCDE12345.com.example.shipkey"],     // <Apple team id>.<bundle id> of your build of the app
"APPLE_APP_LINK_PATHS": ["/provision/*"]                 // optional: more pages whose links open in the app
```

The issuer then serves `/.well-known/apple-app-site-association` (at the root of the domain, whatever `BASE_PATH`
is). Naming an app lets it *ask* for an approver's passkey on a device where the approver uses it, as a page on the
domain can; it approves nothing by itself. List only apps you built or trust as you trust the approval page.

### Paired devices

The app pairs with the deployment so that it is told when a request waits and can list what is waiting:

1. The app makes a P-256 key on the phone and asks `POST /devices/pair/options` with its public key and a name.
2. The owner signs with an approver passkey. The challenge is a hash of the device's key, its name and a one-time
   nonce, so the signature pairs that key and nothing else. An app that may not use the domain's passkeys opens
   `/pair#k=<key>&n=<name>` in its in-app browser instead, and the page does the same.
3. From then on the device signs its requests to `/app/*` with that key: ECDSA over
   `"shipkey-app:v1\n<METHOD>\n<path>\n<time>\n<base64url SHA-256 of the body>"`, sent as `x-shipkey-signature`
   (DER, base64url) with `x-shipkey-device` and `x-shipkey-time` (unix milliseconds, within five minutes).

A paired device sees what the notice mails say: the waiting requests of environments approved before (and enrolled
ones) with their check codes, and the waiting deploy approvals. A stranger's request is never listed. A device cannot
approve, reject or revoke: those still take an approver's passkey signature over the request. A lost phone is removed
with `POST /devices/<id>/remove` (a passkey), or unpairs itself with `POST /app/unpair`.

With `APNS_KEY` (Apple's `.p8`, a Worker secret) and `APNS_KEY_ID`, every paired device that reported a push token
gets a push where a mail is sent; the team id is the prefix of the app id in `APPLE_APP_IDS`, and the topic is its
bundle id. A push names the request and carries no check code; its words are localisation keys
(`push.grant.title`, `push.deploy.title`, …), so the phone shows them in its own language. Deploy approvals are
sent as time sensitive. Without the key, devices still pair and read their inbox.

### Sealed settings

A secret that comes from outside (Apple's push key) can be a Worker secret, or a *sealed* setting: encrypted to the
issuer's configuration key, so only the issuer reads it, and then kept in the configuration like any other setting.
Whoever writes the configuration can hand such a secret over without being able to read it back and without the
right to change the Worker's secrets; it reaches the Worker through the same reviewed, approved deploy as the rest.

```sh
bun scripts/seal.ts https://issuer.example.com APNS_KEY < AuthKey_XXXXXXXXXX.p8
# -> "APNS_KEY_SEALED": "sealed1.…"
```

The key pair (X25519) is derived from `SEAL_ROOT_KEY`; `GET /config-key.json` publishes the public half. A value is
bound to its name, so one sealed as `APNS_KEY` opens under no other name. Replacing `SEAL_ROOT_KEY` makes sealed
values unreadable: seal them again from their originals. `APNS_KEY` is the only sealed setting today.

### Waking the session that waits

A cloud agent's container is stopped minutes after its turn ends, so nothing it left running notices an approval. Its
platform's GitHub subscription does reach it: a comment on a pull request the session subscribed to starts it again
within seconds. With `WAKE_PR` = `owner/repo#number`, the issuer comments there whenever a grant, capability or deploy
request is approved or rejected.

1. Keep one pull request open in a private repository of its own (nothing else in it), and set `WAKE_PR` to it.
2. An owner opens `{base}/wake`, signs with a passkey, and clicks "Create GitHub App" and "Install" on GitHub (only
   that repository). The app's private key goes from GitHub to this Worker, which stores it sealed to its configuration
   key ("Sealed settings" above); nobody handles it. The app may write issues, which covers comments on a pull request.
3. A session that asks for something subscribes to that pull request and ends its turn.

The comment names the request's id and nothing else: no outcome, no environment, no check code. It is a hint to ask
the issuer, never an approval, so a forged one costs a session one look. Several waiting sessions share the pull
request and are all woken; those whose request it is not go back to waiting. A comment that fails is logged
(`issuer: wake …`) and changes nothing about the decision, so a session should still look now and then. Requests to the
provisioner are not noted yet. GitHub caps the comments of one pull request at 2,500: open a new one before that and change `WAKE_PR`.

## CI: GitHub Actions OIDC

A workflow with `permissions: id-token: write` asks GitHub for an OIDC token with `audience` = `ISSUER_URL` (or
`CI_AUDIENCE`) and sends it as `Authorization: Bearer`:

| | |
|---|---|
| `POST /ci/token` | A Cloudflare API token with the matching rule's policies, for `minutes` (5-60). Each OIDC token buys one (its `jti` is remembered; a second use answers 409). The sweep deletes it once expired. |
| `POST /ci/sign` | `{"name", "sha256"}` → an Ed25519 signature over `shipkey-sign:v1\n<name>\n<sha256>\n<signedAt>` with the issuer's signing key (`sign` in `/keys.json`), for names the rule lists in `sign`. |

`CI_RULES` (configuration, so adding one is a reviewed change):

```jsonc
[{
  "name": "gateway-deploy",
  "repository": "acme/infra", "repositoryId": "123456",     // the id is what matches: a re-created repository does not
  "ref": "refs/heads/main",
  "workflow": ".github/workflows/gateway.yml",              // the calling (and, when GitHub sends it, the job) workflow must be this file
  "minutes": 30,
  // Only the Workers this workflow deploys, by id (the script's `tag` in GET /accounts/{id}/workers/scripts), not by name.
  "cloudflare": [{ "scope": "worker", "workers": ["07b64b3260f54ad8a64a3ad3dbd9161f"], "permissions": ["Individual Workers Editor"] }],
  "sign": ["setup/*"],
  "protectedRef": true,          // optional: the ref must be under a branch protection rule or ruleset
  "environment": "production"    // optional: the job must run in this deployment environment
  // "approval": "passkey"       // optional, for a rule without "sign": each commit's token waits for a passkey (below)
}]
```

Whoever can change the workflow file on the rule's ref decides what runs with the token, so scope the token to what
the workflow deploys:

- `scope: "worker"` covers single Workers (Cloudflare's per-Worker roles: `Individual Workers Editor` deploys, changes
  settings and secrets, and cannot create or delete; a Worker must exist before a token can name it). Changing a Route
  or Custom Domain also needs `Workers Routes Write` on the zone (`scope: "custom"` with the zone as the resource).
- Write access to every Worker of the account (`Workers Scripts Write`, `Workers Editor`, `Workers Admin` on
  `scope: "account"`) is refused unless the policy says `"accountWide": true`: such a token can overwrite any Worker,
  the issuer included, and read its secrets from the inside. A rule like that makes the rule's branch as trusted as
  the approver's passkey.
- `protectedRef` matches only runs whose ref GitHub reports as protected (`ref_protected`), so the rule stops working
  if the protection is removed. `environment` matches only jobs that run in that GitHub environment; give the
  environment required reviewers and each run waits for one of them. Use them for rules that reach the issuer's own
  Worker or anything else an approval is meant to guard.
- Other scopes are `account`, `zones`, `r2-bucket` (as in the manifest) and `custom` (the API token `resources` as they are).

### Hayabuild jobs

A repository that Hayabuild builds from another git server (a Forgejo) has no GitHub Actions run. Its deploy job
sends the job's identity token instead (`hayabuild-id-token <ISSUER_URL>` on a Hayabuild runner: an EdDSA JWT, keys
at `<iss>/.well-known/jwks`) to the same `POST /ci/token`, and a rule with `"source": "hayabuild"` matches it:

```jsonc
{
  "name": "acme-app-deploy",
  "source": "hayabuild",
  "issuer": "https://api.haya.build",        // default; only issuers some rule names are trusted
  "repository": "forgejo:acme/app",          // Hayabuild's id: <source>:owner/name off GitHub
  "gitServer": "https://git.acme.dev",       // the git_server claim
  "ref": "refs/heads/main",
  "check": "deploy",                         // the hayabuild.json check that runs the deploy
  "isolation": ["vm", "slot-user"],          // default: the runner_isolation values taken
  "minutes": 30,
  "cloudflare": [{ "scope": "worker", "workers": ["<id>"], "permissions": ["Individual Workers Editor"] }]
  // "approval": "passkey"                   // required when isolation lists "none"
}
```

- Only `event: push` matches: Hayabuild says push only for a job a push webhook (or its own poll of the branch)
  started, with the ref and the check of hayabuild.json at that commit. A job a person or an agent started, or a
  retry, says `manual` and gets nothing. A Hayabuild rule has no `workflow`, `repositoryId`, `protectedRef` or `environment`.
- `isolation`: on a runner that says `none`, jobs share one Unix user, so another job of the machine could read this
  job's request token and ask for its identity token. A rule that takes `none` must ask for a passkey approval.
- Approval mails and the approval page link the commit on `gitServer`.

### Provisioned deploy rules

A product approved with a `deploy` block on the provisioner (its README, "Deploys from Hayabuild") gets its rules
without a change to `CI_RULES`: the provisioner signs them into a KV namespace this Worker reads
(`DEPLOY_RULES_STORE`, key `DEPLOY_RULES_STORE_KEY`, default `deploy-rules`), and only a list signed by a key in
`DEPLOY_RULES_KEYS` (the provisioner's raw Ed25519 public key, from its `/jwks.json` `x`) counts. An entry names only
what the approval resolved; the rule is fixed here (`src/provisioned.ts`), so a signed list cannot ask for more:

- `"source": "hayabuild"`, issuer `DEPLOY_RULES_ISSUER` (default `https://api.haya.build`), the entry's repository,
  server, ref (`refs/heads/main` or `refs/heads/stage` only) and check, push only;
- `"approval": "passkey"` on every commit, on any runner (`isolation` vm, slot-user and none);
- a 30-minute token: Individual Workers Editor on the entry's Worker id, Workers Routes Write and Zone Read on its
  zones, and D1 Write (account-wide: Cloudflare offers nothing narrower) when the entry says `d1`.

Its name starts with `p-`; a rule of `CI_RULES` with the same name wins. The list is read at most once a minute.

### Deploy approvals

`"approval": "passkey"` on a rule makes its token wait for the owner: a CI rule trusts a branch, and where agents push
and merge (often under the owner's own GitHub account, so GitHub's review rules cannot tell them apart), "merged" is
not the owner's yes. Use it for rules that reach what an approval guards: the issuer's own Worker, a gateway holding
provider keys.

1. The run asks `POST /ci/token` as usual. Until its commit is approved the answer is `202`
   `{"status": "approval_pending", "approval", "approveUrl", "retryAfterSeconds"}`; the OIDC token is not used up.
2. The owner is mailed once per rule and commit, with the link (`ISSUER_URL/deploy#<approval>`, or `DEPLOY_APPROVE_URL`).
   The page shows the rule, the repository and commit GitHub's token named, what the token may do, and links to the
   commit and to everything since the last commit a token was handed out for.
3. The owner approves or rejects with a passkey. The signature covers the rule as configured, the repository and the
   commit, so it cannot approve another commit or a rule that was widened afterwards.
4. The run asks again with a fresh OIDC token and gets `200` with the token.

An approval buys one token and is good for an hour; deploying the same commit again asks again. A rejected commit
never gets a token (it needs a new commit). An unanswered ask lapses after 24 hours; at most five wait per rule. A
rule with `approval` cannot also sign.

In the workflow, ask in a loop and give up after a while (a later re-run finds the approval if it was given since):

```bash
for i in $(seq 1 80); do
  oidc=$(curl -sS -H "Authorization: Bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=https://keys.example.com" | jq -r .value)
  res=$(curl -sS -X POST -H "Authorization: Bearer $oidc" -w '\n%{http_code}' https://keys.example.com/ci/token)
  code=${res##*$'\n'}; body=${res%$'\n'*}
  [ "$code" = 202 ] || break
  [ "$i" = 1 ] && echo "Waiting for a passkey approval: $(echo "$body" | jq -r .approveUrl)"
  sleep 15
done
[ "$code" = 200 ] || { echo "no deploy token: HTTP $code $(echo "$body" | jq -r '.error // empty')"; exit 1; }
```

The issuer's own deploy should use such a rule too. If the issuer is down it cannot approve its own repair: keep a
way to deploy it by hand (the account owner's own `wrangler login`), not a stored token.

Pull request events never match, nor events that people without write access can start (`issues`, `issue_comment`,
`discussion*`, `workflow_run`, ...). With no audience configured the endpoints answer 503. Nothing returns a secret's value.
