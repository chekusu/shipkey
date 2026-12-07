# shipkey demo issuer

A Cloudflare Worker that the approval app ([shipkey for iOS](https://github.com/chekusu/shipkey-ios)) can pair with
when someone wants to see it work without a shipkey deployment of their own: a tester, a reviewer, you before you
deploy the real thing.

It speaks the app-facing part of the issuer's API ([packages/issuer](../issuer/README.md), "A native app") with
made-up requests. **It is not an issuer**: it has no signing key, no approvers, no secrets and no upstream. Nothing it
answers is a credential.

| A real issuer | The demo |
|---|---|
| pairs a device with an approver's passkey | pairs anyone |
| lists the waiting requests of your environments | gives each device its own made-up grant request and deploy approval; new ones appear about a minute after both were decided |
| approves with a passkey signature it verifies | takes any credential; only the made-up request changes |
| issues tokens and credentials | issues nothing |

Every `.../options` answer and `/.well-known/shipkey.json` carry `"demo": true`. The app shows such a gateway's
requests like any other but does not ask for a passkey: there is nothing a signature would protect.

A device's requests to `/app/*` are signed with its key and checked, as on a real issuer, so one tester's demo is not
another's. A device nobody opens is forgotten after 14 days.

## Deploy

```sh
npx wrangler kv namespace create shipkey-demo    # put the id into wrangler.jsonc
npx wrangler deploy
```

Set your own route in `wrangler.jsonc`. Use a host that is not your issuer's: the demo answers everybody.

To offer it in your build of the app, set `SHIPKEY_DEMO` to its host in the app's `Config/Local.xcconfig`.

## What it answers

`GET /.well-known/shipkey.json`, `POST /devices/pair[/options]`, `POST /app/inbox`, `POST /app/unpair`,
`POST /approvals/find`, `POST /grants/<id>/{approve,reject,revoke}[/options]`,
`POST /ci/approvals/<id>[/{approve,reject}[/options]]`, `POST /admin/list[/options]`,
`POST /devices/<id>/remove[/options]`, and a page at `/`, `/pair` and `/deploy` that says what this is.
Everything else is 404, including everything an environment or a CI job would ask an issuer for.

## Test

```sh
bun test
```
