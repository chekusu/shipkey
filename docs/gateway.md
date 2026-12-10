# Gateway and issuer

Cloud coding agents (Claude Projects, Codex, Cursor background agents, …) run in sandboxes you do not fully
control, yet they need model APIs, package registries and deploy tokens. Putting long-lived keys into those
environments means every prompt injection or leaked log is a leaked key. Two Cloudflare Workers in this repository
solve that. You deploy both in your own Cloudflare account; the shipkey project runs neither for anyone.

| Package | What it does |
|---|---|
| [`packages/gateway`](../packages/gateway/README.md) | An API gateway. The agent uses a short-lived **grant token** as its "API key"; the gateway checks it and swaps in the real key, which only ever lives in the Worker's secrets. |
| [`packages/issuer`](../packages/issuer/README.md) | Signs those grant tokens after the owner approves the environment with a **passkey**, renews them, revokes them, and can mint other short-lived credentials (Cloudflare API tokens, R2 credentials, Tailscale auth keys, a JWT). |
| [`packages/provisioner`](../packages/provisioner/README.md) | Optional. Gives your own products (Workers) a long-lived, revocable gateway token after a passkey approval, written straight into the product Worker's secrets, so production code calls models through the same gateway. |
| [`packages/node`](../packages/node/README.md) | Optional. The issuer and the gateway as one program on a machine of your own, inside your Tailscale tailnet, with provider keys read from 1Password. No Cloudflare account. |
| [`packages/demo`](../packages/demo/README.md) | Optional. A demo issuer for the approval app: made-up requests, no approver, nothing issued. For trying the app before you deploy the real thing. |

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

## Self-hosting

Two ways. **On Cloudflare** (below): the Workers run at the edge nearest each agent, and the keys are Worker secrets.
**On your own machine** ([`packages/node`](../packages/node/README.md)): one program inside your Tailscale tailnet, keys
read from a 1Password vault into memory, revocation at once; one machine to keep running, and agents must join the
tailnet.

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

## Agent plugin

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
