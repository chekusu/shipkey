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

## Approving

The notice links to the approval page with the check code in the URL fragment. The page shows the plan (product,
Worker, secret, providers, lifetime, audience, who asked); the passkey challenge is
`sha256("shipkey-provisioner:v1\n<action>\n<request id>\n<plan hash>\n<nonce>")`, one-time and valid for 5 minutes, so a
signature approves this plan of this request and nothing else. The same page lists product tokens (behind a passkey)
and revokes them.

## Revocation

`GET /revoked` lists revoked product tokens that have not expired, in the gateway's format. Point the gateway at it,
or merge it into the issuer's list with the issuer's `REVOCATION_UPSTREAMS`, so the gateway keeps reading one list.

## Configuration

| Variable | |
|---|---|
| `BASE_PATH` | Where it is mounted (default `/provision`). |
| `RP_ID`, `ORIGIN`, `APPROVE_URL` | The passkey relying party (share the issuer's), the page origin and the link in notices. |
| `APPROVERS` | Passkeys that may approve: `[{id, name, publicKey}]`, as the issuer's `/register` shows them. |
| `REQUESTER_PUBLIC_KEYS`, `REQUESTER_AUDIENCE` | Whose gateway tokens may ask. |
| `GATEWAY_AUDIENCE` | `aud` of product tokens (the gateway's `GRANT_AUDIENCE`). |
| `PROVIDERS` | Gateway routes a product may be given. |
| `PROTECTED_WORKERS` | Workers never written to. |
| `MAX_DAYS` | Longest product token (default 365, at most 730). |
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_PROVISION_TOKEN` | The account, and a token that may write Worker secrets (secret). |
| `NOTIFY_EMAIL_TOKEN`, `NOTIFY_FROM`, `NOTIFY_FROM_NAME`, `NOTIFY_TO` | Approval notices through Cloudflare Email Sending. |
| `NOTIFY_LOCALE` | `zh` for notices in Chinese (default English). The page follows the browser's language and has a switch. |
| `PROVISION_SIGNING_KEY` | Ed25519 private key, PKCS#8 (secret). Its public key is at `/jwks.json`. |

## Deploy

Copy `wrangler.jsonc` into your own deployment, create the D1 database, apply the migrations, deploy, then
`openssl genpkey -algorithm ed25519 | npx wrangler@4 secret put PROVISION_SIGNING_KEY` and add the public key from
`/jwks.json` to the gateway's `GRANT_PUBLIC_KEYS`.

## Develop

```
bun test   # in packages/provisioner
```
