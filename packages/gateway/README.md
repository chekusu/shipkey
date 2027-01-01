# shipkey gateway

A Cloudflare Worker that lets cloud coding agents (Claude Code on the web, Codex, Antigravity, Cursor background
agents, …) call model and media APIs **without the API keys ever entering the agent's sandbox**.

```
agent ──(grant token as its "API key")──▶ gateway.example.com/<provider>/… ──(real key)──▶ provider
```

This is a component you deploy yourself, in your own Cloudflare account, with your own issuer and your own provider
keys. The shipkey project runs no gateway for others and hands out no tokens.

- The Worker runs at the Cloudflare location nearest the agent, so the extra hop costs milliseconds, not the
  ~200–350 ms of a round trip to a central server across an ocean.
- The real keys are Worker secrets, named as in `src/providers.ts` (`OPENAI_API_KEY`, …).
- An agent only ever holds a **grant token**: short-lived, signed by your issuer however it approves requests, and
  limited to a list of providers. Revoking a grant stops it everywhere within about three minutes.

## Using it from an agent

Point the SDK's base URL at the gateway and use the grant token as the API key. For example:

| Provider | Base URL | Key variable |
|---|---|---|
| Anthropic | `https://gateway.example.com/anthropic` | `ANTHROPIC_API_KEY` (`x-api-key`) |
| OpenAI | `https://gateway.example.com/openai/v1` | `OPENAI_API_KEY` |
| xAI | `https://gateway.example.com/xai/v1` | `XAI_API_KEY` |
| DeepSeek | `https://gateway.example.com/deepseek` | `DEEPSEEK_API_KEY` |
| OpenRouter | `https://gateway.example.com/openrouter/v1` | `OPENROUTER_API_KEY` |
| TrustedRouter | `https://gateway.example.com/trustedrouter/v1` | `TRUSTEDROUTER_API_KEY` |
| Gemini | `https://gateway.example.com/gemini` | `GEMINI_API_KEY` (header `x-goog-api-key` or `?key=`) |
| ElevenLabs | `https://gateway.example.com/elevenlabs` | `ELEVENLABS_API_KEY` (`xi-api-key`) |
| fal | `https://gateway.example.com/fal`, `/fal-queue`, `/fal-rest` | `FAL_KEY` (`Authorization: Key …`) |

`src/providers.ts` has the presets. `GET /healthz` only says the gateway is up; it does not list what a deployment
serves. The token goes where the SDK puts its key (a header); in the query string it is read only for providers
whose SDKs send it there (`queryToken`: Gemini's `?key=`, RunPod GraphQL's `?api_key=`).

### WebSocket APIs

Realtime and streaming APIs (OpenAI Realtime `/openai/v1/realtime`, ElevenLabs `/elevenlabs/v1/text-to-speech/<voice>/stream-input`,
`/elevenlabs/v1/convai/conversation`) work through the same URL with `wss://`. The handshake is checked like any request
(token, provider, revocation list, rules) and counts once against the rate limit. A browser that cannot set headers may
send the token as a subprotocol where the provider defines one (`protocolToken`; OpenAI: `openai-insecure-api-key.<token>`);
that subprotocol is never passed on.

The gateway relays the connection itself, so it closes it (code 1008, "grant token expired") when the token expires, and
logs one line when it ends: who closed it, the code, how long it lasted and how many messages went each way. A token
revoked while a connection is open does not close it; it ends at the token's expiry (tokens are short-lived), and new
connections are refused at once.

### From another Worker (Service Binding)

A Worker in the same account can call the gateway without going through the internet: bind it and send the same
requests to any host. Authentication is the same (a grant token as the key), and so are the rules and the rate limit,
which counts per grant, not per address.

```jsonc
// the calling Worker's wrangler.jsonc; its grant token is a Worker secret (GATEWAY_TOKEN)
"services": [{ "binding": "GATEWAY", "service": "<the gateway Worker's name>" }]
```

