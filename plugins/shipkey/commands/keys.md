---
description: Get a live shipkey grant for this session; prints the approval link when the owner has to approve
---

Use the shipkey skill. Run `node "${CLAUDE_PLUGIN_ROOT}/skills/shipkey/shipkey-agent.mjs" ensure`.

- If it says no deployment is set up, ask me for my issuer's address and run `setup --issuer <address>` first.
- If it exits 2, show me the check code, the approval link and the QR code exactly as printed, then run `wait`.
- If it exits 0, tell me in one line what the grant gives and how long it lasts. Never print a token.

$ARGUMENTS
