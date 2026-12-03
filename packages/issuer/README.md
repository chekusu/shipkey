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

- **Check code.** The requester prints an 8-character code; it is on no page and in no email, so approving means
  typing the code your own session shows. Five wrong codes close the request.
- **Passkey.** The challenge an approver signs is a hash of the action, the grant, its environment, the manifest's
  hash and a one-time nonce, so a signature cannot approve another request or another manifest, and is good once.
- **Renewal.** Inside the approved window and while the manifest is unchanged, a request carrying the current grant's
  token (a running container) or the **environment key** (handed out once at approval; a new container of the same
  environment) is approved at once. Anything else waits for the owner again.
- **Strangers.** A request with neither is anonymous: it gets a free environment name, waits in its own, smaller
  queue (per client IP and per hour) and lapses after 30 minutes.
- **Revocation.** Revoking ends every live grant of the environment and drops its environment key. Grant tokens stop
  at once; the ids are published at `/revoked` until the grants expire, and the gateway refuses their gateway tokens
  within about two minutes.

## API

Paths are relative to `BASE_PATH` (default: the root).

| | |
|---|---|
| `POST /grants` | `{"env", "note"}` → `201` with `id`, `status`, `code`, `claim`. Headers `x-cloud-grant-token` (or `Authorization: Bearer`) or `x-cloud-env-key` renew. |
| `GET /grants/<id>` | Header `x-grant-claim`. While pending: the status. Once approved: issues, once, `token`, `gatewayToken`, `jwtToken` and their expiry. |
| `GET /services/<service>/env` | With the grant token: the values the grant reads, `KEY='value'` lines (`?format=json` for JSON). |
| `GET /services/<service>/keys/<KEY>` | One value. |
| `GET /revoked` | `{"revoked": [ids]}` for the gateway's `REVOCATION_URL`. Cached 30 s. |
| `GET /jwks.json` | The issuer's public keys (EdDSA). |
| `POST /approvals/find` | `{"code"}` → the waiting request with that check code. |
| `POST /grants/<id>/<approve\|reject\|revoke>/options` | WebAuthn request options (`{"code"}` to approve). |
| `POST /grants/<id>/<approve\|reject\|revoke>` | `{"code", "credential"}`: the assertion. Approving returns `envKeyValue` once. |
| `GET /register` | A page that creates an approver passkey and shows what to add to `APPROVERS`. |

## Configuration

| | |
|---|---|
| `DB` | D1 database; apply `migrations/` with `wrangler d1 migrations apply`. |
| `GRANT_MANIFEST` | What every grant gives (below). |
| `APPROVERS` | `[{"id", "name", "publicKey"}]`: credential id and SPKI public key (base64url) from `/register`. ES256 and Ed25519. |
| `RP_ID`, `RP_ORIGIN` | The passkeys' relying party, and the approval page's origin (default `https://<RP_ID>`). |
| `ISSUER_URL` | `iss` of the JWTs. |
| `GRANT_SIGNING_KEY` | Secret: Ed25519 private key, PKCS#8 (PEM or base64). |
| `GRANT_PREVIOUS_PUBLIC_KEYS` | Public keys still published during a rotation. |
| `GATEWAY_AUDIENCE` | `aud` of gateway tokens. |
| `APPROVE_URL`, `BASE_PATH`, `ANONYMOUS_TTL_MINUTES`, `RATE_LIMITER` | Optional. |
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
nobody gets more than what was approved. `cloudflare` and `tailscale` sections are accepted and hashed, but minting
those credentials is not part of this version (the grant reports them as `not_configured`).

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
from both. The public key of the current one is `x` in `/jwks.json`.

## Planned

- An approval page (find by check code, approve, reject, revoke, list).
- Minting Cloudflare API tokens and Tailscale auth keys with a grant.
- CI credentials for GitHub Actions: a workflow presents its OIDC token and gets credentials limited to its
  repository, branch and environment, with no stored secret.
