---
description: Pair the shipkey phone app with your issuer, so requests arrive as notifications
---

Use the shipkey skill. Run `node "${CLAUDE_PLUGIN_ROOT}/skills/shipkey/shipkey-agent.mjs" pair` and show me the link
and the QR code exactly as printed. If no deployment is set up, ask me for my issuer's address and run
`setup --issuer <address>` first. If it says the issuer has no pairing page, tell me that and nothing else.
