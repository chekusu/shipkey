# shipkey for coding agents

A plugin that lets your coding agent (Claude Code, Codex, Cursor, Gemini CLI, or anything that can run a Node
script) use **your own** [shipkey deployment](../../README.md#keys-for-cloud-agents-gateway-and-issuer) instead of
holding your API keys:

- **Ask for a grant.** The agent asks your issuer and shows you a check code, an approval link and a QR code.
- **Approve on your phone.** The link opens the [shipkey app](https://github.com/chekusu/shipkey-ios) when your
  issuer names it (or your issuer's approval page); you approve with your passkey.
- **Call models through your gateway.** The agent runs its commands with the SDKs pointed at your gateway and a
  token that lasts hours. The real keys never enter its sandbox.
- **Deploy approvals.** When a deploy prints "Waiting for a passkey approval", the agent hands you the link, waits
  for your decision and does not look for a way around it.
- **Get the app, pair it, set up or check the gateway**: `/shipkey:app`, `/shipkey:pair`, `/shipkey:gateway`.

The plugin knows no deployment. You tell the agent your issuer's address once; everything else it reads from the
issuer itself.

## Install

| Host | Install |
| --- | --- |
| Claude Code | `/plugin install shipkey --marketplace chekusu/shipkey` (2.1.275 or later), or `/plugin marketplace add chekusu/shipkey`, then `/plugin install shipkey@shipkey` |
| Codex | `codex plugin marketplace add chekusu/shipkey`, then `codex plugin add shipkey@shipkey` |
| Cursor | Copy `plugins/shipkey` to `~/.cursor/plugins/local/` |
| Gemini CLI | `gemini extensions install https://github.com/chekusu/shipkey` |
| Anything else | Give the agent [`skills/shipkey/SKILL.md`](skills/shipkey/SKILL.md); it runs the script next to it |

Then say "set up shipkey with my issuer at https://…", or in Claude Code run `/shipkey:gateway https://<issuer>`.

| Command (Claude Code) | |
| --- | --- |
| `/shipkey:keys` | A live grant for this session; the approval link when you have to approve |
| `/shipkey:approve-link <link, code or log line>` | A link and QR code that open the app |
| `/shipkey:app` | How to get the phone app, and whether your issuer's links open in it |
| `/shipkey:pair` | The link and QR code that pair the app with your issuer, so requests arrive as notifications |
| `/shipkey:gateway [issuer] [gateway]` | Set up or check the issuer and gateway |

## The script

[`skills/shipkey/shipkey-agent.mjs`](skills/shipkey/shipkey-agent.mjs) needs Node 18 or later and nothing else. You
can run it yourself:

```bash
node shipkey-agent.mjs setup --issuer https://issuer.example.com     # finds the gateway when the issuer names it
node shipkey-agent.mjs ensure                                         # check code, link, QR code; exit 2 while it waits
node shipkey-agent.mjs wait
node shipkey-agent.mjs exec -- npm test                               # OPENAI_BASE_URL, OPENAI_API_KEY, … for this command
node shipkey-agent.mjs link "Waiting for a passkey approval: https://issuer.example.com/deploy#ca-…"
```

| Setting | |
| --- | --- |
| `SHIPKEY_ISSUER`, `SHIPKEY_GATEWAY` | The deployment, instead of `setup` (for containers that start from nothing) |
| `SHIPKEY_ENV`, `SHIPKEY_PROFILE` | The environment's name on the approval page; a profile of the manifest |
| `SHIPKEY_ENV_KEY` | The environment key the owner got at approval: a new container renews with it without asking |
| `SHIPKEY_ENROLL_CODE` | An enrolment code the owner made for a new environment |
| `SHIPKEY_APP_URL` | Where your people install the app (a TestFlight link, say), shown by `app` |
| `SHIPKEY_AGENT_HOME` | Where the grant is kept (default `~/.shipkey/agent`, readable by you only) |

What it keeps from the agent's eyes: tokens are stored with mode 600 and printed only by `env --export`; `status`,
`gateway` and `env` show names and addresses. `exec` and `env --write` are how a command gets them.

## Links and the app

An approval link is `https://<issuer>[/base]#<check code>` for a grant and `https://<issuer>[/base]/deploy#<id>` for
a deploy; `https://<issuer>[/base]/pair` pairs the app with the issuer. The script reads links with the same rules as the app, so what it prints is what the app opens. On an
iPhone the link opens the app when the issuer's domain names that build of the app (`APPLE_APP_IDS` on the issuer);
otherwise it opens the issuer's page, and the app can still scan or paste it.

## Tests

`bun test plugins` runs the script as its own process against this repository's issuer and gateway, with a software
passkey as the owner: setup, asking, the link and QR code, waiting, approval, the gateway swap, renewal, the
environment key, rejection, deploy approvals, pairing and the app. The QR encoder is checked module by module against a
reference encoder.
