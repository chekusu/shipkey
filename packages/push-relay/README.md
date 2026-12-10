# shipkey push relay

A Cloudflare Worker that lets self-hosted [shipkey nodes](../node/README.md) notify the published shipkey app. Apple's
push key belongs to whoever publishes an app build, so a node at someone's home cannot push to the App Store build
itself. The relay holds that key and nothing else.

```
app ──POST /v1/register {APNs token}──▶ relay ──▶ ticket (the token, sealed with the relay's key)
app ──ticket──▶ node (over the tailnet, with its signed inbox call)
node ──POST /v1/push {ticket, kind, collapse, urgent}──▶ relay ──▶ APNs ──▶ "A request is waiting"
```

- The node never learns the device token; nobody without a ticket can address a device; a ticket cannot be altered.
- A push carries the kind (`grant` or `deploy`), whether it is urgent and a hash used to fold repeats. The relay never
  learns the environment, the agent, the note, the check code or which node sent it, and stores nothing.
- The notification is generic; the app reads what waits from the node itself when the owner opens it.
- Pushes are limited per ticket, registrations per client address (`RATE_LIMITER`).

| Setting | |
|---|---|
| `APNS_KEY` | Secret: Apple's `.p8`. |
| `APNS_KEY_ID`, `APNS_TEAM_ID` | Its key id and the team. |
| `TICKET_KEY` | Secret: 32 random bytes, base64url. Changing it voids every ticket (apps register again on next launch). |
| `BUNDLE_IDS` | The app builds served, e.g. `["com.example.shipkey"]`. |

A node uses `https://push.shipkey.dev` (the published app's relay) unless its `config.json` says `"pushRelay"`
otherwise, or `null` for no pushes.
