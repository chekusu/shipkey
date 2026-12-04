---
description: Set up or check the shipkey issuer and gateway this agent uses
argument-hint: [issuer address] [gateway address]
---

Use the shipkey skill. If I gave addresses ($ARGUMENTS), run
`node "${CLAUDE_PLUGIN_ROOT}/skills/shipkey/shipkey-agent.mjs" setup --issuer <first> [--gateway <second>]`.
Then run `status` and `gateway check`, and tell me: which issuer and gateway are set, whether the gateway is up,
whether there is a live grant, and which providers it can call. If I have no deployment yet, walk me through
https://github.com/chekusu/shipkey#self-hosting.
