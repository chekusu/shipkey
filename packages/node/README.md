# shipkey node

The shipkey [issuer](../issuer/README.md) and [gateway](../gateway/README.md) as **one program on a machine of your
own**, reachable only inside your [Tailscale](https://tailscale.com) tailnet. No Cloudflare account.

```
              your tailnet (WireGuard: your devices, and the tags you allow)
 laptop / CI / cloud agent ──https://keys.<tailnet>.ts.net──▶  shipkey-node (the machine you trust most)
   holds: a short-lived grant token                               ├─ issuer: passkey approvals, grants, revocation
                                                                  ├─ gateway: checks the token, swaps in the real key
                                                                  ├─ keys: read from 1Password into memory, never to disk
                                                                  └─ SQLite: grants, devices, usage
 iPhone (shipkey app, on the tailnet) ◀── "a request is waiting" (through the push relay, no content)
                                      ──▶ approves with a passkey or the iPhone's Secure Enclave key
```

Your provider keys stay in one place, a 1Password vault, and are read by one machine. Every other device, and every
agent, gets only short-lived grant tokens that you approve with a passkey and can revoke at once. It is not perfectly
safe (see "What to know" below), but it is much better than API keys in `.env` files on every machine.

## Set it up

You need [Bun](https://bun.sh) 1.2 or later, Tailscale with [HTTPS certificates](https://tailscale.com/kb/1153/enabling-https)
turned on for your tailnet, and a 1Password account.

```sh
git clone https://github.com/chekusu/shipkey && cd shipkey && bun install
bun packages/node/src/cli.ts init          # ~/.shipkey-node: config.json, keys.json, node.db
```

1. **Keys.** Put your provider keys in a vault of their own (say `Shipkey`). Create a
   [service account](https://developer.1password.com/docs/service-accounts/) that can only **read** that vault, and
   hand its token to the node: `shipkey-node set-1password-token < token.txt` (or set `OP_SERVICE_ACCOUNT_TOKEN`).
2. **Configuration.** Edit `~/.shipkey-node/config.json`: what grants give (`manifest`), which providers the gateway
   serves (`providers`), and where each key is (`secrets`, by reference, never the value).
3. **Run it** and put it on the tailnet:
   ```sh
   shipkey-node serve
   tailscale serve --bg --https=443 http://127.0.0.1:8787
   ```
   `shipkey-node service` prints a launchd or systemd unit that keeps it running. A Mac must not sleep.
4. **Approver.** `shipkey-node invite` prints a one-time link. Open it on your phone (a passkey is made there), or scan
   it with the [shipkey app](https://github.com/chekusu/shipkey-ios) (it uses a key in the iPhone's Secure Enclave).
   Either way the approver is written into `config.json`.
5. **Agents.** Point the [agent plugin](https://github.com/chekusu/shipkey-agent-plugin) at `https://<node>`; the
   gateway is at `https://<node>/gateway/<provider>/…` (e.g. `https://keys.example.ts.net/gateway/openai/v1`).

`shipkey-node status` shows what is set up and which keys can be read (never their values); `shipkey-node usage`
sums the calls by environment and provider.

## config.json

```jsonc
{
  "host": "keys.example.ts.net",                // default: this machine's name on the tailnet
  "port": 8787,                                 // on 127.0.0.1 only
  "name": "Yu's keys",
  "manifest": { "tokenHours": 12, "renewDays": 7, "gateway": { "providers": ["openai", "anthropic"] },
                "read": { "keys": { "workspace": ["NPM_TOKEN"] } } },
  "providers": { "openai": true, "anthropic": true },
  "secrets": {
    "OPENAI_API_KEY": "op://Shipkey/OpenAI/credential",   // 1Password
    "ANTHROPIC_API_KEY": "op://Shipkey/Anthropic/credential",
    "WORKSPACE__NPM_TOKEN": "file:/Users/me/.config/npm-token"   // or env:NAME
  },
  "approvers": [],                              // shipkey-node invite adds to it
  "pushRelay": "https://push.shipkey.dev",      // default; null turns pushes off
  "issuer": { },                                // any other issuer setting: CI_RULES, WAG_ISSUERS, CLOUDFLARE_*, ...
  "gateway": { }                                // any other gateway setting: POOLS, ...
}
```

The file is read again when it changes; no restart. `manifest`, `providers` and the issuer and gateway settings are
exactly those of the Workers (their READMEs). What the node sets itself: the relying party and URLs (from `host`),
the signing key and the seal root key (made on first start, in `keys.json`, mode 0600), the database, the revocation
store, rate limits and usage.

Keys are read when the node starts and every five minutes after, and held in memory. When 1Password cannot be read,
a key keeps working for 15 minutes from its last reading and is then dropped: the gateway answers
`503 key_not_configured` for it rather than use a key that may have been rotated or withdrawn. The SDK
(`@1password/sdk`) is used when installed; otherwise the `op` CLI.

## Who can reach it, and who decides

- **The tailnet decides who can connect.** The node listens on 127.0.0.1; `tailscale serve` is its only way in.
  Give it an ACL: your own devices and `tag:shipkey-agent` may reach it on 443, nothing else.
- **Your passkey decides what anyone gets.** Being on the tailnet grants nothing. A new environment asks, you see its
  check code and approve with a passkey, it gets short-lived tokens, and you can revoke it. A device that is stolen or
  runs a malicious dependency is cut off by revoking its grant; you do not have to touch the tailnet.
- **Who asked is what Tailscale says.** The approval page and the app show `yu@example.com on laptop` or
  `tag:shipkey-agent on cloud-1` (from serve's identity headers, or `tailscale whois` for tagged devices) where the
  Workers show a client's IP address. Whatever a client sends under those header names is dropped, and no Tailscale
  header is passed on to a provider.

## Cloud agents

A cloud agent (Claude Code on the web, Codex, a CI runner) is not on your tailnet. Have it join, with an
**ephemeral, pre-approved auth key tagged `tag:shipkey-agent`**, running `tailscaled --tun=userspace-networking` in
its container. Then it reaches the node like any of your devices, and still needs your passkey for a grant. The
cloud environment's network policy must allow Tailscale's control plane and DERP relays.

Agent platforms that cannot join a tailnet (Claude Managed Agents and Claude Tag through WAG, GitHub-hosted runners
without the Tailscale action) cannot reach the node. Exposing parts of it with Tailscale Funnel is not supported yet.

## Revocation

The issuer and the gateway are one process: a revocation reaches the gateway on its next request (the Workers need
up to three minutes). There is no revocation URL to poll and nothing to fail closed on.

## What to know

- **One machine.** If it is off, asleep or offline, every agent stops (with a clear error, never a fallback).
- **That machine is the vault's door.** It holds the 1Password service account token and the signing key. Use a
  machine you trust, an account of its own if you can, disk encryption, and a service account that reads one vault.
- **Latency.** Every model call goes through that machine: far away agents are slower than with the Workers.
- **Not yet:** WebSocket APIs (OpenAI Realtime, ElevenLabs streaming) through the gateway; Funnel; mail notices (the
  app's pushes replace them). The provisioner (product tokens, iOS apps, domains) is not part of the node.

## Develop

```
bun test             # in packages/node
SHIPKEY_NODE_HOME=/tmp/node bun src/cli.ts init
```
