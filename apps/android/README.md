# shipkey for Android

The approval app for a [shipkey issuer](../../packages/issuer/README.md) on an Android phone (9 or later): agents ask,
you see exactly what they would get, and you sign with your fingerprint, face or screen lock. The iOS app is
[shipkey-ios](https://github.com/chekusu/shipkey-ios).

- **The gateway is a chat.** Each request is a message with what it asks for, what it costs, and Approve and Reject.
- **Notifications.** The app looks at your issuer every 15 minutes, and is told at once where the issuer has a
  Firebase service account. A push holds no word of the request.
- **Links and QR codes.** Scan the code on an approval page or in the terminal, paste a link, or tap *Open in the app*.
- **Your own issuer.** Pair with any number of them, or set up a [node](../../packages/node/README.md) by scanning its
  setup code.

It has no account and no server of its own, and holds no provider key. Not here yet, compared with iOS: connecting a
password manager and key plans.

## How it signs

| | |
|---|---|
| **This phone's key** | A P-256 key made in the phone's secure hardware (StrongBox where there is one), used only after a fingerprint, a face or the screen lock, once per signature. It works for an issuer that lists it in `APPROVERS`; the app shows the entry to add. |
| **A passkey, in the app** | From your password manager, through Android's Credential Manager. Only for issuers that name this build in `ANDROID_APPS`. |
| **A passkey, on the issuer's page** | Everywhere else the app opens the issuer's own page in the browser. Needs nothing from the issuer. |

They are tried in that order. A pairing alone approves nothing: every decision takes one of these signatures over the
request itself.

## Build it

You need JDK 21 and the Android SDK (`ANDROID_HOME`).

```sh
cd apps/android
./gradlew :app:assembleDebug        # app/build/outputs/apk/debug/app-debug.apk
```

For a build of your own, copy `shipkey.properties.example` to `shipkey.properties` (never committed) and fill in your
application id, your issuer's domain and your signing key, then `./gradlew :app:assembleRelease`. To let it use your
passkeys and open your approval links, name it on the issuer (and the provisioner, if you run one):

```sh
apksigner verify --print-certs app-release.apk | grep SHA-256
# "ANDROID_APPS": ["<application id>:<that SHA-256>"]
```

Whoever holds that signing key can make an app Android trusts with your passkeys' prompts: keep it as you keep the
issuer's own keys, and list no debug certificate.

## Test it

```sh
./gradlew :kit:test :app:testDebugUnitTest      # the screens leave pictures in app/build/screens
bun scripts/with-node.ts ./gradlew :kit:test    # the same clients against a real shipkey-node, started for the run
```

`kit/` is the part with no Android in it: links, the issuer's API, keys and assertions. `app/` is the app.

Icons: [Material Symbols](https://github.com/google/material-design-icons) (Apache-2.0). Brand marks belong to their
owners.