```ts
const openai = new OpenAI({
  apiKey: env.GATEWAY_TOKEN,
  baseURL: "https://gateway.internal/openai/v1",          // any host: only the path is read
  fetch: (url, init) => env.GATEWAY.fetch(url, init)
});
```

An SDK that cannot take its own `fetch` uses the public URL instead.

## Configuration

All of it is the deployment's own (`wrangler.jsonc` vars and Worker secrets); none of it belongs in this repository.

| Variable | |
|---|---|
| `GRANT_PUBLIC_KEYS` | The issuers' Ed25519 public keys: JSON list (or comma separated) of raw 32-byte keys, base64url. An entry may be a key rule instead (below). |
| `REVOCATION_URL` | Where the issuer publishes revoked grant ids. |
| `REVOCATIONS` | Optional Workers KV binding the signers also write their revoked ids to ("Revocation" below). With it, the gateway keeps answering while the issuer cannot be reached. |
| `REVOCATION_STORE_KEYS` | The store's keys, one per signer: JSON list or comma separated. Default `revoked`. |
| `REVOCATION_STORE_MAX_AGE_SECONDS` | A store entry its signer has not rewritten for this long is not relied on (default 86400). |
| `PROVIDERS` | Which routes this deployment serves. Unset: every preset. |
| `GRANT_AUDIENCE` | When set, a token must carry this value in `aud`. |
| `REVOCATION_MAX_STALE_SECONDS` | How long the last revocation lists are trusted while neither the issuer nor the store can be read (default 900). |
| `WS_RECHECK_SECONDS` | How often an open WebSocket's grant is checked against the revocation list (default 120; `0`: never, it then ends at the token's expiry). |
| `USAGE` | Optional [Analytics Engine](https://developers.cloudflare.com/analytics/analytics-engine/) dataset binding: one data point per forwarded call (below). |
| `RENEW_HINT` | A short text added to the "token invalid" answer, e.g. the command your agents renew with. |
| `RATE_LIMITER` | Optional [rate limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/); counted per grant and provider. |
| `POOLS` | Optional key pools ("Key pools" below), as JSON. Ignored when `POOL_STORE` is set. |
| `POOL_STORE`, `POOL_STORE_KEY`, `POOL_PUBLIC_KEYS` | Optional Workers KV binding holding a signed pools document, its key (default `pools`), and the Ed25519 public keys that may sign it (JSON list or comma separated). |
| `POOL_RETRY_MAX_BYTES` | The largest request body kept in memory so a second key can be tried (default 2 MiB). |

`PROVIDERS` is a JSON object (a JSON var in `wrangler.jsonc`, or the same as text), provider name → `true` (the preset), `false` (off) or an object: a preset with
changes, or a provider of your own.

```jsonc
{
  "openai": true,
  // a preset on another host, limited to some requests
  "ark": { "base": "https://ark.example-region.com" },
  "elevenlabs": { "deny": [{ "path": "/v1/workspace" }], "allow": [{ "path": "/v1/" }] },
  // your own
  "internal": { "base": "https://api.internal.example.com", "key": "INTERNAL_API_KEY", "inject": [{ "type": "bearer" }] }
}
```

- `base`: an `https` URL; requests go to `<base>/<the path after /<provider>>` and cannot leave it.
- `key`: the name of the Worker secret that holds the real key.
- `inject`: how the provider takes the key: `{"type":"bearer"}`, `{"type":"prefix","prefix":"Key"}`,
  `{"type":"header","name":"x-api-key"}`, `{"type":"query","name":"api_key"}`.
- `jwt`: the secret is a private key, not the key itself: the gateway signs a short-lived JWT with it and injects
  that, `{"alg":"ES256","aud":"appstoreconnect-v1","ttlSeconds":1200,"kid"?:"…","iss"?:"…"}`. The secret is the
  PKCS#8 PEM (e.g. Apple's `.p8`), or `{"kid","iss","key"}` when the key id and issuer travel with it. A signed JWT is
  reused until two minutes before it ends. The `asc` preset (App Store Connect API) uses it with `ASC_PRIVATE_KEY`.
- `binding`: the name of a Cloudflare [federated credential binding](https://developers.cloudflare.com/workers/configuration/federated-credentials/)
  (`federated_credentials` in `wrangler.jsonc`; beta, providers `openai`, `anthropic`, `aws`, `gcp`). When the Worker
  has it, requests go out through the binding's `fetch()`: Cloudflare signs a short-lived OIDC token for this Worker,
  exchanges it with the provider and adds the credential outside the Worker, so no long-lived key is stored and none
  is in the gateway's memory. The `key` secret is still used where the binding cannot serve: a WebSocket upgrade
  (OpenAI Realtime), a key pool for the grant's origin (a pool wins), and a Worker that does not have the binding
  yet. Without that secret those requests answer `503 key_not_configured`. Not with `jwt`. Errors from the exchange
  come back as the binding answers them (`openai_exchange_denied`, `anthropic_path_not_allowed`, …). Log lines for
  these calls carry `"via": "binding"`.

  ```jsonc
  // wrangler.jsonc
  "federated_credentials": [
    { "binding": "OPENAI_FEDERATED", "provider": "openai", "identity_provider_id": "…", "service_account_id": "…" }
  ],
  "vars": { "PROVIDERS": { "openai": { "binding": "OPENAI_FEDERATED" } } }
  ```

  The provider must trust the Worker as `worker:<WORKER_ID>` (an exact match, with `execution == "deployed"` where
  the provider can check it), so deploy the Worker once before setting the provider up.
- `queryToken`: also read the grant token from `?key=` / `?api_key=` (only where the provider's SDKs put it there).
- `protocolToken`: also read it from a WebSocket subprotocol with this prefix (e.g. `"openai-insecure-api-key."`).
- `allow` / `deny`: lists of `{ "methods"?: ["GET", …], "path": "/prefix" }`. `deny` wins and ignores case; with
  `allow`, anything it does not list is refused. Use them to keep grant tokens away from key management, billing
  and deletion endpoints.
  A rule may also name `"origins": ["test"]` (it applies only to grants signed by a key of those origins, see "Key
  pools") and `"unless": "<scope>"` (it is skipped for a grant whose providers list names that scope). Together they
  keep paid endpoints away from development grants until the owner approves them, without touching products' grants:
  `{ "path": "/v1/images", "origins": ["test"], "unless": "openai-media" }`. The scope need not be a route.

A configuration the gateway cannot read answers `503 gateway_misconfigured` on every route rather than guess.

### Trusted keys

A plain key in `GRANT_PUBLIC_KEYS` may sign any token. When a deployment trusts more than one signer (an issuer for
agents' short-lived tokens, another for long-lived product tokens, a key being retired), give each key a rule, so
that one signer's key cannot be used to forge the other's tokens:

```jsonc
[
  { "key": "<issuer key>",  "gidPrefix": "cg-", "maxSeconds": 46800, "audience": "gateway.example.com" },
  { "key": "<product key>", "gidPrefix": "pg-", "maxSeconds": 31622400, "providers": ["openai", "fal"] }
]
```

- `gidPrefix`: the grant ids the key may sign.
- `maxSeconds`: the longest lifetime it may sign. A token with more than this left is refused, and so is one whose
  `iat` says it was issued for longer (five minutes of clock difference are allowed).
- `providers`: the providers its tokens may call; any other provider a token names is ignored.
- `audience`: its tokens must carry this `aud` (for this key, in place of `GRANT_AUDIENCE`).
- `origin`: `"test"` or `"prod"`: the key pools its tokens draw from ("Key pools" below). A token cannot set this itself.

### Usage

With a `USAGE` binding (`"analytics_engine_datasets": [{ "binding": "USAGE", "dataset": "shipkey_gateway" }]`) every
forwarded call writes one data point: index = the grant id; blobs = environment, provider, method, status, and the
pool member that served it (empty without a pool); doubles =
1 (a call) and the milliseconds it took. Sum `double1` by `index1` to see what each grant spends its calls on, and
alert on a grant that calls far more than it used to. The rate limit binding is only a per-minute brake; a budget
needs these numbers.

What crosses the gateway, besides the swap of token for key:

- Every credential header and query parameter the agent sent is removed, along with cookies, client address headers
  and method-override headers (`X-HTTP-Method-Override` and its variants), so a rule on `methods` cannot be
  sidestepped with a `POST` that the provider runs as a `DELETE`.
- Redirects are not followed. A response header that carries the real key (a redirect's `Location` that repeats a
  URL with `?api_key=…`) is dropped before the answer goes back, as are the provider's cookies.
- A provider that cannot be reached answers `502 provider_unreachable`. Log lines name the grant, environment,
  provider, method, path and status; never a key, a token or a query string.

## Key pools

A provider can have several keys behind its one route: quota that comes with subscriptions and gifts, on accounts of
their own, to be used up before anything is paid for. An agent still holds only its grant token and calls
`/<provider>/…`; the gateway picks the key.

```jsonc
{
  "openai-test": {
    "provider": "openai",
    "origin": "test",
    "members": [
      { "id": "plan-a",  "secret": "OPENAI_KEY_PLAN_A", "kind": "plan" },
      { "id": "gift-1",  "secret": "OPENAI_KEY_GIFT_1", "kind": "credit", "creditExpires": "2027-01-31", "account": "lab" },
      { "id": "paid",    "secret": "OPENAI_KEY_TEST",   "kind": "paid", "weight": 2 }
    ]
  },
  "openai-prod": { "provider": "openai", "origin": "prod", "members": [{ "id": "prod", "secret": "OPENAI_API_KEY", "kind": "paid" }] }
}
```

- **Origins never mix.** A pool is `test` or `prod`; a signer's key rule names the origin its tokens use (`origin` in
  `GRANT_PUBLIC_KEYS`), so a session token cannot reach a production key whatever it sends. A secret may sit in pools
  of one origin only, and there is at most one pool per provider and origin. Tokens whose key has no `origin`, and
  providers with no pool for the origin, use the provider's single key as before.
- **Order.** `plan` members first (a subscription's quota that resets: unused, it is lost), then `credit` members
  with the earliest `creditExpires` first (a credit past its date is not used), then `paid`. Within one rank a grant
  sticks to one member (weighted rendezvous hashing on the grant id), so a session keeps its account and its prompt
  cache, and grants spread over the members.
- **When a key cannot serve.** A `429` cools the member down for its `retry-after` (or Anthropic's
  `anthropic-ratelimit-*-reset`; default a minute); an answer that says the quota or credit is used up (`402`,
  `insufficient_quota`, "credit balance is too low", ...) for six hours; a `401` for an hour. The request is then
  sent once more to the next member, when it can be sent again: no WebSocket, and a body with a `content-length` of at
  most `POOL_RETRY_MAX_BYTES`. Other answers, `5xx` included, go back as they are. Cooldowns are per Cloudflare
  location for now.
- With every member cooling down the pool answers `429 pool_exhausted` with `retry-after`. It never falls back to a
  key outside the pool.
- The answer carries `x-shipkey-pool` (the pool's name, not the member's). Logs and usage name the member.
- `account`, and other fields a signer keeps for itself (`credit`, `window`, `limit`, `terms`, `note`), are accepted
  and not used by the gateway yet.

### Pools signed into a store

`POOLS` changes with a deploy. With `POOL_STORE` (a KV binding) the pools come from a document a signer (the shipkey
provisioner, after its owner approved the change with a passkey) writes there instead:

```
{"doc": "<base64url of {"v":1,"at":<ms>,"pools":{...}}>", "sig": "<base64url Ed25519 over "shipkey-pools:v1." + doc>"}
```

The gateway reads it at most once a minute, keeps the last good document when the store cannot be read, and never
takes a document older than the one it has. One that is unsigned, signed by a key not in `POOL_PUBLIC_KEYS`, or
breaks the rules above is refused whole. With no good document yet, requests that would use a pool answer
`503 pool_unavailable`.

## Contract with the issuer

The gateway trusts one thing: the issuer's Ed25519 public keys in `GRANT_PUBLIC_KEYS`. The issuer must:

1. **Sign grant tokens** as `sk1.<payload>.<signature>` (base64url, no padding). `payload` is the JSON
   `{"v":1,"gid":"cg-…","env":"my-agent","exp":<unix seconds>,"p":["openai","gemini",…],"aud":"gateway.example.com"}`;
   `signature` is Ed25519 over the ASCII bytes `sk1.<payload>`. `p` lists the provider names the grant may call.
   `exp` is the grant's expiry. `aud` is optional (a string or a list); set `GRANT_AUDIENCE` once your issuer
   sends it, so a token is only good at the gateway it was issued for. `iat` (unix seconds) and `kid` (the signing
   key's id) are optional too: with `iat`, a key rule's `maxSeconds` is checked against the token's whole lifetime.
2. **Publish revocations** at `REVOCATION_URL` as `{"revoked": ["cg-…", …]}`: every revoked grant that has not
   expired yet. Each Worker isolate reads it at most once a minute, and before it answers when its list is more
   than two minutes old, so a revocation takes effect within about three minutes; if it cannot read the list for 15
   minutes (`REVOCATION_MAX_STALE_SECONDS`), it refuses every request until it can, unless the deployment has a
   store ("Revocation" below).
3. **Put the provider keys** into the Worker's secrets (`wrangler secret put`, or the Workers API), and again after
   each rotation. Give the gateway keys with the least permissions your agents need.
4. Publish its public key in the deployment's `GRANT_PUBLIC_KEYS` before it signs with it.

The private signing key stays with the issuer.

## Revocation

The gateway refuses a grant that a revocation list names, and refuses every grant when it cannot tell what is revoked
(fail closed). With `REVOCATION_URL` alone, that makes the issuer's list a single point of failure: when the issuer,
its database or anything its list is merged from is down for longer than `REVOCATION_MAX_STALE_SECONDS`, every agent
and every product behind the gateway stops.

A store removes that dependency. Bind one Workers KV namespace to the gateway and to every signer (the issuer, the
provisioner) as `REVOCATIONS`:

```jsonc
"kv_namespaces": [{ "binding": "REVOCATIONS", "id": "<namespace id>" }]
```

- Each signer writes its whole list under its own key (`REVOCATION_STORE_KEY`, default `revoked`) whenever it revokes
  and on every scheduled run, as `{"revoked": [...], "at": <ms>}`.
- The gateway reads the keys in `REVOCATION_STORE_KEYS` through the binding (no HTTP request, no issuer, no database)
  next to `REVOCATION_URL`, once a minute. A grant is refused when either names it. While either can be read the
  gateway answers; when neither can for `REVOCATION_MAX_STALE_SECONDS`, it refuses every request.
- The store counts only when every key holds a list written within `REVOCATION_STORE_MAX_AGE_SECONDS`. A missing key
  is never "nothing revoked", and an entry nobody rewrites any more is not a list to rely on.

List a key for **every** signer in `GRANT_PUBLIC_KEYS`. A signer that does not write to the store reaches the gateway
through `REVOCATION_URL` only, so its revocations would be missed while that URL is down.

What the store cannot cover: a revocation whose write to the store failed (the signer's answer says `storePending`;
its next scheduled run writes again) reaches the gateway through `REVOCATION_URL` alone until then. KV is eventually
consistent: a write is visible everywhere within about a minute.

## Deploy

Copy `wrangler.jsonc` into your own (private) deployment, set the route, `GRANT_PUBLIC_KEYS`, `REVOCATION_URL` and
`PROVIDERS`, then `npx wrangler@4 deploy`. This repository holds no deployment of its own.

An open WebSocket is checked against the revocation list every `WS_RECHECK_SECONDS` and closed (1008) once its grant
is revoked, or when the list has been unreadable for longer than `REVOCATION_MAX_STALE_SECONDS`.

## Develop

```
bun test            # in packages/gateway
npx wrangler@4 dev  # local Worker
```
