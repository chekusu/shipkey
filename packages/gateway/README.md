# shipkey gateway

A Cloudflare Worker that lets cloud coding agents (Claude Code on the web, Codex, Antigravity, Cursor background
agents, …) call model and media APIs **without the API keys ever entering the agent's sandbox**.

```
agent ──(grant token as its "API key")──▶ gw.shipkey.dev/<provider>/… ──(real key)──▶ provider
```

- The Worker runs at the Cloudflare location nearest the agent, so the extra hop costs milliseconds, not the
  ~200–350 ms of a round trip to a central server across an ocean.
- The real keys are Worker secrets, named as in `src/providers.ts` (`OPENAI_API_KEY`, …). Only test keys belong
  here; production keys stay on the issuer.
- An agent only ever holds a **grant token**: short-lived, signed by the issuer after the owner approved the
  request with a passkey, and limited to a list of providers. Revoking a grant stops it everywhere within a minute.

## Using it from an agent

Point the SDK's base URL at the gateway and use the grant token as the API key. For example:

| Provider | Base URL | Key variable |
|---|---|---|
| OpenAI | `https://gw.shipkey.dev/openai/v1` | `OPENAI_API_KEY` |
| xAI | `https://gw.shipkey.dev/xai/v1` | `XAI_API_KEY` |
| DeepSeek | `https://gw.shipkey.dev/deepseek` | `DEEPSEEK_API_KEY` |
| OpenRouter | `https://gw.shipkey.dev/openrouter/v1` | `OPENROUTER_API_KEY` |
| Gemini | `https://gw.shipkey.dev/gemini` | `GEMINI_API_KEY` (header `x-goog-api-key` or `?key=`) |
| ElevenLabs | `https://gw.shipkey.dev/elevenlabs` | `ELEVENLABS_API_KEY` (`xi-api-key`) |
| fal | `https://gw.shipkey.dev/fal`, `/fal-queue`, `/fal-rest` | `FAL_KEY` (`Authorization: Key …`) |

The full list is `GET /healthz`. `cloud-keys exec` sets these variables itself.

## Contract with the issuer

The gateway trusts one thing: the issuer's Ed25519 public keys in `GRANT_PUBLIC_KEYS`. The issuer must:

1. **Sign grant tokens** as `sk1.<payload>.<signature>` (base64url, no padding). `payload` is the JSON
   `{"v":1,"gid":"cg-…","env":"codex-chekusu","exp":<unix seconds>,"p":["openai","gemini",…]}`; `signature` is
   Ed25519 over the ASCII bytes `sk1.<payload>`. `p` lists the provider names from `src/providers.ts` that the
   grant's manifest allows. `exp` is the grant's expiry.
2. **Publish revocations** at `REVOCATION_URL` as `{"revoked": ["cg-…", …]}`: every revoked grant that has not
   expired yet. Each Worker isolate reads it at most once a minute; if it cannot for an hour, it refuses every
   request until it can.
3. **Sync the provider keys** into the Worker's secrets (`PUT /accounts/{id}/workers/scripts/shipkey-gateway/secrets`)
   from the vault, and again after each rotation.
4. Publish its public key in `wrangler.jsonc` (`GRANT_PUBLIC_KEYS`) before it signs with it.

The private signing key stays with the issuer.

## Develop

```
bun test            # in packages/gateway
npx wrangler@4 dev  # local Worker
```
